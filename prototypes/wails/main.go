package main

import (
	"embed"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed assets/dist assets/rules.js assets/rule-errors.json assets/rdp.json assets/security-resources.json
var assets embed.FS

// Same personal directory as Electron on macOS and Windows.
func workspaceProfile() (string, error) {
	config, err := os.UserConfigDir()
	if err != nil || !filepath.IsAbs(config) {
		return "", fmt.Errorf("cannot locate workspace directory")
	}
	return filepath.Join(config, "TermDesk"), nil
}

func main() {
	mode := ""
	if desktopChecks && len(os.Args) == 2 && (os.Args[1] == "--smoke" || os.Args[1] == "--check-desktop") {
		mode = os.Args[1]
	}
	if desktopChecks && mode != "" {
		temp, err := os.MkdirTemp("", "termdesk-wails-lab-")
		if err != nil {
			panic("cannot create test directory")
		}
		code := run(mode, temp)
		os.RemoveAll(temp)
		os.Exit(code)
	}
	profile, err := workspaceProfile()
	if err != nil {
		panic(err)
	}
	os.Exit(run("", profile))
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
	if desktopChecks && mode == "--smoke" {
		d.lab = newBridge()
		d.lab.smoke = true
	}
	d.check = desktopChecks && mode == "--check-desktop"
	cache := profile
	if runtime.GOOS == "windows" && mode == "" {
		local, err := os.UserCacheDir()
		if err != nil || !filepath.IsAbs(local) {
			return 1
		}
		cache = filepath.Join(local, "TermDesk")
	}
	d.setupApp(ui, filepath.Join(cache, "WebView2"))
	if !desktopRuntimeReady(d.app, mode == "") {
		fmt.Fprintln(os.Stderr, "TermDesk: WebView2 Runtime unavailable")
		return 1
	}
	w := d.open(1, "TermDesk")
	done := make(chan bool, 1)
	if desktopChecks && mode != "" {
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
		timer := time.AfterFunc(80*time.Second, func() { fmt.Println("FAIL timeout"); d.finish(false) })
		defer timer.Stop()
	}
	if err = d.app.Run(); err != nil {
		fmt.Println("Wails startup failed")
		return 1
	}
	if desktopChecks && mode != "" {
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
