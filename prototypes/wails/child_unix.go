//go:build !windows

package main

import "os/exec"

func hideService(*exec.Cmd) {}

func clientSize(_ uintptr, _ float32, width, height int) (int, int) { return width, height }
