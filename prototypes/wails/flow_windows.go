package main

import (
	"golang.org/x/sys/windows"
	"io"
	"sync"
	"unsafe"
)

// Overlapped I/O permits pending hardware-flow writes and reads to be
// cancelled together without holding the workspace lock.
type flowPort struct {
	mu      sync.Mutex
	handle  windows.Handle
	pending sync.WaitGroup
}

func openFlow(device string, settings object) (io.ReadWriteCloser, error) {
	name, err := windows.UTF16PtrFromString("\\\\.\\" + device)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, err
	}
	var cfg windows.DCB
	cfg.DCBlength = uint32(unsafe.Sizeof(cfg))
	if err = windows.GetCommState(h, &cfg); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	cfg.BaudRate = uint32(number(settings["baudRate"]))
	cfg.ByteSize = byte(number(settings["dataBits"]))
	cfg.StopBits = byte(2 * (number(settings["stopBits"]) - 1))
	cfg.Parity = map[string]byte{"none": 0, "odd": 1, "even": 2}[str(settings["parity"])]
	const (
		binary       = 1
		parity       = 2
		ctsFlow      = 4
		dtrEnable    = 16
		outX         = 256
		inX          = 512
		rtsEnable    = 4096
		rtsHandshake = 8192
	)
	cfg.Flags = binary | dtrEnable
	if cfg.Parity != 0 {
		cfg.Flags |= parity
	}
	if settings["flowControl"] == "hardware" {
		cfg.Flags |= ctsFlow | rtsHandshake
	} else {
		cfg.Flags |= outX | inX | rtsEnable
		cfg.XonChar = 17
		cfg.XoffChar = 19
		cfg.XonLim = 128
		cfg.XoffLim = 128
	}
	if err = windows.SetCommState(h, &cfg); err == nil {
		err = windows.SetCommTimeouts(h, &windows.CommTimeouts{ReadIntervalTimeout: 5, ReadTotalTimeoutConstant: 500, WriteTotalTimeoutConstant: 30000})
	}
	if err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	return &flowPort{handle: h}, nil
}
func (p *flowPort) Close() error {
	p.mu.Lock()
	h := p.handle
	if h == windows.InvalidHandle {
		p.mu.Unlock()
		return nil
	}
	p.handle = windows.InvalidHandle
	windows.CancelIoEx(h, nil)
	p.mu.Unlock()
	p.pending.Wait()
	return windows.CloseHandle(h)
}
func (p *flowPort) Read(b []byte) (int, error)  { return p.perform(b, windows.ReadFile) }
func (p *flowPort) Write(b []byte) (int, error) { return p.perform(b, windows.WriteFile) }
func (p *flowPort) perform(b []byte, op func(windows.Handle, []byte, *uint32, *windows.Overlapped) error) (int, error) {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	ov := windows.Overlapped{HEvent: event}
	var n uint32
	p.mu.Lock()
	h := p.handle
	if h == windows.InvalidHandle {
		p.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	p.pending.Add(1)
	defer p.pending.Done()
	err = op(h, b, &n, &ov)
	p.mu.Unlock()
	if err == nil || err == windows.ERROR_IO_PENDING {
		err = windows.GetOverlappedResult(h, &ov, &n, true)
	}
	return int(n), err
}
