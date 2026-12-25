package main

/*
#cgo darwin LDFLAGS: -framework PCSC
#include <stdlib.h>
#include <PCSC/winscard.h>
static int nextCardState(SCARDCONTEXT ctx, const char *name, unsigned int wait, unsigned int *flags) {
	SCARD_READERSTATE reader = {0};
	reader.szReader = name;
	reader.dwCurrentState = *flags;
	int32_t rc = SCardGetStatusChange(ctx, wait, &reader, 1);
	if (rc == SCARD_E_TIMEOUT && *flags) return 1;
	if (rc != SCARD_S_SUCCESS) return 0;
	*flags = reader.dwEventState & ~SCARD_STATE_CHANGED;
	return 1;
}
*/
import "C"
import "unsafe"

func observe(reader string) (func(uint32) bool, func(), error) {
	var ctx C.SCARDCONTEXT
	if C.SCardEstablishContext(C.SCARD_SCOPE_SYSTEM, nil, nil, &ctx) != C.SCARD_S_SUCCESS {
		return nil, nil, invalid
	}
	name := C.CString(reader)
	close := func() { C.SCardReleaseContext(ctx); C.free(unsafe.Pointer(name)) }
	var flags C.uint
	state := func(wait uint32) bool {
		prev := flags
		return C.nextCardState(ctx, name, C.uint(wait), &flags) != 0 && unchanged(uint32(prev), uint32(flags))
	}
	if !state(0) {
		close()
		return nil, nil, invalid
	}
	return state, close, nil
}
