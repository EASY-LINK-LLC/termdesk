package main

import (
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"time"

	serialio "go.bug.st/serial"
)

type serialPort struct {
	device string
	w      int
	port   io.ReadWriteCloser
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
			out := []string{}
			for _, path := range paths {
				if serialPath.MatchString(path) && len(path) <= 256 {
					out = append(out, path)
				}
			}
			return out, nil
		}
		device := param(p, 1)
		if len(device) >= 3 && strings.EqualFold(device[:3], "COM") {
			device = strings.ToUpper(device)
		}
		count := 0
		for _, entry := range s.serials {
			if entry.w == w {
				count++
			}
		}
		if !recordID.MatchString(id) {
			return nil, invalid
		}
		if count >= 32 || s.serials[id] != nil {
			return nil, errors.New("串口会话已存在或数量已达上限")
		}
		if !serialPath.MatchString(device) || len(device) > 256 {
			return nil, errors.New("串口设备路径无效")
		}
		if !slices.Contains(paths, device) {
			return nil, errors.New("未找到串口设备，请检查连接并确认主机配置中的设备名称")
		}
		v := arg[object](p, 2)
		if _, err := rule("serial", v); err != nil {
			return nil, ruleOr(err, invalid)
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
		item := &serialPort{device, w, port}
		if len(s.serials) == 0 && !s.monitoring {
			s.monitoring = true
			go s.monitorSerial()
		}
		s.serials[id] = item
		go func() {
			buf := make([]byte, 32768)
			for {
				n, err := port.Read(buf)
				if n > 0 {
					s.mu.Lock()
					if s.serials[id] == item {
						s.emit(w, "serial:event", object{"id": id, "type": "data", "data": buf[:n]})
					}
					s.mu.Unlock()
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
	if item == nil && ch == "serial:close" {
		return nil, nil
	}
	if item == nil || item.w != w {
		return nil, errors.New("串口未连接")
	}
	if ch == "serial:close" {
		delete(s.serials, id)
		return nil, item.port.Close()
	}
	if ch == "serial:write" {
		data, ok := arg[any](p, 1).(string)
		if !ok || len(data) > 1<<20 {
			return nil, errors.New("单次串口输入不能超过 1 MB")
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

// Failed enumeration is not evidence that a device has disappeared.
func (s *service) monitorSerial() {
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-tick.C:
		}
		s.mu.Lock()
		if len(s.serials) == 0 {
			s.monitoring = false
			s.mu.Unlock()
			return
		}
		before := make(map[string]*serialPort)
		for id, port := range s.serials {
			before[id] = port
		}
		s.mu.Unlock()
		devices, err := serialio.GetPortsList()
		if err != nil {
			continue
		}
		s.mu.Lock()
		for id, port := range before {
			if s.serials[id] != port || slices.Contains(devices, port.device) {
				continue
			}
			delete(s.serials, id)
			port.port.Close()
			s.emit(port.w, "serial:event", object{"id": id, "type": "closed", "message": "串口设备已断开，请重新插入后连接"})
		}
		s.mu.Unlock()
	}
}
