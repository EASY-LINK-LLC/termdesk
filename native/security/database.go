package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/ebitengine/purego"
)

// The portable outer layer is shared by TermDesk installations. The supplied
// snapshot already contains an independently authenticated, user-sealed payload.
const schema = "CREATE TABLE workspace (id INTEGER PRIMARY KEY CHECK(id=1), snapshot TEXT NOT NULL) STRICT"
const maxSnapshot = 128 << 20

func database(mode, path string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	lib, err := openLibrary(filepath.Dir(exe))
	if err != nil {
		return err
	}
	var open func(string, *uintptr, int, uintptr) int
	var closeDB, finalize, step func(uintptr) int
	var exec func(uintptr, string, uintptr, uintptr, uintptr) int
	var prepare func(uintptr, string, int, *uintptr, uintptr) int
	var column func(uintptr, int) string
	var bind func(uintptr, int, string, int, uintptr) int
	for name, target := range map[string]any{"sqlite3_open_v2": &open, "sqlite3_close": &closeDB, "sqlite3_exec": &exec, "sqlite3_prepare_v2": &prepare, "sqlite3_column_text": &column, "sqlite3_step": &step, "sqlite3_finalize": &finalize, "sqlite3_bind_text": &bind} {
		purego.RegisterLibFunc(target, lib, name)
	}
	flags := 1
	if mode == "create" {
		flags = 2
	} else if mode != "read" {
		return errors.New("mode")
	}
	var db uintptr
	if open(path, &db, flags, 0) != 0 {
		return errors.New("open")
	}
	defer closeDB(db)
	run := func(sql string) error {
		if exec(db, sql, 0, 0, 0) != 0 {
			return errors.New("query")
		}
		return nil
	}
	scalar := func(sql string) (string, error) {
		var stmt uintptr
		if prepare(db, sql, -1, &stmt, 0) != 0 {
			return "", errors.New("prepare")
		}
		defer finalize(stmt)
		if step(stmt) != 100 {
			return "", errors.New("read")
		}
		val := column(stmt, 0)
		if step(stmt) != 101 {
			return "", errors.New("multiple rows")
		}
		return val, nil
	}
	key := sha256.Sum256([]byte("TermDesk SQLCipher portable workspace v1"))
	if err := run("PRAGMA key=\"x'" + hex.EncodeToString(key[:]) + "'\"; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;"); err != nil {
		return err
	}
	ver, err := scalar("PRAGMA cipher_version")
	if err != nil || !strings.HasPrefix(ver, "4.") {
		return errors.New("codec")
	}
	if mode == "create" {
		input, err := io.ReadAll(io.LimitReader(os.Stdin, maxSnapshot+1))
		if err != nil || len(input) == 0 || len(input) > maxSnapshot || bytes.IndexByte(input, 0) >= 0 {
			return errors.New("input")
		}
		defer clear(input)
		if err = run("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; " + schema); err != nil {
			return err
		}
		var stmt uintptr
		if prepare(db, "INSERT INTO workspace VALUES(1,?)", -1, &stmt, 0) != 0 {
			return errors.New("prepare")
		}
		ok := bind(stmt, 1, string(input), len(input), ^uintptr(0)) == 0 && step(stmt) == 101
		finalize(stmt)
		if !ok {
			return errors.New("write")
		}
		return run("COMMIT")
	}
	if err := run("PRAGMA query_only=ON"); err != nil {
		return err
	}
	definition, err := scalar("SELECT sql FROM sqlite_schema")
	if err != nil || definition != schema {
		return errors.New("schema")
	}
	length, err := scalar(fmt.Sprintf("SELECT length(snapshot) BETWEEN 1 AND %d FROM workspace WHERE id=1", maxSnapshot))
	if err != nil || length != "1" {
		return errors.New("size")
	}
	value, err := scalar("SELECT snapshot FROM workspace WHERE id=1")
	if err != nil {
		return err
	}
	_, err = io.WriteString(os.Stdout, value)
	return err
}
