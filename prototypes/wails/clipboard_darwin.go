package main

/*
#include <stdlib.h>
char *tdClipboard(const char*,const char*);
*/
import "C"

import (
	"encoding/json"
	"unsafe"
)

func systemClipboard(p packet) (any, error) {
	action, payload := C.CString(p.Native), C.CString(string(p.Options))
	defer C.free(unsafe.Pointer(action))
	defer C.free(unsafe.Pointer(payload))
	data := C.tdClipboard(action, payload)
	if data == nil {
		return nil, clipboardError
	}
	defer C.free(unsafe.Pointer(data))
	var out object
	if json.Unmarshal([]byte(C.GoString(data)), &out) != nil {
		return nil, clipboardError
	}
	return out, nil
}
