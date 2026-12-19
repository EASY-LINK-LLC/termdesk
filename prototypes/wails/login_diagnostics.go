package main

import (
	"context"
	"errors"
	"io"
	"net"
	"runtime"
	"slices"
	"syscall"

	"golang.org/x/crypto/ssh"
)

// Only fixed result codes cross the rule boundary. SSH disconnect reasons,
// network errors and key parser errors may contain untrusted text.
// Use a string alias so goja exposes primitive strings for strict JS comparisons.
type loginResult = string

const (
	loginOK               loginResult = "ok"
	loginCancelled        loginResult = "cancelled"
	loginTimeout          loginResult = "loginTimeout"
	loginBusy             loginResult = "busy"
	loginUnavailable      loginResult = "unavailable"
	loginCredential       loginResult = "credential"
	loginPrivateKey       loginResult = "privateKey"
	loginPublicKey        loginResult = "publicKey"
	loginDNS              loginResult = "dns"
	loginRefused          loginResult = "refused"
	loginUnreachable      loginResult = "unreachable"
	loginDialTimeout      loginResult = "dialTimeout"
	loginNetwork          loginResult = "network"
	loginDisconnected     loginResult = "disconnected"
	loginHostChanged      loginResult = "hostChanged"
	loginNegotiation      loginResult = "negotiation"
	loginHandshake        loginResult = "handshake"
	loginHandshakeTimeout loginResult = "handshakeTimeout"
	loginKeyUnconfirmed   loginResult = "keyUnconfirmed"
	loginKeyUnavailable   loginResult = "keyUnavailable"
	loginSigned           loginResult = "signedButNotLoggedIn"
	loginAuthFailed       loginResult = "authFailed"
	loginAdditionalAuth   loginResult = "additionalAuth"
	loginDevice           loginResult = "device"
	loginPIN              loginResult = "pinIncorrect"
	loginPINLocked        loginResult = "pinLocked"
	loginTouchTimeout     loginResult = "touchTimeout"
	loginDeviceMismatch   loginResult = "deviceMismatch"
	loginDeviceMissing    loginResult = "deviceMissing"
	loginSignatureInvalid loginResult = "signatureInvalid"
	loginNotVerified      loginResult = "notVerified"
	loginForward          loginResult = "forward"
	loginAdmin            loginResult = "admin"
)

// Windows ConnectEx can return Win32 or Winsock codes, distinct from Go's
// synthetic POSIX errno constants on that platform.
func networkResult(err error, platform string) loginResult {
	var dns *net.DNSError
	var ne net.Error
	switch {
	case errors.As(err, &dns):
		return loginDNS
	case errors.Is(err, context.Canceled):
		return loginCancelled
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		return loginDialTimeout
	case errors.Is(err, syscall.ECONNREFUSED):
		return loginRefused
	case errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EHOSTUNREACH):
		return loginUnreachable
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return loginDisconnected
	}
	var code syscall.Errno
	if platform == "windows" && errors.As(err, &code) {
		switch code {
		case 1225, 10061:
			return loginRefused
		case 1231, 1232, 10051, 10065:
			return loginUnreachable
		case 121, 10060:
			return loginDialTimeout
		case 64, 10054:
			return loginDisconnected
		}
	}
	return loginNetwork
}

type loginProgress struct {
	authenticating, partial, keyUnavailable bool
}

// Observe only. Let x/crypto select exactly the existing auth methods.
func (p *loginProgress) observe(info *ssh.ClientAuthContext) (ssh.AuthMethod, error) {
	if !p.authenticating {
		p.keyUnavailable = !slices.Contains(info.AllowedMethods, "publickey")
	}
	p.authenticating = true
	p.partial = len(info.PartialSuccessMethods) > 0
	return nil, nil
}

var errLoginHostChanged = errors.New("SSH host identity mismatch")

func (p *loginProgress) config(user string, key ssh.PublicKey) *ssh.ClientConfig {
	pinned := ssh.FixedHostKey(key)
	return &ssh.ClientConfig{
		User: user,
		HostKeyCallback: func(host string, addr net.Addr, actual ssh.PublicKey) error {
			if err := pinned(host, addr, actual); err != nil {
				return errLoginHostChanged
			}
			return nil
		},
		AuthCallback: p.observe,
	}
}

func (p *loginProgress) result(ctx context.Context, err error, probe *publicCheck, device *deviceLogin, usingKey bool) loginResult {
	var negotiation *ssh.AlgorithmNegotiationError
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		return loginCancelled
	case errors.Is(err, errLoginHostChanged):
		return loginHostChanged
	case ctx.Err() != nil:
		if !p.authenticating {
			return loginHandshakeTimeout
		}
		return loginTimeout
	case errors.As(err, &negotiation):
		return loginNegotiation
	case probe != nil && probe.accepted:
		// The original acceptance check intentionally stops before signing.
		return loginOK
	case err == nil && (!p.authenticating || probe != nil):
		// A server accepting "none" has not verified the selected credential.
		return loginNotVerified
	case err == nil:
		return loginOK
	case device.failure != nil:
		return loginDevice
	case p.partial:
		return loginAdditionalAuth
	case networkResult(err, runtime.GOOS) == loginDisconnected:
		return loginDisconnected
	case !p.authenticating:
		return loginHandshake
	case p.keyUnavailable && usingKey:
		return loginKeyUnavailable
	case device.signed:
		return loginSigned
	case probe != nil || device.signer != nil:
		return loginKeyUnconfirmed
	default:
		return loginAuthFailed
	}
}

// Keep the original FIDO reader's distinctions in the account panel without
// exposing arbitrary helper output to the rules engine.
func deviceResult(err error) loginResult {
	switch err.Error() {
	case "FIDO2 PIN 错误":
		return loginPIN
	case "FIDO2 PIN 已锁定":
		return loginPINLocked
	case "等待触摸超时":
		return loginTouchTimeout
	case "当前 YubiKey 上没有所选 SSH 凭据", "当前 YubiKey 未匹配这台主机的登录钥匙", "YubiKey 已更换，请重新读取钥匙":
		return loginDeviceMismatch
	case "未检测到可用的 YubiKey，请检查连接和 FIDO2 接口", "YubiKey 已断开，请重新插入后再试":
		return loginDeviceMissing
	case "钥匙签名与已保存的公钥不匹配":
		return loginSignatureInvalid
	case "YubiKey 操作已取消":
		return loginCancelled
	default:
		return loginDevice
	}
}

func (p *loginProgress) connectionMessage(ctx context.Context, err error, device *deviceLogin, usingKey bool) string {
	switch p.result(ctx, err, nil, device, usingKey) {
	case loginDevice:
		// The device helper already restricts failures to local diagnostics.
		return device.failure.Error()
	case loginNegotiation:
		return "SSH 算法协商失败，请核对客户端与服务器支持的算法"
	case loginKeyUnavailable:
		return "当前 SSH 登录步骤不支持公钥认证，请核对账号和登录策略"
	case loginKeyUnconfirmed:
		return "SSH 服务未确认 YubiKey 公钥，请核对目标账号和已授权的公钥"
	case loginSigned:
		return "YubiKey 已签名，但 SSH 登录未通过，请核对服务器认证策略"
	case loginAdditionalAuth:
		return "SSH 服务器要求额外认证，尚未完成登录"
	case loginDisconnected:
		return "SSH 连接已中断，请检查服务器状态"
	case loginHandshake:
		return "服务器身份未确认或 SSH 协商失败"
	default:
		return "认证失败，请检查用户名、密码或私钥"
	}
}
