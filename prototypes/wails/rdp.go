package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// Read only the fixed synthetic frame from the bundled helper. The WebView
// cannot select a binary, provide command line arguments or dial a host.
func syntheticFrame() (any, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(filepath.Dir(exe), "../Resources/rdp/termdesk-freerdp"), "--self-test")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	defer func() { stdin.Close(); cmd.Wait() }()
	for range 8 {
		var n uint32
		if binary.Read(out, binary.BigEndian, &n) != nil || n < 2 || n > 65536 {
			break
		}
		buf := make([]byte, n)
		if _, err = io.ReadFull(out, buf); err != nil {
			break
		}
		var h struct {
			Type  string
			Bytes int
		}
		if json.Unmarshal(buf, &h) != nil {
			break
		}
		if h.Type == "frame" && h.Bytes == 8*6*4 {
			rgba := make([]byte, h.Bytes)
			if _, err = io.ReadFull(out, rgba); err != nil {
				break
			}
			return map[string]any{"header": json.RawMessage(buf), "pixels": rgba}, nil
		}
		if h.Bytes != 0 {
			break
		}
	}
	return nil, errors.New("FreeRDP 自检帧无效")
}
