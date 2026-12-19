//go:build !termdesk_wails

package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Only the unprivileged client in the current interactive session opens TDSIGN.
// No service pipe, PIN or privileged worker is involved.
func remoteLogin() error {
	fail := func() error { _, err := fmt.Fprint(os.Stdout, `{"error":"rdp-login-unavailable"}`); return err }
	if !remoteReader() {
		return fail()
	}
	scan := lines(os.Stdin)
	var input struct {
		Payload string `json:"payload"`
	}
	if !scan.Scan() || json.Unmarshal(scan.Bytes(), &input) != nil || len(input.Payload) == 0 || len(input.Payload) > 16384 {
		return fail()
	}
	if _, err := base64.StdEncoding.Strict().DecodeString(input.Payload); err != nil {
		return fail()
	}
	wts := windows.NewLazySystemDLL("wtsapi32.dll")
	name, _ := windows.BytePtrFromString("TDSIGN")
	channel, _, _ := wts.NewProc("WTSVirtualChannelOpenEx").Call(0xffffffff, uintptr(unsafe.Pointer(name)), 0)
	if channel == 0 {
		return fail()
	}
	defer wts.NewProc("WTSVirtualChannelClose").Call(channel)
	seed := make([]byte, 16)
	if _, err := rand.Read(seed); err != nil {
		return fail()
	}
	nonce := hex.EncodeToString(seed)
	write := func(value string) bool {
		message, err := windows.UTF16FromString(nonce + ":" + value)
		if err != nil {
			return false
		}
		length := uint32((len(message) - 1) * 2)
		var written uint32
		ok, _, _ := wts.NewProc("WTSVirtualChannelWrite").Call(channel, uintptr(unsafe.Pointer(&message[0])), uintptr(length), uintptr(unsafe.Pointer(&written)))
		return ok != 0 && written == length
	}
	if !write(input.Payload) {
		return fail()
	}
	// EOF is cancellation by the owning SSH client. Keep the read bounded.
	ended := make(chan struct{})
	go func() { scan.Scan(); close(ended) }()
	read := wts.NewProc("WTSVirtualChannelRead")
	var line []byte
	var block [4096]byte
	deadline := time.Now().Add(94 * time.Second)
	for len(line) < 3000 && time.Now().Before(deadline) {
		select {
		case <-ended:
			write("cancel")
			return fail()
		default:
		}
		var n uint32
		ok, _, err := read.Call(channel, 250, uintptr(unsafe.Pointer(&block[0])), uintptr(len(block)), uintptr(unsafe.Pointer(&n)))
		if n == 0 && (ok != 0 || err == windows.ERROR_TIMEOUT || err == windows.ERROR_SEM_TIMEOUT || err == windows.ERROR_NO_DATA) {
			continue
		}
		if ok == 0 || n == 0 || n > uint32(len(block)) {
			return fail()
		}
		line = append(line, block[:n]...)
		if len(line)%2 != 0 || !bytes.HasSuffix(line, []byte{10, 0}) {
			continue
		}
		result, err := decodeLoginResponse(nonce, line)
		if err != nil {
			return fail()
		}
		_, err = os.Stdout.Write(result)
		return err
	}
	return fail()
}
