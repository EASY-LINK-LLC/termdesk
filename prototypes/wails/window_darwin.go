package main

/*
void tdWindowFrame(void *,int);
*/
import "C"

import "github.com/wailsapp/wails/v3/pkg/application"

// WebKit ships with macOS.
func desktopRuntimeReady(*application.App, bool) bool { return true }

func applyWindowFrame(w *application.WebviewWindow, compact bool) {
	application.InvokeSync(func() {
		var test C.int
		if compact {
			test = 1
		}
		C.tdWindowFrame(w.NativeWindow(), test)
	})
}
