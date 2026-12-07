/* Unit test for the engine mix ring reader (mix_ring.c). Offline only. */
#include "mix_ring.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CAP 16384u
static uint8_t ring[MGU_MIX_HEADER_BYTES + CAP * 4];
static void w32(size_t at, uint32_t v) { memcpy(ring + at, &v, 4); }
static void w64(size_t at, uint64_t v) { memcpy(ring + at, &v, 8); }
static void header(uint32_t gain) {
    memset(ring, 0, MGU_MIX_HEADER_BYTES);
    memcpy(ring, MGU_MIX_MAGIC, 8);
    w32(8, 1); w32(12, 48000); w32(16, 2); w32(20, CAP); w32(24, gain);
}
static void produce(uint64_t from, uint64_t to, uint64_t hb) {
    int16_t *d = (int16_t *)(void *)(ring + MGU_MIX_HEADER_BYTES);
    for (uint64_t f = from; f < to; ++f) { d[(f % CAP) * 2] = (int16_t)(f % 1000); d[(f % CAP) * 2 + 1] = 1000; }
    w64(32, to); w64(40, hb); w64(48, to);
}
int main(void) {
    MguMixState st; memset(&st, 0, sizeof st);
    st.map = ring; st.size = sizeof ring;
    int16_t pcm[1024 * 2];

    header(32768);
    assert(mgu_mix_check(ring, sizeof ring, 48000, 2) == 0);
    assert(mgu_mix_check(ring, sizeof ring, 44100, 2) != 0);       /* rate must match the stream */
    assert(mgu_mix_check(ring, 100, 48000, 2) != 0);

    /* nothing written yet (heartbeat 0): untouched */
    memset(pcm, 0, sizeof pcm);
    assert(!mgu_mix_wanted(&st, 48000, 2, 1000));
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1000) == 0);

    /* writer 5000 frames ahead, fresh heartbeat: start MGU_MIX_LAG_FRAMES behind it, ramp in */
    produce(0, 9000, 1000);
    assert(mgu_mix_wanted(&st, 48000, 2, 1100));
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1100) == 1);
    assert(st.rp == 9000 - MGU_MIX_LAG_FRAMES && st.resyncs == 1);
    assert(pcm[1] < 1000 / 2 + 5 && pcm[1023 * 2 + 1] == 1000);   /* ramp up within the first block */
    mgu_mix_commit(&st, 512);                                     /* device took half */
    assert(st.rp == 9000 - MGU_MIX_LAG_FRAMES + 512);

    /* full gain, music + engine bend softly instead of clipping or wrapping */
    for (int i = 0; i < 1024 * 2; ++i) pcm[i] = 32000;
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1150) == 1);
    assert(pcm[1] > 28000 && pcm[1] < 32767);                        /* soft knee, no hard clip */
    mgu_mix_commit(&st, 1024);
    const uint64_t rp = st.rp;

    /* torn header (A != B): keep the last good write position, no resync */
    w64(32, 999999);
    memset(pcm, 0, sizeof pcm);
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1160) == 1);
    assert(st.torn == 1 && st.rp == rp && st.resyncs == 1);
    mgu_mix_commit(&st, 1024);

    /* writer stalls: underrun is mixed partially and counted */
    produce(9000, 9000, 1170);
    for (int i = 0; i < 6 && !st.underruns; ++i) {
        memset(pcm, 0, sizeof pcm);
        assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1180) == 1);
        mgu_mix_commit(&st, 1024);
    }
    assert(st.underruns == 1 && st.rp == 9000);

    /* writer jumped far ahead (app restarted): resync behind it */
    produce(60000, 66000, 1200);
    memset(pcm, 0, sizeof pcm);
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1210) == 1);
    assert(st.rp == 66000 - MGU_MIX_LAG_FRAMES && st.resyncs == 2);
    mgu_mix_commit(&st, 1024);

    /* heartbeat stale: one block fades out, then the music passes untouched */
    memset(pcm, 0, sizeof pcm);
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 1200 + MGU_MIX_STALE_MS + 1) == 1);
    assert(pcm[1] > 0 && pcm[1023 * 2 + 1] == 0 && st.gain == 0);
    mgu_mix_commit(&st, 1024);
    assert(!mgu_mix_wanted(&st, 48000, 2, 2000));
    memset(pcm, 0, sizeof pcm);
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 2000) == 0);
    for (int i = 0; i < 1024 * 2; ++i) assert(pcm[i] == 0);

    /* gain from the header (Q15): half */
    header(16384); produce(66000, 76000, 3000);
    memset(&st, 0, sizeof st); st.map = ring; st.size = sizeof ring;
    memset(pcm, 0, sizeof pcm);
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 3010) == 1);
    memset(pcm, 0, sizeof pcm);
    assert(mgu_mix_add(&st, pcm, 1024, 48000, 2, 3020) == 1);
    assert(pcm[1] == 500);
    puts("PASS: engine mix ring - lag start, ramp, partial commit, soft knee, torn header, underrun, resync, stale fade-out, Q15 gain");
    return 0;
}
