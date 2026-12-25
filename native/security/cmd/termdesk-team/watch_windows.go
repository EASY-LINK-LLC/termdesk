package main

import (
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

type readerState struct {
	name                 *uint16
	user                 uintptr
	current, event, size uint32
	atr                  [36]byte
}

func observe(reader string) (func(uint32) bool, func(), error) {
	root := os.Getenv("SystemRoot")
	name, err := syscall.UTF16PtrFromString(reader)
	if !filepath.IsAbs(root) || err != nil {
		return nil, nil, invalid
	}
	pcsc := syscall.NewLazyDLL(filepath.Join(root, "System32", "WinSCard.dll"))
	establish := pcsc.NewProc("SCardEstablishContext")
	release := pcsc.NewProc("SCardReleaseContext")
	status := pcsc.NewProc("SCardGetStatusChangeW")
	if establish.Find() != nil || release.Find() != nil || status.Find() != nil {
		return nil, nil, invalid
	}
	var ctx uintptr
	if rc, _, _ := establish.Call(2, 0, 0, uintptr(unsafe.Pointer(&ctx))); rc != 0 {
		return nil, nil, invalid
	}
	close := func() { release.Call(ctx) }
	var flags uint32
	state := func(wait uint32) bool {
		item := readerState{name: name, current: flags}
		rc, _, _ := status.Call(ctx, uintptr(wait), uintptr(unsafe.Pointer(&item)), 1)
		runtime.KeepAlive(name)
		if uint32(rc) == 0x8010000a && flags != 0 {
			return true
		}
		if rc != 0 || !unchanged(flags, item.event) {
			return false
		}
		flags = item.event &^ 2
		return true
	}
	if !state(0) {
		close()
		return nil, nil, invalid
	}
	return state, close, nil
}
