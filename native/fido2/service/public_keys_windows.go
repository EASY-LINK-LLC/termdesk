//go:build !termdesk_wails

package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Only the unprivileged --client runs this path. Neither the service nor
// its hardware worker ever receives an RDP packet or authorizes an RDP user.
func remoteReader() bool {
	const currentSession = 0xffffffff
	const clientProtocolType = 16
	var proto *uint16
	var size uint32
	ok, _, _ := querySession.Call(0, currentSession, clientProtocolType, uintptr(unsafe.Pointer(&proto)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || proto == nil {
		return false
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(proto)))
	return size >= 2 && *proto == 2
}

func receivePublicKeys() error {
	scan := lines(os.Stdin)
	if !scan.Scan() {
		return invalid
	}
	var request requestState
	if _, err := request.accept(scan.Bytes()); err != nil {
		return err
	}
	reply := func(code string) error { _, err := fmt.Fprintf(os.Stdout, `{"error":%q}`, code); return err }
	if request.action != "read" {
		return reply("rdp-local-only")
	}
	wts := windows.NewLazySystemDLL("wtsapi32.dll")
	name, _ := windows.BytePtrFromString("TDPUB")
	channel, _, _ := wts.NewProc("WTSVirtualChannelOpenEx").Call(0xffffffff, uintptr(unsafe.Pointer(name)), 0)
	if channel == 0 {
		return reply("rdp-public-unavailable")
	}
	defer wts.NewProc("WTSVirtualChannelClose").Call(channel)
	seed := make([]byte, 16)
	if _, err := rand.Read(seed); err != nil {
		return err
	}
	nonce := hex.EncodeToString(seed)
	message, _ := windows.UTF16FromString("get2:" + nonce)
	length := uint32((len(message) - 1) * 2)
	var written uint32
	ok, _, _ := wts.NewProc("WTSVirtualChannelWrite").Call(channel, uintptr(unsafe.Pointer(&message[0])), uintptr(length), uintptr(unsafe.Pointer(&written)))
	if ok == 0 || written != length {
		return reply("rdp-public-unavailable")
	}
	fmt.Fprintln(os.Stderr, "rdp-public")
	read := wts.NewProc("WTSVirtualChannelRead")
	keys, err := readPublicKeys(nonce, func(b []byte) (int, error) {
		var n uint32
		ok, _, _ := read.Call(channel, 120000, uintptr(unsafe.Pointer(&b[0])), uintptr(len(b)), uintptr(unsafe.Pointer(&n)))
		if ok == 0 || n == 0 {
			return 0, invalid
		}
		return int(n), nil
	})
	if err == errPublicReadCancelled {
		return reply("rdp-public-cancelled")
	}
	if err != nil {
		return reply("rdp-public-expired")
	}
	// The Electron reader reserves the final unterminated line for the result.
	data, err := json.Marshal(map[string]any{"result": map[string]any{"remoteKeys": keys}})
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(data)
	return err
}

func runClient() error {
	if remoteReader() {
		return receivePublicKeys()
	}
	return client()
}
