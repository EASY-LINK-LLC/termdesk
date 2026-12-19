//go:build !termdesk_wails

package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Only the unprivileged client in the current interactive session opens TDSIGN.
// No service pipe, PIN or privileged worker is involved.
func remoteLogin() error {
	fail := func(code string) error { _, err := fmt.Fprintf(os.Stdout, `{"error":%q}`, code); return err }
	if !remoteReader() {
		return fail("rdp-login-unavailable")
	}
	scan := lines(os.Stdin)
	var input struct {
		Payload string `json:"payload"`
	}
	if !scan.Scan() || json.Unmarshal(scan.Bytes(), &input) != nil || len(input.Payload) == 0 || len(input.Payload) > 16384 {
		return fail("rdp-login-unavailable")
	}
	if _, err := base64.StdEncoding.Strict().DecodeString(input.Payload); err != nil {
		return fail("rdp-login-unavailable")
	}
	wts := windows.NewLazySystemDLL("wtsapi32.dll")
	name, _ := windows.BytePtrFromString("TDSIGN")
	channel, _, _ := wts.NewProc("WTSVirtualChannelOpenEx").Call(0xffffffff, uintptr(unsafe.Pointer(name)), 0)
	if channel == 0 {
		return fail("rdp-login-open")
	}
	defer wts.NewProc("WTSVirtualChannelClose").Call(channel)
	seed := make([]byte, 16)
	if _, err := rand.Read(seed); err != nil {
		return fail("rdp-login-unavailable")
	}
	nonce := hex.EncodeToString(seed)
	// Keep one read outstanding for the entire approval, including PIN and
	// touch. Short WTSVirtualChannelRead timeouts are not login failures.
	const wtsVirtualFileHandle = 1
	var ptr *windows.Handle
	var size uint32
	ok, _, _ := wts.NewProc("WTSVirtualChannelQuery").Call(channel, wtsVirtualFileHandle,
		uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || ptr == nil {
		return fail("rdp-login-open")
	}
	// WTSVirtualChannelClose owns the handle, only free the query buffer.
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(ptr)))
	if size != uint32(unsafe.Sizeof(*ptr)) || *ptr == 0 || *ptr == windows.InvalidHandle {
		return fail("rdp-login-open")
	}
	file := *ptr
	ctx, cancel := context.WithTimeout(context.Background(), 94*time.Second)
	defer cancel()
	ready := make(chan struct{})
	go func() {
		// EOF means the SSH client no longer needs a signature.
		defer cancel()
		if scan.Scan() && string(scan.Bytes()) == `{"ready":true}` {
			close(ready)
			scan.Scan()
		}
	}()
	write := func(value string) bool {
		writeCtx := ctx
		if value == "cancel" {
			// A withdrawal must still be sent after the parent has closed stdin.
			var stop context.CancelFunc
			writeCtx, stop = context.WithTimeout(context.Background(), 750*time.Millisecond)
			defer stop()
		}
		message, err := windows.UTF16FromString(nonce + ":" + value)
		if err != nil {
			return false
		}
		b := unsafe.Slice((*byte)(unsafe.Pointer(&message[0])), (len(message)-1)*2)
		n, err := loginChannelIO(writeCtx, file, b, windows.WriteFile)
		return err == nil && n == len(b)
	}
	read := func(b []byte) (int, error) { return loginChannelIO(ctx, file, b, windows.ReadFile) }
	result, code := exchangeLogin(ctx, nonce, input.Payload, ready, read, write, os.Stdout)
	if code != "" {
		return fail(code)
	}
	_, err := os.Stdout.Write(result)
	return err
}

// Cancel the exact pending operation on EOF/deadline and drain its completion
// before the event, buffer or channel can be released.
func loginChannelIO(ctx context.Context, file windows.Handle, b []byte,
	start func(windows.Handle, []byte, *uint32, *windows.Overlapped) error) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	ov := &windows.Overlapped{HEvent: event}
	var n uint32
	err = start(file, b, &n, ov)
	if err == windows.ERROR_IO_PENDING {
		done := make(chan struct{})
		stop := context.AfterFunc(ctx, func() {
			windows.CancelIoEx(file, ov)
			close(done)
		})
		err = windows.GetOverlappedResult(file, ov, &n, true)
		if !stop() {
			<-done
		}
	}
	runtime.KeepAlive(b)
	return int(n), err
}
