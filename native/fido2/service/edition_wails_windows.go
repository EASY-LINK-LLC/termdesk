//go:build termdesk_wails

package main

// Separate protected installation and pipe. Never reuse an Electron client
// identity or allow the Node compatibility worker to be the authenticated parent.
const (
	installDirectory = "TermDesk Wails"
	desktopFile      = "TermDeskWails.exe"
	serviceName      = "TermDeskWailsYubiKey"
	serviceDisplay   = "TermDesk Wails YubiKey"
	servicePipe      = `\\.\pipe\TermDesk.Wails.YubiKey.v1`
)

func remoteLogin() error { return invalid }

func runClient() error { return client() }

func fidoMode() error { return invalid }
