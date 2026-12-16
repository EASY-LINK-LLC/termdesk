//go:build !termdesk_wails

package main

const (
	installDirectory = "TermDesk"
	desktopFile      = "TermDesk.exe"
	serviceName      = "TermDeskYubiKey"
	serviceDisplay   = "TermDesk YubiKey"
	servicePipe      = `\\.\pipe\TermDesk.YubiKey.v1`
)
