package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

// Only the selected public identity is advertised. The agent has neither a
// key ring nor a general-purpose signing API. One SSHSIG challenge, in the
// pinned host/account namespace, requires one fresh workspace approval.
type elevationAgent struct {
	c        *connection
	pub      ssh.PublicKey
	material sealed
	device   object
	ns       string
	target   object
	ctx      context.Context
}
type approval struct {
	id      string
	owner   *elevationAgent
	ctx     context.Context
	cancel  context.CancelFunc
	granted chan struct{}
	busy    bool
}

func validChallenge(ns string, data []byte) bool {
	if ns == "" || !bytes.HasPrefix(data, []byte("SSHSIG")) {
		return false
	}
	var fields struct {
		Namespace, Reserved, Hash string
		Digest                    []byte
	}
	return ssh.Unmarshal(data[6:], &fields) == nil && fields.Namespace == ns && fields.Reserved == "" && fields.Hash == "sha512" && len(fields.Digest) == 64
}
func (a *elevationAgent) List() ([]*agent.Key, error) {
	return []*agent.Key{{Format: a.pub.Type(), Blob: a.pub.Marshal()}}, nil
}
func (a *elevationAgent) Sign(k ssh.PublicKey, data []byte) (*ssh.Signature, error) {
	return a.SignWithFlags(k, data, 0)
}
func (a *elevationAgent) SignWithFlags(k ssh.PublicKey, data []byte, flags agent.SignatureFlags) (*ssh.Signature, error) {
	if !bytes.Equal(k.Marshal(), a.pub.Marshal()) || !validChallenge(a.ns, data) {
		return nil, invalid
	}
	algorithm := a.pub.Type()
	if algorithm == ssh.KeyAlgoRSA {
		switch flags {
		case agent.SignatureFlagRsaSha256:
			algorithm = ssh.KeyAlgoRSASHA256
		case agent.SignatureFlagRsaSha512:
			algorithm = ssh.KeyAlgoRSASHA512
		default:
			return nil, invalid
		}
	} else if flags != 0 {
		return nil, invalid
	}
	c, s := a.c, a.c.s
	s.mu.Lock()
	if c.state != "connected" || s.key == nil || a.ctx.Err() != nil || c.approval != nil || c.forward != a {
		s.mu.Unlock()
		return nil, locked
	}
	ctx, cancel := context.WithTimeout(a.ctx, 90*time.Second)
	req := &approval{id: uniqueID(), owner: a, ctx: ctx, cancel: cancel, granted: make(chan struct{})}
	c.approval = req
	defer func() {
		cancel()
		s.mu.Lock()
		defer s.mu.Unlock()
		if c.approval == req {
			c.approval = nil
			if a.device != nil {
				c.event(object{"type": "elevation", "stage": "closed"})
			} else {
				c.event(object{"type": "software-elevation", "requestId": nil})
			}
		}
	}()
	if a.device != nil {
		s.mu.Unlock()
		key := securitySigner{c: c, pub: a.pub, credential: a.device}
		sig, err := key.sign(ctx, data)
		if ctx.Err() != nil {
			return nil, invalid
		}
		return sig, err
	}
	e := object{"type": "software-elevation", "requestId": req.id}
	if a.target != nil {
		e["target"] = a.target
	}
	c.event(e)
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, invalid
	case <-req.granted:
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.key == nil || ctx.Err() != nil || c.forward != a {
		return nil, locked
	}
	raw, err := s.db.open(s.key, a.material, "elevation/"+c.id)
	if err != nil {
		return nil, invalid
	}
	defer clear(raw)
	var entry object
	if json.Unmarshal(raw, &entry) != nil {
		return nil, invalid
	}
	key, err := signer(str(entry["privateKey"]), str(entry["passphrase"]))
	if err != nil || !bytes.Equal(a.pub.Marshal(), key.PublicKey().Marshal()) {
		return nil, invalid
	}
	if algorithm != a.pub.Type() {
		alg, ok := key.(ssh.AlgorithmSigner)
		if !ok {
			return nil, invalid
		}
		return alg.SignWithAlgorithm(rand.Reader, data, algorithm)
	}
	return key.Sign(rand.Reader, data)
}
func (a *elevationAgent) Add(agent.AddedKey) error       { return invalid }
func (a *elevationAgent) Remove(ssh.PublicKey) error     { return invalid }
func (a *elevationAgent) RemoveAll() error               { return invalid }
func (a *elevationAgent) Lock([]byte) error              { return invalid }
func (a *elevationAgent) Unlock([]byte) error            { return invalid }
func (a *elevationAgent) Signers() ([]ssh.Signer, error) { return nil, invalid }
func (a *elevationAgent) Extension(string, []byte) ([]byte, error) {
	return nil, agent.ErrExtensionUnsupported
}

var _ agent.ExtendedAgent = (*elevationAgent)(nil)

func (a *elevationAgent) elevationTarget() string {
	host := a.c.host
	identity := host
	if a.target != nil {
		identity = a.target
	}
	return str(identity["username"]) + "@" + str(host["address"]) + ":" + strconv.Itoa(number(identity["port"]))
}
func (c *connection) answerElevation(id, password string, cancel bool) (any, error) {
	req := c.approval
	if req == nil || req.id != id || req.ctx.Err() != nil || req.owner.device != nil {
		return nil, invalid
	}
	if cancel {
		req.cancel()
		return nil, nil
	}
	if req.busy {
		return nil, errors.New("正在验证此次提权请求")
	}
	req.busy = true
	db := c.s.db
	if db.mode() == "yubikey" {
		c.s.hardware.elevation = req
		defer func() {
			if c.s.hardware.elevation == req {
				c.s.hardware.elevation = nil
			}
		}()
	}
	key, err := c.s.authorize(c.w, db, password)
	clear(key)
	if req.ctx.Err() != nil || c.approval != req || c.s.db != db {
		return nil, invalid
	}
	if err != nil {
		if db.mode() == "password" {
			req.busy = false
			return object{"passwordError": err.Error()}, nil
		}
		req.cancel()
		return nil, err
	}
	close(req.granted)
	return nil, nil
}
func (c *connection) softwareAgent(ctx context.Context, pub ssh.PublicKey, entry object) *elevationAgent {
	if c.s.key == nil || ctx.Err() != nil {
		return nil
	}
	switch pub.Type() {
	case ssh.KeyAlgoED25519, ssh.KeyAlgoRSA, ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521:
	default:
		return nil
	}
	raw := encode(object{"privateKey": entry["privateKey"], "passphrase": entry["passphrase"]})
	defer clear(raw)
	material, err := c.s.db.seal(c.s.key, raw, "elevation/"+c.id)
	if err != nil {
		return nil
	}
	return &elevationAgent{c: c, ctx: ctx, pub: pub, material: material}
}
