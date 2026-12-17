package main

import (
	"golang.org/x/sys/unix"
	"io"
	"os"
)

// Configure the same exclusive descriptor used for reads and writes.
func openFlow(device string, settings object) (io.ReadWriteCloser, error) {
	fd, err := unix.Open(device, unix.O_RDWR|unix.O_NOCTTY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), device)
	if err = unix.IoctlSetInt(fd, unix.TIOCEXCL, 0); err != nil {
		f.Close()
		return nil, err
	}
	t, err := unix.IoctlGetTermios(fd, unix.TIOCGETA)
	if err != nil {
		f.Close()
		return nil, err
	}
	t.Iflag = 0
	t.Oflag = 0
	t.Lflag = 0
	t.Cflag = unix.CREAD | unix.CLOCAL | []uint64{unix.CS5, unix.CS6, unix.CS7, unix.CS8}[number(settings["dataBits"])-5]
	t.Cc[unix.VMIN] = 1
	t.Cc[unix.VTIME] = 0
	if number(settings["stopBits"]) == 2 {
		t.Cflag |= unix.CSTOPB
	}
	if settings["parity"] != "none" {
		t.Cflag |= unix.PARENB
		t.Iflag |= unix.INPCK
	}
	if settings["parity"] == "odd" {
		t.Cflag |= unix.PARODD
	}
	if settings["flowControl"] == "hardware" {
		t.Cflag |= unix.CRTSCTS
	} else {
		t.Iflag |= unix.IXON | unix.IXOFF
		t.Cc[unix.VSTART] = 17
		t.Cc[unix.VSTOP] = 19
	}
	t.Ospeed = uint64(number(settings["baudRate"]))
	t.Ispeed = t.Ospeed
	if err = unix.IoctlSetTermios(fd, unix.TIOCSETA, t); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
