package main

import "encoding/json"

func (d *Desktop) fileDrag(w int, ch, payload string) result {
	var p params
	if ch != "rdp:file-drag" || json.Unmarshal([]byte(payload), &p) != nil {
		return result{Error: "此系统不支持 Finder 文件拖出"}
	}
	s := d.worker
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.desktops[param(p, 0)]
	if r == nil || r.w != w || !r.canClipboard() || r.send(object{"type": "clipboard-drag", "request": uniqueID()}) != nil {
		return result{Error: fileError.Error()}
	}
	return result{}
}
