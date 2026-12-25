package securitykey

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/go-piv/piv-go/v2/piv"
)

// Only enumerated user slots are writable. There is no arbitrary slot,
// erase, private-key import, reset or general-purpose signing operation.
type CardRequest struct {
	Years             int    `json:"years"`
	Slot              string `json:"slot"`
	Operation         string `json:"operation"`
	PINPolicy         string `json:"pinPolicy"`
	TouchPolicy       string `json:"touchPolicy"`
	Serial            uint32 `json:"serial"`
	Key               string `json:"key"`
	Previous          string `json:"previous"`
	PIN               string `json:"pin"`
	Management        string `json:"management"`
	ProtectManagement *bool  `json:"protectManagement,omitempty"`
	Certificate       string `json:"certificate"`
	CA                string `json:"ca"`
	Confirm           bool   `json:"confirm"`
	NewValue          string `json:"newValue"`
}
type CardStatus struct {
	MissingObjects  string       `json:"missingObjects,omitempty"`
	AddedObjects    string       `json:"addedObjects,omitempty"`
	ObjectReadError bool         `json:"objectReadError,omitempty"`
	SelfSigned      bool         `json:"selfSigned,omitempty"`
	PINPolicy       string       `json:"pinPolicy,omitempty"`
	TouchPolicy     string       `json:"touchPolicy,omitempty"`
	Slot            string       `json:"slot"`
	Serial          uint32       `json:"serial"`
	SlotError       string       `json:"slotError,omitempty"`
	Details         *SlotDetails `json:"details,omitempty"`
	Key             string       `json:"key"`
	Previous        string       `json:"previous"`
	Expiry          string       `json:"expiry,omitempty"`
	CSR             string       `json:"csr,omitempty"`
	Attestation     string       `json:"attestation,omitempty"`
}

// Public metadata for display only. Never use it as a verified key identity.
type SlotDetails struct {
	Algorithm  string `json:"algorithm"`
	Origin     string `json:"origin"`
	PIN        string `json:"pinPolicy"`
	Touch      string `json:"touchPolicy"`
	PublicHash string `json:"publicHash"`
	CertStatus string `json:"certStatus"`
	Subject    string `json:"subject,omitempty"`
	Issuer     string `json:"issuer,omitempty"`
	SerialHex  string `json:"serialHex,omitempty"`
	ValidFrom  string `json:"validFrom,omitempty"`
	ValidUntil string `json:"validUntil,omitempty"`
}

func slotDetails(info piv.KeyInfo, keyErr error, cert *x509.Certificate, certErr error) *SlotDetails {
	if keyErr != nil && (certErr != nil || cert == nil) {
		return nil
	}
	d := &SlotDetails{CertStatus: "未能读取"}
	if keyErr == nil {
		d.Algorithm = map[piv.Algorithm]string{
			piv.AlgorithmEC256: "P-256", piv.AlgorithmEC384: "P-384", piv.AlgorithmEd25519: "Ed25519", piv.AlgorithmX25519: "X25519",
			piv.AlgorithmRSA1024: "RSA-1024", piv.AlgorithmRSA2048: "RSA-2048", piv.AlgorithmRSA3072: "RSA-3072", piv.AlgorithmRSA4096: "RSA-4096",
		}[info.Algorithm]
		d.Origin = map[piv.Origin]string{piv.OriginGenerated: "卡内生成", piv.OriginImported: "外部导入"}[info.Origin]
		d.PIN = map[piv.PINPolicy]string{
			piv.PINPolicyNever: "免 PIN", piv.PINPolicyOnce: "首次验证 PIN", piv.PINPolicyAlways: "每次验证 PIN",
			piv.PINPolicyMatchOnce: "首次生物验证", piv.PINPolicyMatchAlways: "每次生物验证",
		}[info.PINPolicy]
		d.Touch = map[piv.TouchPolicy]string{piv.TouchPolicyNever: "无需触摸", piv.TouchPolicyAlways: "每次触摸", piv.TouchPolicyCached: "触摸可缓存"}[info.TouchPolicy]
		if raw, err := x509.MarshalPKIXPublicKey(info.PublicKey); err == nil {
			d.PublicHash = fingerprint(raw)
		}
	}
	if errors.Is(certErr, piv.ErrNotFound) {
		d.CertStatus = "未写入证书"
	} else if certErr == nil && cert != nil {
		d.CertStatus = "已写入证书"
		d.Subject, d.Issuer = cert.Subject.String(), cert.Issuer.String()
		d.SerialHex = strings.ToUpper(cert.SerialNumber.Text(16))
		d.ValidFrom, d.ValidUntil = cert.NotBefore.UTC().Format(time.RFC3339), cert.NotAfter.UTC().Format(time.RFC3339)
	}
	return d
}

