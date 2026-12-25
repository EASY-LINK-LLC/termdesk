package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestRequestBoundary(t *testing.T) {
	for _, req := range []string{
		`{"action":"detect"}`,
		`{"action":"match","candidates":[{"id":"fixture","handle":"QQ==","application":"ssh:fixture","deviceSerial":13}]}`,
		`{"action":"sign","id":"fixture","handle":"QQ==","publicKey":"fixture","application":"ssh:fixture","challenge":"fixture"}`,
	} {
		var s requestState
		if _, err := s.accept([]byte(req)); err != nil || !s.complete {
			t.Fatal("refused valid action")
		}
		if _, err := s.accept([]byte(req)); err == nil {
			t.Fatal("replayed request")
		}
	}
	for _, req := range []string{
		`{"action":"read","pin":"fixture"}`, `{"action":"detect","path":"other"}`,
		`{"action":"match","candidates":[{"id":"x","application":"https://example.org","handle":"x"}]}`,
		`{"action":"run"}`, `{"action":"create","args":[]}`, `{"action":"sign"}`, `{"action":"read"}{}`,
		strings.Repeat(" ", maxLine) + `{"action":"read"}`,
	} {
		var s requestState
		if _, err := s.accept([]byte(req)); err == nil {
			t.Fatal("accepted invalid operation")
		}
	}
	var s requestState
	for _, req := range []string{`{"action":"create"}`, `{"check":true}`, `{"action":"create","serial":11,"pin":"fixture","name":"测试","username":"dev"}`} {
		if _, err := s.accept([]byte(req)); err != nil {
			t.Fatal(err)
		}
	}
	if !s.complete {
		t.Fatal("request incomplete")
	}
	if _, err := s.accept([]byte(`{"check":true}`)); err == nil {
		t.Fatal("probe after PIN")
	}
}

func TestSubmissionMustMatchOperation(t *testing.T) {
	for _, line := range []string{
		`{"action":"create","serial":22,"pin":"fixture","name":"new","username":"dev"}`,
		`{"action":"read","serial":22,"pin":"fixture","name":"new"}`,
		`{"action":"read","serial":22.5,"pin":"fixture"}`,
		`{"action":"read","serial":22,"pin":""}`,
		`{"check":true,"serial":22}`,
	} {
		var s requestState
		if _, err := s.accept([]byte(`{"action":"read"}`)); err != nil {
			t.Fatal(err)
		}
		if _, err := s.accept([]byte(line)); err == nil {
			t.Fatal("unexpected management submission accepted")
		}
	}
}

// Child process used only by tests. It never opens a physical device.
func TestDummyWorker(t *testing.T) {
	if os.Getenv("TERMDESK_DUMMY") != "1" {
		return
	}
	sc := lines(os.Stdin)
	if !sc.Scan() || sc.Text() != `{"action":"read"}` {
		os.Exit(2)
	}
	fmt.Fprintln(os.Stderr, "untrusted diagnostic")
	fmt.Fprintln(os.Stderr, "pcsc")
	fmt.Println(`{"serials":[11,22]}`)
	if !sc.Scan() || sc.Text() != `{"check":true}` {
		os.Exit(3)
	}
	fmt.Println(`{"serials":[22]}`)
	if !sc.Scan() || sc.Text() != `{"pin":"fixture","serial":22}` {
		os.Exit(4)
	}
	fmt.Fprint(os.Stdout, `{"result":{"entries":[]}}`)
	os.Exit(0)
}

func dummy(ctx context.Context) *exec.Cmd {
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDummyWorker$")
	cmd.Env = append(os.Environ(), "TERMDESK_DUMMY=1")
	return cmd
}

func start(t *testing.T) (net.Conn, context.CancelFunc, <-chan struct{}) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	server, client := net.Pipe()
	t.Cleanup(func() { client.Close() })
	done := make(chan struct{})
	go func() { defer close(done); serve(ctx, server, dummy) }()
	return client, cancel, done
}

func wait(t *testing.T, done <-chan struct{}) {
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("worker did not exit")
	}
}

