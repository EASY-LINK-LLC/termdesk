package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// IDs originate at the desktop process. Never let a JS caller choose a
// workspace, impersonate a different window or reply to a native dialog.
type Desktop struct {
	check         bool
	finish        func(bool)
	app           *application.App
	worker        *service
	lab           *Bridge
	mu            sync.RWMutex
	windows       map[int]*application.WebviewWindow
	root, profile string
	start         sync.Once
	stopping      chan struct{}
}

func desktopRoot() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(filepath.Dir(exe), "../Resources"), nil
	}
	return filepath.Join(filepath.Dir(exe), "resources"), nil
}
func (d *Desktop) window(id int) *application.WebviewWindow {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.windows[id]
}
func (d *Desktop) open(id int, title string) *application.WebviewWindow {
	width, height := 1440, 920
	if desktopChecks && d.check && os.Getenv("TERMDESK_CHECK_COMPACT") == "1" {
		width, height = 900, 640
	}
	minWidth, minHeight := 900, 640
	// AppKit accounts for a standard title bar until the full-size content
	// view has been installed. Apply the minimum after that on macOS.
	if runtime.GOOS == "darwin" {
		minWidth, minHeight = 0, 0
	}
	w := d.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: fmt.Sprintf("workspace-%d", id), URL: "/", Title: title,
		Frameless: runtime.GOOS == "windows", Width: width, Height: height, MinWidth: minWidth, MinHeight: minHeight,
		BackgroundColour: application.NewRGB(19, 20, 29),
		Mac:              application.MacWindow{TitleBar: application.MacTitleBarHiddenInset},
	})
	d.mu.Lock()
	d.windows[id] = w
	d.mu.Unlock()
	if desktopChecks && d.lab != nil {
		return w
	}
	for e, name := range map[events.WindowEventType]string{
		events.Common.WindowFocus: "focus", events.Common.WindowLostFocus: "blur",
		events.Common.WindowDidMove: "move", events.Common.WindowDidResize: "resize",
		events.Common.WindowFullscreen: "enter-full-screen", events.Common.WindowUnFullscreen: "leave-full-screen",
		events.Common.WindowMinimise: "minimize", events.Common.WindowRestore: "restore", events.Common.WindowDPIChanged: "resize",
	} {
		w.OnWindowEvent(e, func(*application.WindowEvent) { d.geometry(id, name) })
	}
	if runtime.GOOS == "darwin" {
		for e, name := range map[events.WindowEventType]string{
			events.Mac.WindowWillResize: "begin-resize", events.Mac.WindowWillEnterFullScreen: "begin-full-screen", events.Mac.WindowWillExitFullScreen: "begin-full-screen",
		} {
			w.OnWindowEvent(e, func(*application.WindowEvent) { d.geometry(id, name) })
		}
	}
	w.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
		d.mu.Lock()
		delete(d.windows, id)
		worker := d.worker
		d.mu.Unlock()
		if worker != nil {
			worker.send(map[string]any{"lifecycle": "closed", "window": id})
		}
	})
	return w
}
func (d *Desktop) geometry(id int, event string) {
	d.mu.RLock()
	s, w := d.worker, d.windows[id]
	d.mu.RUnlock()
	if s == nil || w == nil {
		return
	}
	r := w.Bounds()
	scale := float32(1)
	if screen, err := w.GetScreen(); err == nil && screen != nil && screen.ScaleFactor > 0 {
		scale = screen.ScaleFactor
	}
	handle := "0"
	if runtime.GOOS == "windows" {
		hwnd := application.InvokeSyncWithResult(func() uintptr { return uintptr(w.NativeWindow()) })
		handle = strconv.FormatUint(uint64(hwnd), 10)
		r.Width, r.Height = clientSize(hwnd, scale, r.Width, r.Height)
	}
	geo := map[string]any{"x": r.X, "y": r.Y, "width": r.Width, "height": r.Height, "scale": scale, "focused": w.IsFocused(), "minimized": w.IsMinimised(), "fullscreen": w.IsFullscreen(), "handle": handle}
	s.send(map[string]any{"lifecycle": event, "window": id, "geometry": geo})
}
func (d *Desktop) event(p packet, frame []byte) {
	select {
	case <-d.stopping:
		return
	default:
	}
	if p.Event == "ready" {
		if p.Window != 1 {
			go d.open(p.Window, p.Title)
		}
		return
	}
	w := d.window(p.Window)
	if w == nil {
		return
	}
	if data := eventPayload(p, frame); data != nil {
		w.DispatchWailsEvent(&application.CustomEvent{Name: "td:" + p.Event, Data: data})
	}
}
func (d *Desktop) startWorker() {
	worker, err := launch(d.root, d.profile, d.event, d.native)
	if err != nil {
		return
	}
	if desktopChecks && d.check {
		worker.home = filepath.Join(d.profile, "Local")
		if os.Mkdir(worker.home, 0700) != nil {
			worker.stop()
			return
		}
	}
	d.mu.Lock()
	d.worker = worker
	d.mu.Unlock()

}
func (d *Desktop) Invoke(ctx context.Context, channel, payload string, missing []int) result {
	win, ok := ctx.Value(application.WindowKey).(application.Window)
	if !ok {
		return result{Error: "窗口无效"}
	}
	id := 0
	d.mu.RLock()
	for n, w := range d.windows {
		if w == win {
			id = n
			break
		}
	}
	d.mu.RUnlock()
	if id == 0 {
		return result{Error: "窗口已关闭"}
	}
	if channel == "window:caption" && runtime.GOOS == "windows" {
		w := d.window(id)
		if w == nil {
			return result{Error: unavailable}
		}
		switch payload {
		case `["state"]`:
			return result{Value: w.IsMaximised()}
		case `["min"]`:
			w.Minimise()
		case `["max"]`:
			w.ToggleMaximise()
		case `["close"]`:
			w.Close()
		default:
			return result{Error: "无效窗口操作"}
		}
		return result{}
	}
	if desktopChecks && d.lab != nil {
		return d.lab.dispatch(channel, payload)
	}
	d.start.Do(d.startWorker)
	if d.worker == nil || d.worker.wait(ctx) != nil {
		return result{Error: unavailable}
	}
	if channel == "desktop:ready" {
		if w := d.window(id); w != nil {
			applyWindowFrame(w, desktopChecks && d.check && os.Getenv("TERMDESK_CHECK_COMPACT") == "1")
		}
		d.geometry(id, "geometry")
		if desktopChecks && d.check && id == 1 {
			return result{Value: "desktop"}
		}
		if desktopChecks && d.check && id == 2 {
			return result{Value: "peer"}
		}
		return result{Value: false}
	}
	// In isolated checks only, the second UI can acknowledge a fixed
	// sequence of milestones. Never accept arbitrary channels or payloads.
	if desktopChecks && d.check && id == 2 && channel == "lab:peer" {
		var p []int
		if json.Unmarshal([]byte(payload), &p) != nil || len(p) != 1 || p[0] < 1 || p[0] > 3 {
			return result{Error: "invalid stage"}
		}
		d.worker.emit(1, "lab:peer", p[0])
		return result{}
	}
	if desktopChecks && d.check && id == 1 && channel == "lab:finish" {
		var p []int
		if json.Unmarshal([]byte(payload), &p) == nil && len(p) > 0 && len(p) <= 512 {
			fmt.Printf("TermDesk UI %s\n", encode(p))
			fmt.Printf("Desktop check stage=%d\n", p[0])
			d.finish(p[0] == 100)
		}
		return result{}
	}
	if channel == "files:start-native-drag" || channel == "files:cancel-native-drag" || channel == "rdp:file-drag" {
		return d.fileDrag(id, channel, payload)
	}
	for _, i := range missing {
		if i < 0 || i > 32 {
			return result{Error: "无效参数"}
		}
	}
	if channel == "rdp:connect" || channel == "window:bootstrap" {
		d.geometry(id, "geometry")
	}
	return d.worker.request(ctx, id, channel, payload, missing)
}
func (d *Desktop) native(p packet) (any, error) {
	w := d.window(p.Window)
	if w == nil {
		return nil, errors.New("window closed")
	}
	var o struct {
		Path, URL, Text, Title, Message, Detail, DefaultPath string
		Enabled                                              bool
		Buttons, Properties                                  []string
		DefaultID, CancelID                                  int
		Filters                                              []struct {
			Name       string
			Extensions []string
		}
	}
	if json.Unmarshal(p.Options, &o) != nil {
		return nil, errors.New("invalid options")
	}
	switch p.Native {
	case "openPath":
		if filepath.IsAbs(o.Path) {
			return nil, d.app.Browser.OpenFile(o.Path)
		}
	case "external":
		u, err := url.Parse(o.URL)
		if err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil {
			return nil, d.app.Browser.OpenURL(o.URL)
		}
	case "readClipboard", "writeClipboard", "clipboardRevision":
		return systemClipboard(p)
	case "fullscreen":
		if o.Enabled {
			w.Fullscreen()
		} else {
			w.UnFullscreen()
		}
		return nil, nil
	case "focus":
		if w.IsMinimised() {
			w.Restore()
		}
		w.Show()
		w.Focus()
		return nil, nil
	case "confirm":
		answered := make(chan int, 1)
		dialog := d.app.Dialog.Question().AttachToWindow(w).SetTitle(o.Title).SetMessage(o.Message + "\n\n" + o.Detail)
		for i, label := range o.Buttons {
			button := dialog.AddButton(label).OnClick(func() {
				select {
				case answered <- i:
				default:
				}
			})
			if i == o.DefaultID {
				button.SetAsDefault()
			}
			if i == o.CancelID {
				button.SetAsCancel()
			}
		}
		dialog.Show()
		select {
		case i := <-answered:
			return map[string]any{"response": i, "checkboxChecked": false}, nil
		case <-d.stopping:
		case <-time.After(5 * time.Minute):
		}
	case "open":
		folder := slices.Contains(o.Properties, "openDirectory")
		dialog := d.app.Dialog.OpenFile().AttachToWindow(w).SetTitle(o.Title).CanChooseDirectories(folder).CanChooseFiles(!folder)
		if filepath.IsAbs(o.DefaultPath) {
			dialog.SetDirectory(o.DefaultPath)
		}
		for _, filter := range o.Filters {
			for _, ext := range filter.Extensions {
				dialog.AddFilter(filter.Name, "*."+ext)
			}
		}
		path, err := dialog.PromptForSingleSelection()
		return map[string]any{"canceled": path == "", "filePaths": []string{path}}, err
	case "save":
		dialog := d.app.Dialog.SaveFile().AttachToWindow(w).SetMessage(o.Title).SetFilename(filepath.Base(o.DefaultPath))
		for _, filter := range o.Filters {
			for _, ext := range filter.Extensions {
				dialog.AddFilter(filter.Name, "*."+ext)
			}
		}
		path, err := dialog.PromptForSingleSelection()
		return map[string]any{"canceled": path == "", "filePath": path}, err
	}
	return nil, errors.New("operation unavailable")
}