func fingerprint(raw []byte) string { return fmt.Sprintf("%x", sha256.Sum256(raw)) }
func readCert(input string) (*x509.Certificate, error) {
	data := bytes.TrimSpace([]byte(input))
	block, rest := pem.Decode(data)
	if !bytes.HasPrefix(data, []byte("-----BEGIN CERTIFICATE-----")) || block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(rest)) != 0 || len(block.Headers) != 0 {
		return nil, errors.New("请提供单张 PEM 公共证书")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, errors.New("无法读取 PEM 证书")
	}
	return cert, nil
}

func cardSlot(name string) (piv.Slot, bool) {
	switch name {
	case "9A":
		return piv.SlotAuthentication, true
	case "9C":
		return piv.SlotSignature, true
	case "9D":
		return piv.SlotKeyManagement, true
	case "9E":
		return piv.SlotCardAuthentication, true
	}
	n, e := strconv.ParseUint(name, 16, 8)
	if e != nil || fmt.Sprintf("%02X", n) != name {
		return piv.Slot{}, false
	}
	return piv.RetiredKeyManagementSlot(uint32(n))
}

var pinPolicies = map[string]piv.PINPolicy{"never": piv.PINPolicyNever, "once": piv.PINPolicyOnce, "always": piv.PINPolicyAlways}
var touchPolicies = map[string]piv.TouchPolicy{"never": piv.TouchPolicyNever, "cached": piv.TouchPolicyCached, "always": piv.TouchPolicyAlways}

func (r CardRequest) generationPolicy() (piv.Key, error) {
	if r.Operation != "generate" {
		if r.PINPolicy != "" || r.TouchPolicy != "" {
			return piv.Key{}, errors.New("仅生成新密钥时可指定策略")
		}
		return piv.Key{}, nil
	}
	pin, pinOK := pinPolicies[r.PINPolicy]
	touch, touchOK := touchPolicies[r.TouchPolicy]
	if !pinOK || !touchOK {
		return piv.Key{}, errors.New("请指定有效的 PIN 和触摸策略")
	}
	return piv.Key{Algorithm: piv.AlgorithmEC256, PINPolicy: pin, TouchPolicy: touch}, nil
}

func policyName[T comparable](policies map[string]T, value T) string {
	for name, policy := range policies {
		if policy == value {
			return name
		}
	}
	return ""
}
func matchesUsage(slot piv.Slot, c *x509.Certificate) bool {
	if c.IsCA || len(c.UnknownExtKeyUsage) > 0 {
		return false
	}
	switch slot {
	case piv.SlotAuthentication:
		return c.KeyUsage == x509.KeyUsageDigitalSignature && len(c.ExtKeyUsage) == 1 && c.ExtKeyUsage[0] == x509.ExtKeyUsageClientAuth
	case piv.SlotSignature:
		return len(c.ExtKeyUsage) == 0 && (c.KeyUsage == x509.KeyUsageDigitalSignature || c.KeyUsage == x509.KeyUsageDigitalSignature|x509.KeyUsageContentCommitment)
	case piv.SlotCardAuthentication:
		return len(c.ExtKeyUsage) == 0 && c.KeyUsage == x509.KeyUsageDigitalSignature
	default:
		return len(c.ExtKeyUsage) == 0 && c.KeyUsage == x509.KeyUsageKeyAgreement
	}
}
func validateCardCert(slot piv.Slot, pub *ecdsa.PublicKey, old, leaf, ca *x509.Certificate) error {
	if !ca.IsCA || ca.KeyUsage&x509.KeyUsageCertSign == 0 || leaf.IsCA || !pub.Equal(leaf.PublicKey) ||
		!matchesUsage(slot, leaf) {
		return errors.New("请检查槽位公钥、证书用途和签发 CA")
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}}); err != nil {
		return errors.New("证书有效期或签发链无效")
	}
	if old != nil && (!leaf.NotBefore.After(old.NotBefore) || !leaf.NotAfter.After(old.NotAfter) || !bytes.Equal(old.RawIssuer, leaf.RawIssuer)) {
		return errors.New("续期须由原签发机构签发，起止日期均须晚于原证书")
	}
	return nil
}

