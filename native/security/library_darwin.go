package main

import "github.com/ebitengine/purego"

func openLibrary(dir string) (uintptr, error) {
	return purego.Dlopen(dir+"/libsqlcipher.0.dylib", purego.RTLD_NOW|purego.RTLD_LOCAL)
}
