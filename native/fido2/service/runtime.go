package main

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
)

// Set by pack-windows-fido.cjs. An unbound development build cannot register
// a service. No editable manifest or client-provided path is trusted.
var runtimeDigest string

func validRuntime(base string) bool {
	if len(runtimeDigest) != 64 {
		return false
	}
	var files []string
	err := filepath.WalkDir(base, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return invalid
		}
		name, err := filepath.Rel(base, path)
		if err != nil {
			return err
		}
		switch name {
		case "termdesk-yubikey.exe", "Go-LICENSE", "x-sys-LICENSE":
			return nil
		}
		files = append(files, filepath.ToSlash(name))
		return nil
	})
	if err != nil {
		return false
	}
	sort.Strings(files)
	digest := sha256.New()
	for _, name := range files {
		data, err := os.ReadFile(filepath.Join(base, name))
		if err != nil {
			return false
		}
		hash := sha256.Sum256(data)
		digest.Write([]byte(name + "\x00"))
		digest.Write(hash[:])
	}
	return hex.EncodeToString(digest.Sum(nil)) == runtimeDigest
}
