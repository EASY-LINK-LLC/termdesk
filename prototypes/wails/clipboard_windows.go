package main

// Windows ActiveX owns clipboard redirection.
func systemClipboard(packet) (any, error) { return nil, clipboardError }
