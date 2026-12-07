package securitykey

import (
	"crypto/x509"
	_ "embed"
	"errors"
	"sync"

	"github.com/go-piv/piv-go/v2/piv"
)

// The offline bundle comes from Yubico's PIV attestation instructions:
// https://developers.yubico.com/yubico-piv-tool/Attestation.html
//
//go:embed certs/yubico-ca-1.pem
var yubicoRoot []byte

//go:embed certs/yubico-intermediate.pem
var yubicoIntermediates []byte

var updatedYubicoChain = sync.OnceValues(func() (x509.VerifyOptions, error) {
	options := x509.VerifyOptions{
		Roots:         x509.NewCertPool(),
		Intermediates: x509.NewCertPool(),
		KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageAny},
	}
	if !options.Roots.AppendCertsFromPEM(yubicoRoot) ||
		!options.Intermediates.AppendCertsFromPEM(yubicoIntermediates) {
		return x509.VerifyOptions{}, errors.New("无法加载 Yubico 设备证明证书链")
	}
	return options, nil
})

func verifyAttestation(device, slot *x509.Certificate) (*piv.Attestation, error) {
	// Preserve the original verifier and its support for older devices.
	attestation, err := piv.Verify(device, slot)
	if err == nil {
		return attestation, nil
	}

	options, err := updatedYubicoChain()
	if err != nil {
		return nil, err
	}
	if err := slot.CheckSignatureFrom(device); err != nil {
		return nil, err
	}
	options.Intermediates = options.Intermediates.Clone()
	options.Intermediates.AddCert(device)
	if _, err := slot.Verify(options); err != nil {
		return nil, err
	}

	// The full chain above has already authenticated the slot certificate.
	// Use the verified device signer to reuse piv-go's signed field parsing.
	roots := x509.NewCertPool()
	roots.AddCert(device)
	verifier := piv.Verifier{Roots: roots}
	return verifier.Verify(device, slot)
}
