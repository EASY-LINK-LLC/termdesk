package main

import (
	"golang.org/x/sys/windows"
	"math"
	"os/exec"
	"syscall"
	"unsafe"
)

func hideService(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }

var getClientRect = windows.NewLazySystemDLL("user32.dll").NewProc("GetClientRect")

func clientSize(hwnd uintptr, scale float32, width, height int) (int, int) {
	var r struct{ left, top, right, bottom int32 }
	ok, _, _ := getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if ok == 0 || scale <= 0 || r.right <= 0 || r.bottom <= 0 {
		return width, height
	}
	return int(math.Round(float64(r.right) / float64(scale))), int(math.Round(float64(r.bottom) / float64(scale)))
}
