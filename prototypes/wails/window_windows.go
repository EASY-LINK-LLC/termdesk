package main

import "github.com/wailsapp/wails/v3/pkg/application"

// WebView2 is frameless. Wails has already applied the outer minimum.
func applyWindowFrame(w *application.WebviewWindow, compact bool) {}
