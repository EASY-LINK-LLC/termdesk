// The gateway exposes one local RDP listener. It has no shell, file or general forwarding service.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strconv"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

type configuration struct {
	Port         int      `json:"port"`
	RDP          int      `json:"rdp"`
	Keys         []string `json:"keys"`
	PreviousPort int      `json:"previousPort,omitempty"`
}
type gateway struct {
	config   configuration
	ssh      *ssh.ServerConfig
	policy   func(bool) (bool, error)
	policyMu sync.Mutex
	configMu sync.RWMutex
	allowed  map[string]bool
	// Persist a new configuration and activate its listeners before acknowledging it.
	apply func(configuration) error
}

func newGateway(config configuration, signer ssh.Signer, policy func(bool) (bool, error)) (*gateway, error) {
	if config.Port < 1 || config.Port > 65535 || config.RDP < 1 || config.RDP > 65535 || config.Port == config.RDP || len(config.Keys) == 0 || len(config.Keys) > 64 {
		return nil, errors.New("invalid gateway configuration")
	}
	allowed, err := authorized(config.Keys)
	if err != nil {
		return nil, err
	}
	g := &gateway{config: config, policy: policy, allowed: allowed}
	server := &ssh.ServerConfig{MaxAuthTries: 4, PublicKeyCallback: func(c ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		g.configMu.RLock()
		defer g.configMu.RUnlock()
		if c.User() != "termdesk" || !g.allowed[string(k.Marshal())] {
			return nil, errors.New("key not authorized")
		}
		return &ssh.Permissions{}, nil
	}}
	server.AddHostKey(signer)
	g.ssh = server
	return g, nil
}
func authorized(lines []string) (map[string]bool, error) {
	allowed := map[string]bool{}
	for _, line := range lines {
		k, _, opts, rest, err := ssh.ParseAuthorizedKey([]byte(line))
		if err != nil || len(opts) != 0 || len(bytes.TrimSpace(rest)) != 0 {
			return nil, errors.New("公钥格式无效")
		}
		allowed[string(k.Marshal())] = true
	}
	return allowed, nil
}

type settings struct {
	Port int      `json:"port"`
	Keys []string `json:"keys"`
}

func (g *gateway) configure(current int, change settings, confirm bool) error {
	g.configMu.Lock()
	defer g.configMu.Unlock()
	next := g.config
	if g.apply == nil {
		return errors.New("网关不支持在线配置")
	}
	if confirm {
		if current != next.Port {
			return errors.New("请先通过新的安全登录端口连接")
		}
		if next.PreviousPort == 0 {
			return nil
		}
		next.PreviousPort = 0
	} else {
		if change.Port < 1 || change.Port > 65535 || change.Port == next.RDP || len(change.Keys) > 64 {
			return errors.New("网关配置无效")
		}
		if change.Port != next.Port {
			if next.PreviousPort != 0 && change.Port != next.PreviousPort {
				return errors.New("请先用新端口重新连接后再更改端口")
			}
			next.PreviousPort = next.Port
			next.Port = change.Port
		}
		next.Keys = append([]string(nil), next.Keys...)
		known, _ := authorized(next.Keys)
		for _, line := range change.Keys {
			parsed, err := authorized([]string{line})
			if err != nil {
				return err
			}
			for id := range parsed {
				if !known[id] {
					next.Keys = append(next.Keys, line)
					known[id] = true
				}
			}
		}
		if len(next.Keys) > 64 {
			return errors.New("此主机最多允许 64 把密钥")
		}
	}
	if err := g.apply(next); err != nil {
		return err
	}
	g.allowed, _ = authorized(next.Keys)
	g.config.Port, g.config.PreviousPort, g.config.Keys = next.Port, next.PreviousPort, next.Keys
	return nil
}

func (g *gateway) serve(raw net.Conn) {
	defer raw.Close()
	raw.SetDeadline(time.Now().Add(120 * time.Second))
	conn, channels, requests, err := ssh.NewServerConn(raw, g.ssh)
	if err != nil {
		return
	}
	defer conn.Close()
	raw.SetDeadline(time.Time{})
	go ssh.DiscardRequests(requests)
	var mu sync.Mutex
	active := false
	for incoming := range channels {
		if incoming.ChannelType() != "session" {
			incoming.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		ch, reqs, err := incoming.Accept()
		if err != nil {
			return
		}
		go func() {
			defer ch.Close()
			for req := range reqs {
				var op struct{ Name string }
				if req.Type != "subsystem" || ssh.Unmarshal(req.Payload, &op) != nil {
					req.Reply(false, nil)
					continue
				}
				switch op.Name {
				case "termdesk-rdp":
					mu.Lock()
					if active {
						mu.Unlock()
						req.Reply(false, nil)
						return
					}
					rdp, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(g.config.RDP)), 5*time.Second)
					if err != nil {
						mu.Unlock()
						req.Reply(false, nil)
						return
					}
					active = true
					mu.Unlock()
					defer func() { mu.Lock(); active = false; mu.Unlock() }()
					defer rdp.Close()
					req.Reply(true, nil)
					go ssh.DiscardRequests(reqs)
					go func() { io.Copy(rdp, ch); rdp.Close() }()
					io.Copy(ch, rdp)
				case "termdesk-configure", "termdesk-confirm-port":
					mu.Lock()
					ready := active
					mu.Unlock()
					if !ready {
						req.Reply(false, nil)
						return
					}
					req.Reply(true, nil)
					var change settings
					confirm := op.Name == "termdesk-confirm-port"
					var err error
					if !confirm {
						deadline := time.AfterFunc(15*time.Second, func() { ch.Close() })
						data, readErr := io.ReadAll(io.LimitReader(ch, 131073))
						deadline.Stop()
						if readErr != nil || len(data) > 131072 || json.Unmarshal(data, &change) != nil {
							err = errors.New("网关配置无效")
						}
					}
					if err == nil {
						err = g.configure(raw.LocalAddr().(*net.TCPAddr).Port, change, confirm)
					}
					if err != nil {
						json.NewEncoder(ch).Encode(map[string]string{"error": err.Error()})
					} else {
						json.NewEncoder(ch).Encode(map[string]bool{"saved": true})
					}
				case "termdesk-status", "termdesk-close-password":
					closePassword := op.Name == "termdesk-close-password"
					mu.Lock()
					ready := active
					mu.Unlock()
					if closePassword && !ready {
						req.Reply(false, nil)
						return
					}
					req.Reply(true, nil)
					g.policyMu.Lock()
					closed, err := g.policy(closePassword)
					g.policyMu.Unlock()
					if err != nil {
						json.NewEncoder(ch).Encode(map[string]string{"error": err.Error()})
					} else {
						json.NewEncoder(ch).Encode(map[string]bool{"closed": closed})
					}
				default:
					req.Reply(false, nil)
				}
				return
			}
		}()
	}
}
