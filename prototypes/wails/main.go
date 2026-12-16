package main

import (
	"embed"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed assets/*
var assets embed.FS

func main() {
	smoke := len(os.Args) == 2 && os.Args[1] == "--smoke"
	profile, err := os.MkdirTemp("", "termdesk-wails-lab-")
	if err != nil {
		panic("cannot create isolated WebView profile")
	}
	code := run(smoke, profile)
	os.RemoveAll(profile)
	os.Exit(code)
}

func run(smoke bool, profile string) int {
	ui, err := fs.Sub(assets, "assets/dist")
	if err != nil {
		return 1
	}
	if _, err := fs.Stat(ui, "index.html"); err != nil {
		fmt.Println("Build the UI with node prototypes/wails/build.mjs")
		return 1
	}
	b := newBridge()
	b.smoke = smoke
	app := application.New(application.Options{
		Name: "TermDesk Lab", Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Services:   []application.Service{application.NewService(b)},
		Assets:     application.AssetOptions{Handler: application.BundledAssetFileServer(ui), DisableLogging: true},
		Windows:    application.WindowsOptions{WebviewUserDataPath: filepath.Join(profile, "webview")},
		Mac:        application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: true},
		OnShutdown: func() { b.stop(); os.RemoveAll(profile) },
	})
	win := app.Window.NewWithOptions(application.WebviewWindowOptions{
		URL: "/", Title: "TermDesk Lab", Width: 1440, Height: 920, MinWidth: 900, MinHeight: 640,
		BackgroundColour: application.NewRGB(19, 20, 29),
		Mac:              application.MacWindow{TitleBar: application.MacTitleBarHiddenInset, InvisibleTitleBarHeight: 48},
	})
	b.emit = func(name string, data any) { win.EmitEvent(name, data) }
	b.native = func() bool { return application.InvokeSyncWithResult(func() bool { return win.NativeWindow() != nil }) }
	done := make(chan bool, 1)
	if smoke {
		var once sync.Once
		b.finish = func(pass bool) { once.Do(func() { done <- pass; go app.Quit() }) }
		timer := time.AfterFunc(40*time.Second, func() { fmt.Println("FAIL timeout"); b.finish(false) })
		defer timer.Stop()
	}
	if err := app.Run(); err != nil {
		fmt.Println("Wails startup failed")
		return 1
	}
	if smoke {
		select {
		case pass := <-done:
			if pass {
				return 0
			}
		default:
		}
		return 1
	}
	return 0
}
