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

func desktopRuntimeReady(app *application.App, interactive bool) bool {
	// Wails uses the same loader for Env.Info and window creation. Its own
	// dialogs cannot run until App.Run, which needs a working WebView2.
	return checkWebView2(app.Env.Info().PlatformInfo, interactive, askWebView2Download, openWebView2Download)
}

func askWebView2Download() bool {
	const message = "TermDesk 未检测到可用的 Microsoft Edge WebView2 运行时。\r\n" +
		"请下载并安装 Evergreen 独立安装程序（x64），然后重新打开 TermDesk。\r\n\r\n" +
		"是否打开微软官方下载页？\r\n" +
		"Open Microsoft's download page for WebView2 Runtime (Evergreen x64)?"
	const idOK = 1
	answer, err := windows.MessageBox(0, windows.StringToUTF16Ptr(message),
		windows.StringToUTF16Ptr("TermDesk - Microsoft Edge WebView2"),
		windows.MB_ICONWARNING|windows.MB_OKCANCEL|windows.MB_DEFBUTTON2|windows.MB_SETFOREGROUND)
	return err == nil && answer == idOK
}

func openWebView2Download() {
	const url = "https://developer.microsoft.com/microsoft-edge/webview2/#download"
	if err := windows.ShellExecute(0, windows.StringToUTF16Ptr("open"), windows.StringToUTF16Ptr(url), nil, nil, windows.SW_SHOWNORMAL); err != nil {
		windows.MessageBox(0, windows.StringToUTF16Ptr("无法打开默认浏览器。请手动访问微软官方下载页：\r\n"+url),
			windows.StringToUTF16Ptr("TermDesk - Microsoft Edge WebView2"), windows.MB_ICONERROR|windows.MB_OK)
	}
}
