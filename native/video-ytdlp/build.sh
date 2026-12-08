#!/bin/sh
# Builds native/video-ytdlp/ytdlp.pyz for the MGU Store's Python 3.12 (mgu-python) from the official yt-dlp zipapp
# of a pinned GitHub release (checked by sha256). Pure Python: yt_dlp, yt_dlp_ejs (YouTube's JS challenge solver,
# run in Node 22) and __main__.py, precompiled for 3.12 so the car's Python never writes .pyc files.
# After RideTube's native/jap-ridetube-d/tools/build_pyz.sh (JustAnotherPU/ridetube, GPL-3.0-or-later).
# Update yt-dlp: set YTDLP_VERSION / YTDLP_SHA256 (the release's SHA2-256SUMS, file "yt-dlp"), rerun, bump
# component.json's version and the README's sha256, run node tests/video_ytdlp_tool.test.js.
# Usage: native/video-ytdlp/build.sh [python3.12]
set -eu
YTDLP_VERSION=2026.12.06
YTDLP_SHA256=72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d
here=$(cd "$(dirname "$0")" && pwd)
py=${1:-${PYTHON:-python3.12}}
"$py" -c 'import sys; assert sys.version_info[:2] == (3, 12), sys.version'
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ytdlp.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/yt-dlp" "https://github.com/yt-dlp/yt-dlp/releases/download/$YTDLP_VERSION/yt-dlp"
[ "$(sha "$tmp/yt-dlp")" = "$YTDLP_SHA256" ] || { echo "build.sh: sha256 mismatch" >&2; exit 1; }
"$py" - "$tmp/yt-dlp" "$tmp/tree" <<'PY'
import sys, zipfile
src, out = sys.argv[1:]
with zipfile.ZipFile(src) as z:
    names = [n for n in z.namelist() if (n == '__main__.py' or n.split('/')[0] in ('yt_dlp', 'yt_dlp_ejs')) and not n.endswith('/')]
    assert any(n.startswith('yt_dlp/') for n in names) and any(n.startswith('yt_dlp_ejs/') for n in names), 'unexpected zipapp layout'
    assert not [n for n in names if n.endswith(('.so', '.dylib', '.pyd'))], 'native code in the zipapp'
    for n in names:
        z.extract(n, out)
PY
"$py" -m compileall -q -b -s "$tmp/tree" --invalidation-mode unchecked-hash "$tmp/tree" >/dev/null
"$py" - "$tmp/tree" "$here/ytdlp.pyz" <<'PY'
import os, sys, time, zipfile
root, out = sys.argv[1:]
when = time.gmtime(max(int(os.environ.get('SOURCE_DATE_EPOCH', '0')), 315532800))[:6]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for d, dirs, files in os.walk(root):
        dirs.sort()
        for f in sorted(files):
            p = os.path.join(d, f)
            zi = zipfile.ZipInfo(os.path.relpath(p, root), when)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            with open(p, 'rb') as fh:
                z.writestr(zi, fh.read())
PY
"$py" -I "$here/ytdlp.pyz" --version
sha "$here/ytdlp.pyz"
