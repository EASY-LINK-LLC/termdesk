package main

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"
	"github.com/go-piv/piv-go/v2/piv"
)

type connectRequest struct {
	Endpoint, Instance                       string
	DeviceCert, DeviceKey, DeviceFingerprint string
	TLSCertificate                           []byte
	PrivateIssuer                            bool
	SSHKey                                   []byte
	Public                                   []byte
}
type proof struct {
	Cert      []byte `json:"cert"`
	Signature []byte `json:"signature"`
}
type result struct {
	Status int    `json:"status"`
	Body   []byte `json:"body"`
}

func loginProof(binding []byte, in *json.Decoder, out *json.Encoder) (proof, error) {
	names, err := piv.Cards()
	if err != nil || len(names) != 1 {
		return proof{}, errors.New("请仅插入一把已绑定的 9A 登录钥匙")
	}
	card, err := piv.Open(names[0])
	if err != nil {
		return proof{}, errors.New("无法打开 YubiKey")
	}
	defer card.Close()
	cert, err := card.Certificate(piv.SlotAuthentication)
	if err != nil {
		return proof{}, errors.New("无法读取 9A 登录证书")
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() || time.Now().Before(cert.NotBefore) || !time.Now().Before(cert.NotAfter) {
		return proof{}, errors.New("需要有效的 9A P-256 证书")
	}
	asked := false
	key, err := card.PrivateKey(piv.SlotAuthentication, pub, piv.KeyAuth{PINPrompt: func() (string, error) {
		var reply struct{ PIN string }
		if asked || out.Encode(map[string]bool{"request_pin": true}) != nil {
			return "", invalid
		}
		asked = true
		if in.Decode(&reply) != nil || len(reply.PIN) < 6 || len(reply.PIN) > 8 {
			return "", invalid
		}
		return reply.PIN, nil
	}})
	signer, ok := key.(crypto.Signer)
	if err != nil || !ok {
		return proof{}, errors.New("无法使用 9A 登录密钥")
	}
	digest := loginDigest(binding, cert.Raw)
	signature, err := signer.Sign(rand.Reader, digest, crypto.SHA256)
	if err != nil || !ecdsa.VerifyASN1(pub, digest, signature) {
		return proof{}, errors.New("9A 登录签名失败，请核对钥匙。PIN 有误时请勿反复重试")
	}
	return proof{cert.Raw, signature}, nil
}

func loginDigest(binding, cert []byte) []byte {
	sum := sha256.Sum256(cert)
	h := sha256.New()
	h.Write([]byte("OpsDesk/TermDesk/PIV9A/Login/v1\x00"))
	h.Write(binding)
	h.Write(sum[:])
	return h.Sum(nil)
}

type channel struct {
	socket *websocket.Conn
	tx, rx *noise.CipherState
}

func dial(ctx context.Context, req connectRequest, client *http.Client) (channel, []byte, error) {
	u, err := url.Parse(req.Endpoint)
	if err != nil || u.Scheme != "wss" || u.User != nil || u.Host == "" || u.RawQuery != "" || u.Fragment != "" || len(req.SSHKey) != 32 || len(req.Public) != 32 || len(req.Instance) != 32 {
		return channel{}, nil, invalid
	}
	hs, err := noise.NewHandshakeState(noise.Config{CipherSuite: noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256), Pattern: noise.HandshakeNK, Initiator: true, PeerStatic: req.Public, Prologue: []byte("OpsDesk/desktop/v1/" + req.Instance)})
	if err != nil {
		return channel{}, nil, err
	}
	socket, _, err := websocket.Dial(ctx, req.Endpoint, &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		return channel{}, nil, errors.New("无法建立 WSS 连接，请检查 HTTPS 证书和 WebSocket 代理")
	}
	socket.SetReadLimit(65535)
	hello, _, _, err := hs.WriteMessage(nil, req.SSHKey)
	if err != nil || socket.Write(ctx, websocket.MessageBinary, hello) != nil {
		socket.CloseNow()
		return channel{}, nil, invalid
	}
	kind, reply, err := socket.Read(ctx)
	if err != nil || kind != websocket.MessageBinary {
		socket.CloseNow()
		return channel{}, nil, invalid
	}
	challenge, tx, rx, err := hs.ReadMessage(nil, reply)
	if err != nil || len(challenge) != 32 {
		socket.CloseNow()
		return channel{}, nil, errors.New("Noise 服务器身份验证失败")
	}
	return channel{socket, tx, rx}, hs.ChannelBinding(), nil
}

