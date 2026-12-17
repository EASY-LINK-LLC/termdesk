package main

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/sys/windows"
)

// Match the AppUserModelID set on the original installer shortcuts.
func init() {
	setID := windows.NewLazySystemDLL("shell32.dll").NewProc("SetCurrentProcessExplicitAppUserModelID")
	setID.Call(uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(desktopAppID))))
}

// WebView2 is frameless. Wails has already applied the outer minimum.
func applyWindowFrame(w *application.WebviewWindow, compact bool) {}
