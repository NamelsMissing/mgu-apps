#!/bin/sh
# Build the CarPlay live EQ filter shipped with the DSP service (libmgu_cp_live.so)
# from experiments/carplay_alsa for the MGU (x86-64, glibc 2.27).
#
# It links against the mgu_abi stubs (dlsym in libdl.so.2, pthread_* in
# libpthread.so.0, libm at GLIBC_2.2.5) and refuses the result unless
# check_mgu_abi.py accepts it: a library linked against a current glibc made
# CarPlay fail to start on 2026-12-01. The source hashes are recorded next to
# the binary; CI rejects a binary that is older than its sources.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
src="$here/../../experiments/carplay_alsa"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
sh "$src/mgu_abi/build.sh" "$tmp/abi" >/dev/null
cc -std=c11 -Os -Wall -Wextra -Werror -fPIC -shared -s -o "$tmp/libmgu_cp_live.so" \
    "$src/carplay_live_filter.c" "$src/eq_dsp.c" "$src/eq_snapshot.c" "$src/mix_ring.c" \
    -Wl,--no-as-needed "$tmp/abi/libdl.so.2" "$tmp/abi/libpthread.so.0" "$tmp/abi/libm.so.6"
python3 "$src/mgu_abi/check_mgu_abi.py" "$tmp/libmgu_cp_live.so"
cp "$tmp/libmgu_cp_live.so" "$here/libmgu_cp_live.so"
chmod 0755 "$here/libmgu_cp_live.so"
(cd "$src" && sha256sum carplay_live_filter.c carplay_live_filter.h eq_dsp.c eq_dsp.h eq_snapshot.c eq_snapshot.h mix_ring.c mix_ring.h) > "$here/libmgu_cp_live.sources"
sha256sum "$here/libmgu_cp_live.so" | cut -d' ' -f1
