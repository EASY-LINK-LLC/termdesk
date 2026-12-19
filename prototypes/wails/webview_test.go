package main

import "testing"

func TestCheckWebView2(t *testing.T) {
	for _, tc := range []struct {
		name                        string
		version                     any
		interactive, consent, ready bool
		asks, opens                 int
	}{
		{"installed", "151.0.4129.78", true, true, true, 0, 0},
		{"supported channel", "151.0.4129.78 beta", true, false, true, 0, 0},
		{"missing and cancelled", "", true, false, false, 1, 0},
		{"missing and accepted", "", true, true, false, 1, 1},
		{"invalid registration", "0.0.0.0", true, true, false, 1, 1},
		{"missing metadata", nil, true, false, false, 1, 0},
		{"unattended check", "", false, true, false, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			asks, opens := 0, 0
			ready := checkWebView2(map[string]any{"WebView2": tc.version}, tc.interactive,
				func() bool { asks++; return tc.consent }, func() { opens++ })
			if ready != tc.ready || asks != tc.asks || opens != tc.opens {
				t.Fatalf("ready=%v prompts=%d downloads opened=%d", ready, asks, opens)
			}
		})
	}
}
