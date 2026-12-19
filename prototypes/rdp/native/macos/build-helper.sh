#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# Reuse the configured FreeRDP headers and libraries for incremental builds.
clang++ -std=c++17 -fobjc-arc -O2 -mmacosx-version-min=12.0 -Wl,-headerpad_max_install_names \
  -framework Foundation -I.cache/prefix/include/freerdp3 -I.cache/prefix/include/winpr3 \
  helper.mm -L.cache/prefix/lib -lfreerdp-client3 -lfreerdp3 -lwinpr3 \
  -Wl,-rpath,@executable_path/lib -o out/termdesk-freerdp
codesign --force --sign - out/termdesk-freerdp
