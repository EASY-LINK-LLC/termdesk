package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"io"
	"slices"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf16"
)

func frame(s string) []byte {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.LittleEndian, utf16.Encode([]rune(s+"\n")))
	return b.Bytes()
}
func TestLoginResponse(t *testing.T) {
	sig := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5}, 69))
	touch := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 69))
	frameData, err := decodeLoginResponse("nonce", frame("nonce:touch:"+touch))
	if err != nil || !bytes.Contains(frameData, []byte(`"touchSignature"`)) {
		t.Fatal("touch response must be distinct from verified signatures")
	}
	for _, v := range []struct {
		wire  string
		valid bool
	}{
		{"nonce:" + sig, true}, {"nonce:card:QQ==", false}, {"old:" + sig, false}, {"nonce:cancel", false},
		{"nonce:match:0", true}, {"nonce:match:1", true}, {"nonce:match:127", true},
		{"nonce:match:128", false}, {"nonce:match:-1", false}, {"nonce:match:01", false},
		{"nonce:touch:" + sig, false}, {"nonce:touch:QQ==", false},
		{"nonce:touch:" + base64.StdEncoding.EncodeToString(make([]byte, 69)), false},
		{"other:match:1", false}, {"nonce:match:", false}, {"nonce:match:1:2", false},
		{"nonce:card:", false}, {"nonce:" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 69)), false},
		{"nonce:" + sig + "\nnonce:" + sig, false},
	} {
		_, err := decodeLoginResponse("nonce", frame(v.wire))
		if (err == nil) != v.valid {
			t.Fatal("unexpected response classification")
		}
	}
}

func TestLoginWaitForApproval(t *testing.T) {
	for _, multi := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 94*time.Second)
			defer cancel()
			var writes []string
			write := func(s string) bool { writes = append(writes, s); return true }
			sig := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5}, 69))
			reply := frame("nonce:" + sig)
			chunks := [][]byte{reply[:13], reply[13:]}
			ready := make(chan struct{})
			var progress bytes.Buffer
			if multi {
				chunks = append([][]byte{frame("nonce:match:1")}, chunks...)
				go func() {
					time.Sleep(61 * time.Second)
					close(ready)
				}()
			}
			read := func(b []byte) (int, error) {
				if len(chunks) == 0 {
					t.Fatal("unexpected read")
				}
				// Leave the approval dialog untouched for one virtual minute.
				if len(writes) == 1 && len(progress.Bytes()) == 0 && (multi || len(chunks) == 2) {
					time.Sleep(60 * time.Second)
				}
				if multi && len(chunks) == 2 {
					if !slices.Equal(writes, []string{"request", "ready"}) || progress.String() != `{"matchedIndex":1}`+"\n" {
						t.Fatal("missing SSH acknowledgement")
					}
					time.Sleep(20 * time.Second)
				}
				n := copy(b, chunks[0])
				chunks = chunks[1:]
				return n, nil
			}
			result, code := exchangeLogin(ctx, "nonce", "request", ready, read, write, &progress)
			if code != "" || !bytes.Contains(result, []byte(sig)) || len(chunks) != 0 {
				t.Fatalf("approval failed: %s", code)
			}
		})
	}
}

func TestLoginWithdraw(t *testing.T) {
	for _, tt := range []struct {
		wire, code string
		withdraw   bool
	}{
		{"nonce:cancel", "rdp-login-cancelled", false},
		{"nonce:timeout", "rdp-login-timeout", false},
		{"other:cancel", "rdp-login-invalid", true},
		{"nonce:bad", "rdp-login-invalid", true},
		{"read-error", "rdp-login-read", true},
		{"eof", "rdp-login-ended", true},
		{"deadline", "rdp-login-timeout", true},
		{"nonce:match:0", "rdp-login-timeout", true},
	} {
		t.Run(tt.wire, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(t.Context(), 94*time.Second)
				defer cancel()
				var writes []string
				write := func(value string) bool { writes = append(writes, value); return true }
				read := func(b []byte) (int, error) {
					switch tt.wire {
					case "read-error":
						return 0, io.ErrUnexpectedEOF
					case "eof":
						cancel()
					case "deadline":
						<-ctx.Done()
					default:
						return copy(b, frame(tt.wire)), nil
					}
					return copy(b, frame("nonce:card:QQ==")), nil
				}
				result, code := exchangeLogin(ctx, "nonce", "request", make(chan struct{}), read, write, io.Discard)
				want := []string{"request"}
				if tt.withdraw {
					want = append(want, "cancel")
				}
				if result != nil || code != tt.code || !slices.Equal(writes, want) {
					t.Fatalf("unexpected outcome %s %v", code, writes)
				}
			})
		})
	}
}
