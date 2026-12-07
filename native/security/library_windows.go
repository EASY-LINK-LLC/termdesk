package main

import (
	"path/filepath"
	"syscall"
)

func openLibrary(dir string) (uintptr, error) {
	// Resolve the bundled provider by absolute path before loading SQLCipher.
	if _, err := syscall.LoadLibrary(filepath.Join(dir, "libcrypto-4-x64.dll")); err != nil {
		return 0, err
	}
	h, err := syscall.LoadLibrary(filepath.Join(dir, "libsqlcipher-0.dll"))
	return uintptr(h), err
}
