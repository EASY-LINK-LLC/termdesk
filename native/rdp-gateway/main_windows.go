package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"embed"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/sys/windows/svc"
)

//go:embed firewall.ps1
var firewall string

//go:embed LICENSE-*
var licenses embed.FS

const serviceName = "TermDeskRdpGateway"

func runPolicy(port int, closePassword bool) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	mode := "status"
	if closePassword {
		mode = "close"
	}
	cmd := exec.CommandContext(ctx, filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", firewall)
	cmd.Env = append(os.Environ(), "TD_RDP_PORT="+strconv.Itoa(port), "TD_RDP_ACTION="+mode)
	output, err := cmd.Output()
	if err != nil {
		return false, errors.New("Windows 防火墙未能验证规则，请在服务器上检查防火墙和组策略")
	}
	switch strings.TrimSpace(string(output)) {
	case "closed":
		return true, nil
	case "open":
		return false, nil
	}
	return false, errors.New("Windows 防火墙返回未知状态")
}

type service struct {
	g         *gateway
	directory string
}

func allowGatewayPort(port int, exe string, create bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	script := `$ErrorActionPreference='Stop'
 $port=[int]$env:TD_PORT
 $name="TermDesk-RDP-Gateway-$port"
 $rule=Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
 if($env:TD_ADD -eq 'true'){
   if(!$rule){New-NetFirewallRule -Name $name -DisplayName $name -Direction Inbound -Profile Any -Protocol TCP -LocalPort $port -Program $env:TD_EXE -Action Allow | Out-Null}
 }elseif($rule){$rule | Remove-NetFirewallRule}`
	cmd := exec.CommandContext(ctx, filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script)
	cmd.Env = append(os.Environ(), "TD_PORT="+strconv.Itoa(port), "TD_EXE="+exe, "TD_ADD="+strconv.FormatBool(create))
	if err := cmd.Run(); err != nil {
		return errors.New("无法更新网关端口防火墙规则")
	}
	return nil
}
func saveConfig(dir string, c configuration) error {
	f, err := os.CreateTemp(dir, "config-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(c)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), filepath.Join(dir, "config.json"))
}

func (s service) Execute(_ []string, changes <-chan svc.ChangeRequest, state chan<- svc.Status) (bool, uint32) {
	state <- svc.Status{State: svc.StartPending}
	listeners := map[int]net.Listener{}
	slots := make(chan struct{}, 64)
	accept := func(listener net.Listener) {
		for {
			c, e := listener.Accept()
			if e != nil {
				return
			}
			select {
			case slots <- struct{}{}:
				go func() { defer func() { <-slots }(); s.g.serve(c) }()
			default:
				c.Close()
			}
		}
	}
	defer func() {
		s.g.configMu.Lock()
		defer s.g.configMu.Unlock()
		s.g.apply = nil
		for _, listener := range listeners {
			listener.Close()
		}
	}()
	for _, port := range []int{s.g.config.Port, s.g.config.PreviousPort} {
		if port == 0 {
			continue
		}
		listener, err := net.Listen("tcp", ":"+strconv.Itoa(port))
		if err != nil {
			continue
		}
		listeners[port] = listener
	}
	if len(listeners) == 0 {
		return false, 1
	}
	exe := filepath.Join(s.directory, "TermDeskGateway.exe")
	s.g.apply = func(next configuration) error {
		var added net.Listener
		if listeners[next.Port] == nil {
			var err error
			added, err = net.Listen("tcp", ":"+strconv.Itoa(next.Port))
			if err != nil {
				return errors.New("新端口无法监听，请更换端口")
			}
			if err = allowGatewayPort(next.Port, exe, true); err != nil {
				added.Close()
				return err
			}
		}
		if err := saveConfig(s.directory, next); err != nil {
			if added != nil {
				added.Close()
				allowGatewayPort(next.Port, exe, false)
			}
			return errors.New("无法保存网关配置")
		}
		if added != nil {
			listeners[next.Port] = added
			go accept(added)
		}
		for port, listener := range listeners {
			if port != next.Port && port != next.PreviousPort {
				listener.Close()
				delete(listeners, port)
				allowGatewayPort(port, exe, false)
			}
		}
		return nil
	}
	s.g.configMu.Lock()
	for _, listener := range listeners {
		go accept(listener)
	}
	s.g.configMu.Unlock()
	state <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for c := range changes {
		switch c.Cmd {
		case svc.Interrogate:
			state <- c.CurrentStatus
		case svc.Stop, svc.Shutdown:
			state <- svc.Status{State: svc.StopPending}
			return false, 0
		}
	}
	return false, 0
}
func run() error {
	if len(os.Args) == 2 && os.Args[1] == "licenses" {
		files, err := licenses.ReadDir(".")
		if err != nil {
			return err
		}
		for _, item := range files {
			data, err := licenses.ReadFile(item.Name())
			if err != nil {
				return err
			}
			fmt.Printf("%s\n%s\n", item.Name(), data)
		}
		return nil
	}

	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	keyPath := filepath.Join(dir, "server.key")
	if len(os.Args) == 2 && os.Args[1] == "init" {
		if _, err := os.Stat(keyPath); os.IsNotExist(err) {
			_, key, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				return err
			}
			der, err := x509.MarshalPKCS8PrivateKey(key)
			if err != nil {
				return err
			}
			file, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			if err != nil {
				return err
			}
			err = pem.Encode(file, &pem.Block{Type: "PRIVATE KEY", Bytes: der})
			e := file.Close()
			if err != nil {
				return err
			}
			if e != nil {
				return e
			}
		}
	}
	data, err := os.ReadFile(keyPath)
	if err != nil {
		return err
	}
	key, err := ssh.ParsePrivateKey(data)
	if err != nil {
		return err
	}
	data, err = os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		return err
	}
	var config configuration
	if err = json.Unmarshal(bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf}), &config); err != nil {
		return err
	}
	g, err := newGateway(config, key, func(close bool) (bool, error) { return runPolicy(config.RDP, close) })
	if err != nil {
		return err
	}
	if len(os.Args) == 2 && os.Args[1] == "init" {
		fmt.Println(ssh.FingerprintSHA256(key.PublicKey()))
		return nil
	}
	return svc.Run(serviceName, service{g, dir})
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
