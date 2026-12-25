#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
src="$work/FreeRDP-3.33.1"
tar -xzf .cache/freerdp-3.33.1.tar.gz -C "$work" FreeRDP-3.33.1/channels/rdpdr/client FreeRDP-3.33.1/include/freerdp/client/rdpdr.h
patch -s -d "$src" -p1 < smartcard.patch
channel="$src/channels/rdpdr/client"
clang -std=gnu11 -Wno-deprecated-declarations -O1 -Wl,-dead_strip -framework CoreServices -framework CoreFoundation \
  -I"$channel" -I"$src/include" -I.cache/prefix/include/freerdp3 -I.cache/prefix/include/winpr3 \
  tests/smartcard-detach.c "$channel"/{irp,rdpdr_capabilities}.c \
  -Lout/lib -lfreerdp-client3.3 -lfreerdp3.3 -lwinpr3.3 -Wl,-rpath,"$PWD/out/lib" -o "$work/test"
WLOG_LEVEL=OFF "$work/test"
