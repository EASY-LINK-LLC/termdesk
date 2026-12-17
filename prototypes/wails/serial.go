package main

import (
	"errors"
	"io"
	"regexp"
	"slices"

	serialio "go.bug.st/serial"
)

type serialPort struct {
	w    int
	port io.ReadWriteCloser
}

var serialPath = regexp.MustCompile("^(COM[1-9][0-9]*|/dev/(cu[.]|tty)[^/[:space:]]+)$")

func (s *service) serial(w int, ch string, p params) (any, error) {
	id := param(p, 0)
	if ch == "serial:list" || ch == "serial:open" {
		paths, err := serialio.GetPortsList()
		if err != nil {
			return nil, errors.New("读取串口列表失败")
		}
		if ch == "serial:list" {
			return append([]string{}, paths...), nil
		}
		device := param(p, 1)
		if !slices.Contains(paths, device) || !serialPath.MatchString(device) || s.serials[id] != nil {
			return nil, invalid
		}
		v := arg[object](p, 2)
		if _, err := rule("serial", v); err != nil {
			return nil, invalid
		}
		mode := &serialio.Mode{BaudRate: number(v["baudRate"]), DataBits: number(v["dataBits"])}
		if mode.BaudRate < 1 || mode.BaudRate > 4000000 || mode.DataBits < 5 || mode.DataBits > 8 {
			return nil, invalid
		}
		if number(v["stopBits"]) == 2 {
			mode.StopBits = serialio.TwoStopBits
		}
		switch v["parity"] {
		case "even":
			mode.Parity = serialio.EvenParity
		case "odd":
			mode.Parity = serialio.OddParity
		}
		var port io.ReadWriteCloser
		if v["flowControl"] == "none" {
			port, err = serialio.Open(device, mode)
		} else {
			port, err = openFlow(device, v)
		}
		if err != nil {
			return nil, errors.New("无法打开串口")
		}
		item := &serialPort{w, port}
		s.serials[id] = item
		go func() {
			buf := make([]byte, 32768)
			for {
				n, err := port.Read(buf)
				if n > 0 {
					s.emit(w, "serial:event", object{"id": id, "type": "data", "data": buf[:n]})
				}
				if err != nil {
					break
				}
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.serials[id] == item {
				delete(s.serials, id)
				port.Close()
				s.emit(w, "serial:event", object{"id": id, "type": "closed", "message": "串口已断开"})
			}
		}()
		return nil, nil
	}
	item := s.serials[id]
	if item == nil || item.w != w {
		return nil, invalid
	}
	if ch == "serial:close" {
		delete(s.serials, id)
		return nil, item.port.Close()
	}
	if ch == "serial:write" {
		data := param(p, 1)
		if len(data) > 65536 {
			return nil, invalid
		}
		s.mu.Unlock()
		n, err := item.port.Write([]byte(data))
		if err == nil && n != len(data) {
			err = io.ErrShortWrite
		}
		s.mu.Lock()
		return nil, err
	}
	return nil, invalid
}
