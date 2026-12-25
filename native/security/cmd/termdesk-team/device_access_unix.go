//go:build !windows

package main

import (
	"os"
	"syscall"
)

func localDevicePath(string) bool { return true }
func privateDeviceFile(_ *os.File, stat os.FileInfo) bool {
	st, ok := stat.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid() && stat.Mode().Perm()&0077 == 0
}