func cardStatus(card *piv.YubiKey, slot piv.Slot) (s CardStatus, pub *ecdsa.PublicKey, old *x509.Certificate, err error) {
	v := card.Version()
	if v.Major != 5 || v.Minor < 3 {
		err = errors.New("仅支持能够读取槽位元数据的 YubiKey 5.3 及以上 5 系列")
		return
	}
	s.Serial, err = card.Serial()
	if err != nil || s.Serial == 0 {
		err = errors.New("无法核对设备序列号")
		return
	}
	s.Slot = fmt.Sprintf("%02X", slot.Key)
	info, ke := card.KeyInfo(slot)
	old, ce := card.Certificate(slot)
	s.Details = slotDetails(info, ke, old, ce)
	if errors.Is(ce, piv.ErrNotFound) {
		old = nil
	} else if ce != nil {
		err = errors.New("无法确认槽位证书状态，已停止操作")
		return
	}
	if errors.Is(ke, piv.ErrNotFound) && old == nil {
		// Do not infer emptiness from a missing certificate or failed attestation.
		if _, e := card.Attest(slot); !errors.Is(e, piv.ErrNotFound) {
			err = errors.New("无法确认槽位为空，已停止操作")
		}
		return
	}
	if ke != nil {
		err = errors.New("无法核对槽位密钥，不允许覆盖")
		return
	}
	if info.Origin != piv.OriginGenerated {
		err = errors.New("仅支持管理在钥匙内生成的密钥")
		return
	}
	statement, e := card.Attest(slot)
	if e != nil {
		err = errors.New("无法获取槽位硬件证明")
		return
	}
	device, e := card.AttestationCertificate()
	if e != nil {
		err = errors.New("无法读取设备证明")
		return
	}
	att, e := verifyAttestation(device, statement)
	pub, ok := statement.PublicKey.(*ecdsa.PublicKey)
	switch {
	case e != nil || att.Serial != s.Serial || att.Slot != slot:
		err = errors.New("无法验证当前设备和槽位的硬件证明")
	case !ok || pub.Curve != elliptic.P256():
		err = errors.New("TermDesk 仅支持管理 P-256 密钥，已有密钥将保留")
	case !pub.Equal(info.PublicKey):
		err = errors.New("硬件证明与槽位公钥不匹配")
	case att.PINPolicy != info.PINPolicy || att.TouchPolicy != info.TouchPolicy:
		err = errors.New("硬件证明与槽位策略不匹配")
	}
	if err != nil {
		return
	}
	s.PINPolicy = policyName(pinPolicies, att.PINPolicy)
	s.TouchPolicy = policyName(touchPolicies, att.TouchPolicy)
	if s.PINPolicy == "" || s.TouchPolicy == "" {
		err = errors.New("当前密钥使用了不支持的 PIN 或触摸策略")
		return
	}
	s.Key = fingerprint(statement.RawSubjectPublicKeyInfo)
	if old != nil {
		if !pub.Equal(old.PublicKey) || !matchesUsage(slot, old) {
			err = errors.New("已有证书与槽位用途不符，拒绝替换")
			return
		}
		s.Previous = fingerprint(old.Raw)
		s.SelfSigned = isSelfSigned(old)
		s.Expiry = old.NotAfter.UTC().Format(time.RFC3339)
	}
	for _, c := range []*x509.Certificate{statement, device} {
		s.Attestation += string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw}))
	}
	return
}

// Repair has no slot, certificate, key-generation or change-secret methods.
type cardIdentityWriter interface {
	VerifyPIN(string) error
	Metadata(string) (*piv.Metadata, error)
	EnsureCardObjects([]byte) ([]string, error)
}

