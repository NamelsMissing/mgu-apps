/*
 * Engine mix ring reader for the CarPlay filter (see mix_ring.h).
 * Audio thread only: no I/O, no locks, no allocation.
 * Copyright 2026 NamelsMissing contributors. SPDX-License-Identifier: MIT
 */
#include "mix_ring.h"
#include <string.h>

static uint32_t rd32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t rd64(const uint8_t *p) {
    /* aligned 8-byte load from the shared mapping; torn values are caught by A == B */
    return __atomic_load_n((const uint64_t *)(const void *)p, __ATOMIC_ACQUIRE);
}

/* Music + engine: a soft knee from -2.5 dBFS instead of hard clipping. CarPlay music peaks near
 * full scale; hard saturation of the sum crackled in the car (07.12.). y = K + e*r/(e+r) has
 * slope 1 at the knee and approaches full scale without reaching it. Integer only. */
static inline int16_t soft_sum(int32_t v) {
    const int32_t K = 24576, r = 32767 - K;
    const int32_t a = v < 0 ? -v : v;
    if (a <= K) return (int16_t)v;
    const int32_t e = a - K, y = K + (int32_t)((int64_t)e * r / (e + r));
    return (int16_t)(v < 0 ? -y : y);
}

int mgu_mix_check(const void *map, size_t size, unsigned rate, unsigned channels) {
    const uint8_t *h = map;
    if (!h || size < MGU_MIX_HEADER_BYTES || memcmp(h, MGU_MIX_MAGIC, 8)) return -1;
    const uint32_t cap = rd32(h + 20);
    if (rd32(h + 8) != MGU_MIX_VERSION || rd32(h + 12) != rate || rd32(h + 16) != channels || channels != 2) return -2;
    if (cap < 4096 || cap > MGU_MIX_MAX_CAPACITY || (cap & (cap - 1))) return -3;
    if (size < MGU_MIX_HEADER_BYTES + (size_t)cap * channels * 2) return -4;
    return 0;
}

static int32_t target_gain(const uint8_t *h, uint64_t now_ms) {
    const uint64_t hb = rd64(h + 40);
    if (!hb || now_ms < hb || now_ms - hb > MGU_MIX_STALE_MS) return 0;
    uint32_t g = rd32(h + 24);
    return (int32_t)(g > 32768u ? 32768u : g);
}

int mgu_mix_wanted(const MguMixState *st, unsigned rate, unsigned channels, uint64_t now_ms) {
    if (!st || !st->map || mgu_mix_check(st->map, st->size, rate, channels)) return 0;
    return st->gain > 0 || target_gain(st->map, now_ms) > 0;
}

int mgu_mix_add(MguMixState *st, int16_t *pcm, size_t frames, unsigned rate, unsigned channels, uint64_t now_ms) {
    if (!st) return 0;
    st->pending = 0;
    if (!st->map || !pcm || !frames || mgu_mix_check(st->map, st->size, rate, channels)) { st->gain = 0; st->have_rp = 0; return 0; }
    const uint8_t *h = st->map;
    const int32_t target = target_gain(h, now_ms);
    if (target == 0 && st->gain == 0) { st->have_rp = 0; return 0; }
    const uint64_t a = rd64(h + 32), b = rd64(h + 48);
    if (a == b) { st->last_wp = a; st->have_wp = 1; }
    else { st->torn++; if (!st->have_wp) return 0; }
    const uint64_t wp = st->last_wp;
    const uint32_t cap = rd32(h + 20);
    /* (Re)start a lag behind the writer when we have no position, fell behind
     * by more than three quarters of the ring (the writer catches up in bursts
     * after a stall), or got ahead of it. */
    if (!st->have_rp || st->rp > wp || wp - st->rp > cap - cap / 4) {
        st->rp = wp > MGU_MIX_LAG_FRAMES ? wp - MGU_MIX_LAG_FRAMES : 0;
        st->have_rp = 1; st->resyncs++;
    }
    const uint64_t avail = wp - st->rp;
    const size_t n = avail < frames ? (size_t)avail : frames;
    if (n < frames) st->underruns++;
    const int16_t *ring = (const int16_t *)(const void *)(h + MGU_MIX_HEADER_BYTES);
    const int32_t g0 = st->gain, dg = target - g0;
    for (size_t i = 0; i < frames; ++i) {
        const int32_t g = g0 + (int32_t)((int64_t)dg * (int64_t)(i + 1) / (int64_t)frames);
        if (i >= n || g == 0) continue;
        const size_t at = (size_t)((st->rp + i) & (cap - 1)) * 2;
        for (unsigned c = 0; c < 2; ++c) {
            pcm[i * 2 + c] = soft_sum(pcm[i * 2 + c] + (int32_t)(((int64_t)ring[at + c] * g) >> 15));
        }
    }
    st->gain = target;
    st->pending = n;
    st->mixed_frames += n;
    st->blocks++;
    return 1;
}

void mgu_mix_commit(MguMixState *st, long written) {
    if (!st || written <= 0 || !st->have_rp) return;
    st->rp += (uint64_t)written < st->pending ? (uint64_t)written : st->pending;
    st->pending = 0;
}
