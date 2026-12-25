package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"

	"github.com/go-piv/piv-go/v2/piv"
	"termdesk.local/security/securitykey"
)

// A dialog may remain idle while the user reads the signed targets. An
// unplug must invalidate it immediately, without waiting for another APDU
// or accepting a new card reinserted before the next PIN request.
func guardReader(name string) (func() bool, error) {
	state, release, err := observe(name)
	if err != nil {
		return nil, invalid
	}
	return monitorReader(state, release, func() { os.Exit(1) }), nil
}

// Only the observer goroutine may access this PC/SC context. Stop waits for
// an independent final status check before a signature can leave the process.
func monitorReader(state func(uint32) bool, release, lost func()) func() bool {
	stop := make(chan struct{})
	done := make(chan struct{})
	present := false
	go func() {
		defer close(done)
		defer release()
		for {
			select {
			case <-stop:
				present = state(0)
				return
			default:
				if !state(250) {
					lost()
					return
				}
			}
		}
	}()
	return func() bool {
		select {
		case <-stop:
		default:
			close(stop)
		}
		<-done
		return present
	}
}

// Only a mode signed by this workstation's operator starts a watcher.
// Observe contact status without holding the card, so further 9C signatures
// can use an exclusive PC/SC connection. Every exit is treated as key loss.
func watch() error {
	in := bufio.NewReaderSize(os.Stdin, 128)
	line, prefix, err := in.ReadLine()
	if err != nil || prefix || !digestPattern.Match(line) {
		return invalid
	}
	expected := string(line)
	go func() {
		_, _ = io.Copy(io.Discard, in)
		os.Exit(1)
	}()
	names, err := piv.Cards()
	if err != nil || len(names) != 1 {
		return invalid
	}
	state, release, err := observe(names[0])
	if err != nil {
		return err
	}
	defer release()
	card, err := piv.Open(names[0])
	if err != nil {
		return invalid
	}
	_, _, slot, err := securitykey.AttestedTeamKey(card)
	if card.Close() != nil || err != nil {
		return invalid
	}
	sum := sha256.Sum256(slot.RawSubjectPublicKeyInfo)
	if hex.EncodeToString(sum[:]) != expected || !state(0) {
		return invalid
	}
	if _, err := fmt.Fprintln(os.Stdout, "ready"); err != nil {
		return err
	}
	for state(15000) {
	}
	return invalid
}

// The upper word may contain the reader event counter. An elapsed insertion
// event is treated as a removal even if a card is already present again.
func unchanged(previous, next uint32) bool {
	const present = 0x20
	const unsafe = 0x01 | 0x04 | 0x08 | 0x10 | 0x200 | 0x400
	return next&present != 0 && next&unsafe == 0 && (previous == 0 || previous>>16 == next>>16)
}
