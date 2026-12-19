package main

import "strings"

// Opening the download page never means the runtime is already installed.
func checkWebView2(info map[string]any, interactive bool, ask func() bool, openDownload func()) bool {
	version, _ := info["WebView2"].(string)
	if v := strings.TrimSpace(version); v != "" && v != "0.0.0.0" {
		return true
	}
	if interactive && ask() {
		openDownload()
	}
	return false
}
