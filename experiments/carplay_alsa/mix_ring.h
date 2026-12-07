#ifndef MGU_MIX_RING_H
#define MGU_MIX_RING_H
/*
 * Engine mix ring: a second PCM (Active Sound) added on top of CarPlay music.
 *
 * The DSP service (native/equalizer-dsp/mix.js) owns a file in tmpfs and writes
 * S16LE frames into it with pwrite(); the CarPlay filter maps it read-only and
 * reads it from the audio thread (no I/O, no locks, no allocation).
 *
 * Layout (little endian):
 *   0  char[8]  magic "MGASDRG1"
 *   8  u32      version (1)
 *  12  u32      rate (48000)
 *  16  u32      channels (2)
 *  20  u32      capacity in frames (power of two)
 *  24  u32      gain, Q15 (0 = silent, 32768 = unity)
 *  28  u32      reserved
 *  32  u64      write position A (frames written since the ring was created)
 *  40  u64      heartbeat: CLOCK_MONOTONIC milliseconds of the last write
 *  48  u64      write position B (copy of A, written in the same pwrite)
 *  4096...      capacity * channels int16 samples
 *
 * A reader only trusts a write position when A == B (a torn read keeps the last
 * good one). A heartbeat older than MGU_MIX_STALE_MS fades the mix out.
 * Copyright 2026 NamelsMissing contributors. SPDX-License-Identifier: MIT
 */
#include <stddef.h>
#include <stdint.h>

#define MGU_MIX_MAGIC "MGASDRG1"
#define MGU_MIX_VERSION 1u
#define MGU_MIX_HEADER_BYTES 4096u
#define MGU_MIX_STALE_MS 400u
/* Read this far behind the writer: 128 ms at 48 kHz. The car (07.12.) showed 1755 underruns in
 * 13449 blocks with 64 ms - CarPlay writes up to 64 ms ahead in bursts and the app's Node
 * event loop on the MGU stalls now and then; both have to fit into the lag. */
#define MGU_MIX_LAG_FRAMES 6144u
#define MGU_MIX_MAX_CAPACITY (1u << 18)

typedef struct {
    const uint8_t *map;               /* read-only mapping, never unmapped while in use */
    size_t size;
    uint64_t rp, last_wp;
    int have_rp, have_wp;
    int32_t gain;                     /* current gain (Q15), ramps per block */
    size_t pending;                   /* frames taken from the ring by the last mix */
    uint64_t mixed_frames, resyncs, underruns, torn, blocks;
} MguMixState;

/* Header check against the stream format; 0 when the ring can be used. */
int mgu_mix_check(const void *map, size_t size, unsigned rate, unsigned channels);
/* Add the ring to an interleaved S16 block in place. Returns 1 when samples were
 * changed (pcm must then be written instead of the caller's buffer), else 0. */
int mgu_mix_add(MguMixState *st, int16_t *pcm, size_t frames, unsigned rate, unsigned channels, uint64_t now_ms);
/* After the device took `written` frames: advance the read position. */
void mgu_mix_commit(MguMixState *st, long written);
/* Cheap check before copying a pass-through block: would mgu_mix_add change it? */
int mgu_mix_wanted(const MguMixState *st, unsigned rate, unsigned channels, uint64_t now_ms);
#endif