func (d *Desktop) systemLock(*application.ApplicationEvent) {
	d.mu.RLock()
	s := d.worker
	d.mu.RUnlock()
	if s != nil {
		s.send(map[string]string{"lifecycle": "lock"})
	}
}
func (d *Desktop) stop() {
	close(d.stopping)
	d.mu.RLock()
	s := d.worker
	d.mu.RUnlock()
	s.stop()
	if desktopChecks && d.lab != nil {
		d.lab.stop()
	}
}

const desktopAppID = "com.laya.termdesk"

func (d *Desktop) setupApp(ui fs.FS, webview string) {
	opts := application.Options{
		Name: "TermDesk", Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Services:   []application.Service{application.NewService(d)},
		Assets:     application.AssetOptions{Handler: application.BundledAssetFileServer(ui), DisableLogging: true},
		Windows:    application.WindowsOptions{WebviewUserDataPath: webview, DisabledFeatures: []string{"RemoveRedirectionBitmap"}},
		Mac:        application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: true},
		OnShutdown: d.stop,
	}
	if !desktopChecks || (d.lab == nil && !d.check) {
		opts.SingleInstance = &application.SingleInstanceOptions{UniqueID: desktopAppID, OnSecondInstanceLaunch: func(application.SecondInstanceData) {
			if w := d.window(1); w != nil {
				w.Show()
				w.Focus()
			}
		}}
	}
	d.app = application.New(opts)
	d.app.Event.OnApplicationEvent(events.Common.ScreenLocked, d.systemLock)
	d.app.Event.OnApplicationEvent(events.Common.SystemWillSleep, d.systemLock)
}