func (r CardRequest) management(card cardIdentityWriter) ([]byte, error) {
	if r.Management == "" {
		meta, err := card.Metadata(r.PIN)
		if err != nil || meta.ManagementKey == nil {
			return nil, errors.New("未能读取 PIN 保护的管理密钥。请核对凭据，避免连续重试")
		}
		return *meta.ManagementKey, nil
	}
	k, err := hex.DecodeString(r.Management)
	if err != nil || (len(k) != 16 && len(k) != 24 && len(k) != 32) || bytes.Equal(k, piv.DefaultManagementKey) {
		return nil, errors.New("请输入已更改的管理密钥（32、48 或 64 位十六进制）")
	}
	return k, nil
}

func (r CardRequest) validPIN() bool {
	return len(r.PIN) >= 6 && len(r.PIN) <= 8 && r.PIN != piv.DefaultPIN
}

// Called only after validating the requested operation and before writing
// a key or certificate. The caller must clear the returned management key.
func (r CardRequest) prepare(card cardIdentityWriter) ([]byte, string, error) {
	if !r.Confirm {
		return nil, "", errors.New("请先确认制卡操作")
	}
	if !r.validPIN() {
		return nil, "", errors.New("需要 6 至 8 字节的非出厂 PIV PIN")
	}
	if card.VerifyPIN(r.PIN) != nil {
		return nil, "", errors.New("PIV PIN 验证失败，请核对后再试")
	}
	key, err := r.management(card)
	if err != nil {
		return nil, "", err
	}
	added, err := card.EnsureCardObjects(key)
	if err != nil {
		clear(key)
		return nil, "", fmt.Errorf("%w。未写入槽位，请重新读取后核对 CHUID 和 CCC", err)
	}
	return key, strings.Join(added, "、"), nil
}

func (r CardRequest) repair(card cardIdentityWriter, state CardStatus) (CardStatus, error) {
	if !r.Confirm || state.ObjectReadError || state.Serial == 0 || state.Serial != r.Serial {
		return CardStatus{}, errors.New("请重新读取并确认修复智能卡识别")
	}
	if state.MissingObjects == "" {
		return state, nil
	}
	key, added, err := r.prepare(card)
	if err != nil {
		return CardStatus{}, err
	}
	clear(key)
	state.MissingObjects = ""
	state.AddedObjects = added
	return state, nil
}

// Inspection can report an identified device without returning partially
// verified key material. Writes must still fail on every cardStatus error.
func inspectionResult(s CardStatus, err error) (CardStatus, error) {
	if err == nil {
		return s, nil
	}
	if s.Serial == 0 || s.Slot == "" {
		return CardStatus{}, err
	}
	return CardStatus{Slot: s.Slot, Serial: s.Serial, Details: s.Details, SlotError: err.Error()}, nil
}

// Announce only the actual private-key operation, after validation and
// before any certificate write. The policy comes from the attested key.
type cardSigner struct {
	crypto.Signer
	policy   string
	progress func(string)
}

func (s cardSigner) Sign(random io.Reader, digest []byte, opts crypto.SignerOpts) ([]byte, error) {
	if s.progress != nil && (s.policy == "always" || s.policy == "cached") {
		s.progress(s.policy)
		defer s.progress("done")
	}
	return s.Signer.Sign(random, digest, opts)
}

