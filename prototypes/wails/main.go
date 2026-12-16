package main

import (
	"embed"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed assets/*
var assets embed.FS

func main() {
	mode := ""
	if len(os.Args) == 2 && (os.Args[1] == "--smoke" || os.Args[1] == "--check-desktop") {
		mode = os.Args[1]
	}
	config, err := os.UserConfigDir()
	if err != nil {
		panic("cannot locate workspace directory")
	}
	// Never open the Electron workspace in place. The existing database importer
	// validates backups, unlocks them and merges into this independent profile.
	profile := filepath.Join(config, "TermDesk-Wails")
	if mode != "" {
		profile, err = os.MkdirTemp("", "termdesk-wails-lab-")
		if err != nil {
			panic("cannot create test directory")
		}
	}
	code := run(mode, profile)
	if mode != "" {
		os.RemoveAll(profile)
	}
	os.Exit(code)
}
func run(mode, profile string) int {
	ui, err := fs.Sub(assets, "assets/dist")
	if err != nil {
		return 1
	}
	if _, err = fs.Stat(ui, "index.html"); err != nil {
		fmt.Println("Build the UI with node prototypes/wails/build.mjs")
		return 1
	}
	root, err := desktopRoot()
	if err != nil {
		return 1
	}
	d := &Desktop{root: root, profile: profile, windows: make(map[int]*application.WebviewWindow), stopping: make(chan struct{})}
	if mode == "--smoke" {
		d.lab = newBridge()
		d.lab.smoke = true
	}
	d.check = mode == "--check-desktop"
	d.setupApp(ui, filepath.Join(profile, "WebView2"))
	w := d.open(1, "TermDesk")
	done := make(chan bool, 1)
	if mode != "" {
		b := d.lab
		if b != nil {
			b.emit = func(name string, data any) {
				w.DispatchWailsEvent(&application.CustomEvent{Name: "td:" + name, Data: []any{data}})
			}
			b.native = func() bool { return application.InvokeSyncWithResult(func() bool { return w.NativeWindow() != nil }) }
		}
		var once sync.Once
		d.finish = func(pass bool) { once.Do(func() { done <- pass; go d.app.Quit() }) }
		if b != nil {
			b.finish = d.finish
		}
		timer := time.AfterFunc(40*time.Second, func() { fmt.Println("FAIL timeout"); d.finish(false) })
		defer timer.Stop()
	}
	if err = d.app.Run(); err != nil {
		fmt.Println("Wails startup failed")
		return 1
	}
	if mode != "" {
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
