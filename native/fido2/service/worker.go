package main

import (
	"context"
	"io"
	"os/exec"
	"time"
)

// The request context owns one child and one pipe. Client death, cancellation,
// logoff and service shutdown must interrupt a pending touch or PIN read.
func serve(ctx context.Context, pipe io.ReadWriteCloser, worker func(context.Context) *exec.Cmd) {
	ctx, cancel := context.WithTimeout(ctx, 185*time.Second)
	defer cancel()
	unblock := context.AfterFunc(ctx, func() { pipe.Close() })
	defer unblock()
	defer pipe.Close()

	sc := lines(pipe)
	var state requestState
	if !sc.Scan() {
		return
	}
	first, err := state.accept(sc.Bytes())
	clear(sc.Bytes())
	if err != nil {
		return
	}
	defer clear(first)
	cmd := worker(ctx)
	input, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	defer input.Close()
	output, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	defer output.Close()
	stages, err := cmd.StderrPipe()
	if err != nil {
		return
	}
	defer stages.Close()
	if cmd.Start() != nil {
		return
	}

	replies := replies{out: pipe}
	disconnected := make(chan struct{})
	go func() {
		defer close(disconnected)
		defer cancel()
		defer input.Close()
		_, err := input.Write(first)
		clear(first)
		if err != nil {
			return
		}
		// Continue reading even after the final request to detect a closed
		// client. No second operation can be added to this connection.
		for sc.Scan() {
			buf, err := state.accept(sc.Bytes())
			clear(sc.Bytes())
			if err != nil {
				return
			}
			_, err = input.Write(buf)
			clear(buf)
			if err != nil {
				return
			}
		}
	}()
	drained := make(chan struct{})
	go func() { defer close(drained); replies.progress(stages) }()
	final := replies.results(output)
	if final == nil {
		cancel()
	}
	<-drained
	err = cmd.Wait()
	if err == nil && ctx.Err() == nil && final != nil && replies.send('=', final) == nil {
		// Keep the server end alive until the relay has read its final reply.
		select {
		case <-disconnected:
		case <-time.After(time.Second):
		}
	}
	clear(final)
	cancel()
	pipe.Close()
	<-disconnected
}