func ManageCard(r CardRequest, progress func(string)) (CardStatus, error) {
	var empty CardStatus
	if (r.Operation == "management") != (r.ProtectManagement != nil) {
		return empty, errors.New("请核对管理密钥的 PIN 保护设置")
	}
	slot, ok := cardSlot(r.Slot)
	if !ok {
		return empty, errors.New("不支持的 PIV 槽位")
	}
	if err := r.validateSelfSign(); err != nil {
		return empty, err
	}
	policy, err := r.generationPolicy()
	if err != nil {
		return empty, err
	}
	readers, err := piv.Cards()
	if err != nil {
		return empty, errors.New("无法连接系统智能卡服务")
	}
	var card *piv.YubiKey
	for _, reader := range readers {
		if !strings.Contains(strings.ToLower(reader), "yubi") {
			continue
		}
		if card != nil {
			return empty, errors.New("请仅保留本次制卡的 YubiKey")
		}
		card, err = piv.Open(reader)
		if err != nil {
			return empty, errors.New("无法打开 YubiKey，请关闭其他智能卡程序")
		}
		defer card.Close()
	}
	if card == nil {
		return empty, errors.New("请插入一把启用 CCID 的 YubiKey")
	}
	state, pub, old, err := cardStatus(card, slot)
	// Shared objects are independent of slot compatibility. A read-only
	// slot never authorizes any slot writes during device repair.
	if r.Operation == "inspect" || r.Operation == "repair" {
		state, err = inspectionResult(state, err)
	}
	if err != nil {
		return empty, err
	}
	if r.Operation == "inspect" || r.Operation == "repair" || r.Operation == "csr" ||
		r.Operation == "pin" || r.Operation == "puk" || r.Operation == "management" {
		missing, readErr := card.MissingCardObjects()
		state.ObjectReadError = readErr != nil
		state.MissingObjects = strings.Join(missing, "、")
	}
	if r.Operation == "inspect" {
		return state, nil
	}
	if r.Serial != state.Serial || r.Key != state.Key || r.Previous != state.Previous {
		return empty, errors.New("设备或槽位状态已变化，请重新读取")
	}
	if r.Operation == "pin" || r.Operation == "puk" || r.Operation == "management" {
		return state, changeInitialSecret(card, r)
	}
	switch r.Operation {
	case "repair":
		return r.repair(card, state)
	case "generate":
		if !r.Confirm || pub != nil || old != nil {
			return empty, errors.New("仅可在确认后对空白槽位生成密钥")
		}
		key, added, e := r.prepare(card)
		if e != nil {
			return empty, e
		}
		defer clear(key)
		generated, e := card.GenerateKey(key, slot, policy)
		if e != nil {
			return empty, errors.New("未确认生成结果，请核对管理密钥和设备支持的策略，重新读取槽位，勿重复生成")
		}
		state, pub, _, e = cardStatus(card, slot)
		if e != nil || pub == nil || !pub.Equal(generated) || state.Serial != r.Serial || state.PINPolicy != r.PINPolicy || state.TouchPolicy != r.TouchPolicy {
			return empty, errors.New("已执行生成，未能复核槽位。请重新读取，勿重复生成")
		}
		if r.Years != 0 {
			if state.Previous != "" {
				return empty, errors.New("槽位中已有证书，未覆盖，请重新读取")
			}
			result, err := r.writeSelfSigned(card, slot, state, pub, nil, key, progress)
			if err != nil {
				return empty, fmt.Errorf("密钥已生成。%w 请核对槽位状态，无需重新生成密钥。", err)
			}
			result.AddedObjects = added
			return result, nil
		}
		state.AddedObjects = added
		return state, nil
	case "selfsign":
		if !r.Confirm || pub == nil || (old != nil && !state.SelfSigned) {
			return empty, errors.New("只允许确认后为已有密钥自签，不能覆盖外部证书")
		}
		key, added, e := r.prepare(card)
		if e != nil {
			return empty, e
		}
		defer clear(key)
		result, err := r.writeSelfSigned(card, slot, state, pub, old, key, progress)
		if err != nil {
			return empty, err
		}
		result.AddedObjects = added
		return result, nil
	case "csr":
		if state.PINPolicy != "never" && !r.validPIN() {
			return empty, errors.New("需要 6 至 8 字节的非出厂 PIV PIN")
		}
		if pub == nil {
			return empty, errors.New("请先生成槽位密钥")
		}
		private, e := card.PrivateKey(slot, pub, piv.KeyAuth{PIN: r.PIN, PINPolicy: pinPolicies[state.PINPolicy]})
		signer, ok := private.(crypto.Signer)
		if e != nil || !ok {
			return empty, errors.New("无法使用槽位签名")
		}
		raw, e := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "PIV-" + r.Slot + "-" + state.Key[:16]}}, cardSigner{signer, state.TouchPolicy, progress})
		if e != nil {
			return empty, errors.New("签署申请失败，请核对 PIN 并按提示触摸")
		}
		state.CSR = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: raw}))
		return state, nil
	case "import":
		if !r.Confirm || pub == nil {
			return empty, errors.New("请确认写入目标槽位")
		}
		ca, e := readCert(r.CA)
		if e != nil {
			return empty, e
		}
		leaf, e := readCert(r.Certificate)
		if e != nil {
			return empty, e
		}
		if e = validateCardCert(slot, pub, old, leaf, ca); e != nil {
			return empty, e
		}
		key, added, e := r.prepare(card)
		if e != nil {
			return empty, e
		}
		defer clear(key)
		if card.SetCertificate(key, slot, leaf) != nil {
			return empty, errors.New("证书写入未确认，请重新读取确认状态")
		}
		state, _, _, e = cardStatus(card, slot)
		if e != nil || state.Previous != fingerprint(leaf.Raw) {
			return empty, errors.New("证书已写入但未能复核，请重新读取")
		}
		state.AddedObjects = added
		return state, nil
	}
	return empty, errors.New("不支持的制卡操作")
}

