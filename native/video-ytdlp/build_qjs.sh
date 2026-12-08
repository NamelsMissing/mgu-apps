#!/bin/sh
# Builds native/video-ytdlp/qjs: QuickJS-ng (MIT), a static x86-64 JavaScript engine of 2.5 MB that yt-dlp uses
# to solve YouTube's JavaScript challenges when Node.js 22 is not installed. Unmodified source: tag v0.18.0,
# commit d7215b0ad3fc2c562e8317fd9bca058fd4863804. Built on Ubuntu 24.04 x86-64 (gcc 13, cmake, glibc 2.39 static).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/qjs.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
git clone -q --depth 1 --branch v0.18.0 https://github.com/quickjs-ng/quickjs "$tmp/src"
test "$(git -C "$tmp/src" rev-parse HEAD)" = d7215b0ad3fc2c562e8317fd9bca058fd4863804
cmake -S "$tmp/src" -B "$tmp/build" -DCMAKE_BUILD_TYPE=Release -DQJS_BUILD_CLI_STATIC=ON >/dev/null
cmake --build "$tmp/build" -j"$(nproc)" --target qjs_exe >/dev/null
strip -o "$here/qjs" "$tmp/build/qjs"
chmod 0755 "$here/qjs"
"$here/qjs" --help | head -1
sha256sum "$here/qjs"