func TestManagementRelay(t *testing.T) {
	client, _, done := start(t)
	input, send := io.Pipe()
	defer send.Close()
	var stdout, stderr bytes.Buffer
	result := make(chan error, 1)
	go func() { result <- relay(client, input, &stdout, &stderr) }()
	for _, line := range []string{`{"action":"read"}`, `{"check":true}`, `{"action":"read","serial":22,"pin":"fixture"}`} {
		if _, err := fmt.Fprintln(send, line); err != nil {
			t.Fatal(err)
		}
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if stdout.String() != `{"serials":[11,22]}
{"serials":[22]}
{"result":{"entries":[]}}` || stderr.String() != "pcsc\n" {
		t.Fatal("unexpected output or diagnostics")
	}
	client.Close()
	wait(t, done)
}

func TestCancelWhileWaitingForPIN(t *testing.T) {
	for _, cause := range []string{"disconnect", "lock", "invalid"} {
		t.Run(cause, func(t *testing.T) {
			client, cancel, done := start(t)
			fmt.Fprintln(client, `{"action":"read"}`)
			r := bufio.NewReader(client)
			for {
				line, err := r.ReadString('\n')
				if err != nil {
					t.Fatal(err)
				}
				if strings.HasPrefix(line, "+") {
					break
				}
			}
			switch cause {
			case "disconnect":
				client.Close()
			case "lock":
				cancel()
			case "invalid":
				fmt.Fprintln(client, `{"action":"create","serial":22,"pin":"fixture","name":"test","username":"dev"}`)
			}
			wait(t, done)
		})
	}
}

func TestBoundRuntime(t *testing.T) {
	// The packaging check passes the digest embedded in the service EXE
	// via -X termdesk.local/fido-service.runtimeDigest=... in the test binary.
	if dir := os.Getenv("TERMDESK_VERIFY_TREE"); dir != "" {
		if !validRuntime(dir) {
			t.Fatal("packaged runtime integrity failure")
		}
		return
	}
	old := runtimeDigest
	defer func() { runtimeDigest = old }()
	dir := t.TempDir()
	file := dir + "/credentials.py"
	if err := os.WriteFile(file, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	runtimeDigest = ""
	if validRuntime(dir) {
		t.Fatal("unbound runtime")
	}
	runtimeDigest = "4bd3d3aa9082c2103e811e1216881e5c387f7b1dd89f2a3417afd8e9d9e6028e"
	if !validRuntime(dir) {
		t.Fatal("valid runtime rejected")
	}
	if err := os.WriteFile(file, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	if validRuntime(dir) {
		t.Fatal("replacement accepted")
	}
}

func TestPINSteps(t *testing.T) {
	const setup = `{"action":"create","serial":11,"step":"setup","newPin":"fixture"}`
	const finish = `{"action":"create","serial":11,"step":"continue","name":"","username":"dev"}`
	var s requestState
	accept := func(line string, wantOK bool) {
		t.Helper()
		if _, err := s.accept([]byte(line)); (err == nil) != wantOK {
			t.Fatal("unexpected PIN protocol transition")
		}
	}
	accept(`{"action":"create"}`, true)
	accept(finish, false)
	accept(setup, true)
	accept(`{"check":true}`, true)
	accept(`{"action":"create","serial":12,"step":"continue","name":"","username":"dev"}`, false)
	accept(`{"action":"create","serial":11,"step":"continue","name":"","username":"dev","pin":"fixture"}`, false)
	accept(`{"action":"create","serial":11,"step":"discard"}`, true)
	accept(finish, false)
	accept(setup, true)
	accept(finish, true)
	accept(finish, false)
	s = requestState{}
	accept(`{"action":"read"}`, true)
	accept(`{"action":"read","serial":11,"step":"setup","newPin":"fixture"}`, false)
	s = requestState{}
	accept(`{"action":"pin"}`, false)
	accept(`{"action":"create"}`, true)
	accept(`{"action":"create","serial":11,"step":"change","pin":"current","newPin":"fixture"}`, false)
	accept(`{"action":"create","serial":11,"step":"setup","pin":"current","newPin":"fixture"}`, false)
}