// Personalisation is explicit, one field at a time. Never reset the applet,
// infer default credentials, or change an existing PIN-protected management key.
func changeInitialSecret(card *piv.YubiKey, r CardRequest) error {
	if r.Slot != "9A" || !r.Confirm || r.Key != "" || r.NewValue == r.PIN {
		return errors.New("仅支持确认后的空白 9A 初始设置")
	}
	// Shared secrets may affect existing 84/9C keys even when 9A is empty.
	slots := []piv.Slot{piv.SlotSignature, piv.SlotKeyManagement, piv.SlotCardAuthentication}
	for n := uint32(0x82); n <= 0x95; n++ {
		slot, ok := piv.RetiredKeyManagementSlot(n)
		if !ok {
			return errors.New("无法核对 PIV 槽位")
		}
		slots = append(slots, slot)
	}
	for _, slot := range slots {
		_, kerr := card.KeyInfo(slot)
		_, cerr := card.Certificate(slot)
		if !errors.Is(kerr, piv.ErrNotFound) || !errors.Is(cerr, piv.ErrNotFound) {
			return errors.New("其他 PIV 槽位已有数据或状态未知，拒绝更改全卡设置")
		}
	}
	if r.Operation == "management" {
		return r.initializeManagement(card.Version(), card.InitializeManagementKey)
	}
	if len(r.NewValue) < 6 || len(r.NewValue) > 8 || r.NewValue == piv.DefaultPIN || r.NewValue == piv.DefaultPUK {
		return errors.New("请输入 6 至 8 字节的非出厂新值")
	}
	if r.Operation == "pin" && r.PIN == piv.DefaultPIN {
		if card.SetPIN(r.PIN, r.NewValue) == nil {
			return nil
		}
	} else if r.Operation == "puk" && r.PIN == piv.DefaultPUK {
		if card.SetPUK(r.PIN, r.NewValue) == nil {
			return nil
		}
	} else {
		return errors.New("只允许更换已知的出厂初始值")
	}
	return errors.New("未确认变更，请核对旧值。请勿连续尝试以免锁卡")
}

func (r CardRequest) initializeManagement(v piv.Version, change func([]byte, []byte, string) error) error {
	if r.ProtectManagement == nil || (!*r.ProtectManagement && r.PIN != "") {
		return errors.New("请核对管理密钥的 PIN 保护设置")
	}
	if *r.ProtectManagement && !r.validPIN() {
		return errors.New("请先更改出厂 PIN，再输入当前 6 至 8 字节的 PIV PIN")
	}
	old, e := hex.DecodeString(r.Management)
	defer clear(old)
	next, f := hex.DecodeString(r.NewValue)
	defer clear(next)
	if e != nil || f != nil || !bytes.Equal(old, piv.DefaultManagementKey) || len(next) != 32 ||
		v.Major != 5 || v.Minor < 4 || v.Minor == 4 && v.Patch < 2 {
		return errors.New("仅支持固件 5.4.2 及以上的 YubiKey 5 将出厂管理密钥更换为 64 位十六进制密钥")
	}
	return change(old, next, r.PIN)
}
