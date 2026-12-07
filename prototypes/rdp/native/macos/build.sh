#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
prototype_dir="$PWD"
mkdir -p .cache out/lib

# Build tools are unpacked locally; no brew install or system-wide modification.
python3 - <<'PY'
from pathlib import Path
import hashlib, tarfile, urllib.request
cache=Path('.cache')
items=[
 ('cmake-3.31.8-macos-universal.tar.gz',
  'https://github.com/Kitware/CMake/releases/download/v3.31.8/cmake-3.31.8-macos-universal.tar.gz',
  'd1449f969c54d5c00886d5b643340d493dfb3c81cb39ee29b35453395c11ebf7',
  'cmake-3.31.8-macos-universal'),
 ('freerdp-3.33.1.tar.gz', 'https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/3.33.1',
  '6b6da1e7217f924b033da6896e70eb4c4a447c3900d03c0d10179062f0a7d495', 'FreeRDP-3.33.1')]
for name,url,digest,directory in items:
 archive=cache/name
 if not archive.exists():
  partial=archive.with_suffix('.partial')
  with urllib.request.urlopen(url,timeout=60) as r, partial.open('wb') as w:
   while chunk:=r.read(1024*1024): w.write(chunk)
  partial.replace(archive)
 if hashlib.sha256(archive.read_bytes()).hexdigest()!=digest:
  raise SystemExit('Checksum mismatch: '+name)
 if not (cache/directory).exists():
  with tarfile.open(archive) as t: t.extractall(cache,filter='data')
PY

cmake_bin="$prototype_dir/.cache/cmake-3.31.8-macos-universal/CMake.app/Contents/bin/cmake"
openssl_dir="${TERMDESK_RDP_OPENSSL_DIR:-$prototype_dir/.cache/openssl-macos12}"
if [[ ! -f "$openssl_dir/include/openssl/ssl.h" ]]; then
  echo 'Run python3 build-openssl.py first, or set TERMDESK_RDP_OPENSSL_DIR to a macOS 12 compatible prefix.' >&2
  exit 1
fi
# Use the archive's version even when the enclosing TermDesk checkout has a tag.
"$cmake_bin" -S .cache/FreeRDP-3.33.1 -B .cache/build-freerdp -DUSE_VERSION_FROM_GIT_TAG=OFF \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prototype_dir/.cache/prefix" \
  -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 \
  -DWITH_CLIENT=OFF -DWITH_CLIENT_COMMON=ON -DWITH_SERVER=OFF -DWITH_SAMPLE=OFF \
  -DWITH_X11=OFF -DWITH_WAYLAND=OFF -DWITH_CLIENT_SDL=OFF \
  -DWITH_FFMPEG=OFF -DWITH_SWSCALE=OFF -DWITH_OPENH264=OFF -DWITH_APPLE_VIDEOTOOLBOX=ON \
  -DWITH_RDPEUDP=ON -DWITH_MACAUDIO=OFF -DWITH_CUPS=OFF -DWITH_PCSC=OFF -DWITH_PCSC_STUB=ON \
  -DWITH_FUSE=OFF -DWITH_URBDRC=OFF -DWITH_CHANNELS=ON -DWITH_CLIENT_CHANNELS=ON \
  -DCHANNEL_URBDRC=OFF -DCHANNEL_RDPDR=ON -DCHANNEL_RDPSND=ON -DCHANNEL_AUDIN=OFF \
  -DCHANNEL_TSMF=OFF -DCHANNEL_VIDEO=OFF -DCHANNEL_SMARTCARD=OFF \
  -DWITH_MANPAGES=OFF -DWITH_BINARY_VERSIONING=OFF -DWITH_DEBUG_ALL=OFF \
  -DWITH_KRB5=OFF -DWITH_WEBVIEW=OFF -DWITH_JSON_DISABLED=ON -DWITH_AAD=OFF -DOPENSSL_ROOT_DIR="$openssl_dir" -DOPENSSL_INCLUDE_DIR="$openssl_dir/include" \
  -DOPENSSL_SSL_LIBRARY="$openssl_dir/lib/libssl.dylib" -DOPENSSL_CRYPTO_LIBRARY="$openssl_dir/lib/libcrypto.dylib" \
  -DWITH_INTERNAL_MD4=ON -DWITH_INTERNAL_RC4=ON -DWITH_WINPR_TOOLS=OFF \
  -DBUILD_TESTING=OFF -DWITH_CLANG_FORMAT=OFF >.cache/configure.log 2>&1
"$cmake_bin" --build .cache/build-freerdp --parallel "${TERMDESK_RDP_JOBS:-8}" >.cache/build.log 2>&1
"$cmake_bin" --install .cache/build-freerdp >.cache/install.log 2>&1

clang++ -std=c++17 -fobjc-arc -O2 -mmacosx-version-min=12.0 -Wl,-headerpad_max_install_names \
  -framework Foundation -I.cache/prefix/include/freerdp3 -I.cache/prefix/include/winpr3 \
  helper.mm -L.cache/prefix/lib -lfreerdp-client3 -lfreerdp3 -lwinpr3 \
  -Wl,-rpath,@executable_path/lib -o out/termdesk-freerdp
TERMDESK_RDP_OPENSSL_DIR="$openssl_dir" python3 bundle.py
codesign --force --sign - out/termdesk-freerdp
echo 'Built out/termdesk-freerdp (macOS 12+ arm64)'