func (c channel) exchange(ctx context.Context, request []byte) (result, error) {
	if len(request) > 60000 {
		return result{}, invalid
	}
	ciphertext, err := c.tx.Encrypt(nil, nil, request)
	if err != nil || c.socket.Write(ctx, websocket.MessageBinary, ciphertext) != nil {
		return result{}, invalid
	}
	var res result
	for {
		kind, msg, err := c.socket.Read(ctx)
		if err != nil || kind != websocket.MessageBinary {
			return result{}, invalid
		}
		b, err := c.rx.Decrypt(nil, nil, msg)
		if err != nil || len(b) < 3 || b[2] > 1 || len(res.Body)+len(b)-3 > 4<<20 {
			return result{}, invalid
		}
		status := int(binary.BigEndian.Uint16(b))
		if status < 200 || status > 599 || res.Status != 0 && res.Status != status {
			return result{}, invalid
		}
		res.Status = status
		res.Body = append(res.Body, b[3:]...)
		if b[2] == 0 {
			return res, nil
		}
		if len(b) != 60003 {
			return result{}, invalid
		}
	}
}

// Bind WSS to the exact HTTPS certificate approved in this login. The
// private trust anchor is scoped to this connection, with normal Go TLS
// hostname, expiry and usage checks in both modes.
func channelTLS(req connectRequest) (*tls.Config, error) {
	leaf, err := x509.ParseCertificate(req.TLSCertificate)
	if err != nil || leaf.IsCA {
		return nil, invalid
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if req.DeviceCert != "" || req.DeviceKey != "" || req.DeviceFingerprint != "" {
		pair, fingerprint, err := devicePair(req)
		if err != nil || req.DeviceFingerprint != fingerprint {
			return nil, invalid
		}
		cfg.Certificates = []tls.Certificate{pair}
		cfg.MinVersion = tls.VersionTLS13
	}
	if req.PrivateIssuer {
		cfg.RootCAs = x509.NewCertPool()
		cfg.RootCAs.AddCert(leaf)
	}
	cfg.VerifyConnection = func(state tls.ConnectionState) error {
		if len(state.PeerCertificates) == 0 || !leaf.Equal(state.PeerCertificates[0]) {
			return errors.New("服务器 HTTPS 证书已变化，请重新连接并核对指纹")
		}
		return nil
	}
	return cfg, nil
}

// The desktop supplies the approved certificate, public key and destination. Signing
// happens after NK authenticates the peer; no IPC command can pass a digest.
func runChannel() error {
	in := json.NewDecoder(os.Stdin)
	in.DisallowUnknownFields()
	out := json.NewEncoder(os.Stdout)
	var req connectRequest
	if in.Decode(&req) != nil {
		return invalid
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cfg, err := channelTLS(req)
	if err != nil {
		return err
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	c, binding, err := dial(ctx, req, client)
	if err != nil {
		return err
	}
	defer c.socket.CloseNow()
	signed, err := loginProof(binding, in, out)
	if err != nil {
		return err
	}
	data, err := json.Marshal(signed)
	if err != nil {
		return invalid
	}
	ok, err := c.exchange(ctx, data)
	if err != nil || ok.Status != 200 {
		return errors.New("9A 认证失败，请检查证书和账号绑定")
	}
	cancel()
	if out.Encode(ok) != nil {
		return invalid
	}
	for {
		var raw json.RawMessage
		if err = in.Decode(&raw); err == io.EOF {
			return nil
		} else if err != nil {
			return invalid
		}
		call, done := context.WithTimeout(context.Background(), 15*time.Second)
		response, err := c.exchange(call, raw)
		done()
		if err != nil || out.Encode(response) != nil {
			return errors.New("团队加密连接已断开")
		}
	}
}
