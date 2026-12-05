/*
 * Standalone timing benchmark of the CarPlay EQ kernel, meant to run on the MGU
 * itself (no CarPlay involvement). Models the measured music PCM: 48 kHz S16LE
 * stereo, 1024 frames per snd_pcm_writei (21.33 ms of audio).
 * Usage on a PC:  cc ... -o bench bench_eq_dsp.c eq_dsp.c -lm && ./bench [blocks]
 * On the MGU (glibc 2.27) build it as a shared object with -DMGU_BENCH_SO and the
 * mgu_abi stubs, then run  MGU_BENCH_BLOCKS=3000 LD_PRELOAD=./bench.so /bin/true
 * (a current glibc stamps executables with __libc_start_main@GLIBC_2.34).
 * Default 3000 blocks = 64 s of audio.
 */
#define _GNU_SOURCE
#include "eq_dsp.h"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define FRAMES 1024
static int16_t in[FRAMES * 2], out[FRAMES * 2];

static double now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e6 + ts.tv_nsec / 1e3;
}
static int cmp(const void *a, const void *b) {
    const double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}
static void report(const char *name, double *t, int n) {
    qsort(t, (size_t)n, sizeof *t, cmp);
    double sum = 0;
    for (int i = 0; i < n; i++) sum += t[i];
    const double period = FRAMES / 48.0 * 1000.0; /* us */
    printf("%-22s n=%d avg=%.1fus p50=%.1fus p99=%.1fus max=%.1fus avg_load=%.2f%% max_load=%.2f%% of a 21.33ms period\n",
           name, n, sum / n, t[n / 2], t[(int)(n * 0.99)], t[n - 1], 100 * sum / n / period, 100 * t[n - 1] / period);
}
static int run(const char *arg) {
    int blocks = 0; /* no atoi/strtol: glibc 2.38 headers redirect them to __isoc23_* */
    for (const char *c = arg ? arg : ""; *c >= '0' && *c <= '9'; c++) blocks = blocks * 10 + (*c - '0');
    if (blocks < 10) blocks = 3000;
    double *t = calloc((size_t)blocks, sizeof *t);
    if (!t) return 1;
    for (int i = 0; i < FRAMES; i++) {
        const double x = 0.3 * sin(2 * M_PI * 100 * i / 48000.0) + 0.2 * sin(2 * M_PI * 5000 * i / 48000.0);
        in[2 * i] = in[2 * i + 1] = (int16_t)lround(x * 32767);
    }
    MguEqConfig on, off;
    mgu_eq_defaults(&on);
    on.enabled = 1;
    on.auto_headroom = 1;
    for (int b = 0; b < (int)on.band_count; b++) on.bands[b].gain_db = (b % 2) ? -4.5 : 6.0;
    off = on;
    off.enabled = 0;
    static MguEqDsp dsp;

    /* 1. Bypass bank (EQ off in the app). */
    if (mgu_eq_init(&dsp, 48000, 2, &off)) return 2;
    for (int i = 0; i < blocks; i++) { const double a = now_us(); mgu_eq_process(&dsp, MGU_EQ_S16_LE, in, out, FRAMES); t[i] = now_us() - a; }
    report("bypass", t, blocks);

    /* 2. All 7 bands active, steady state. */
    if (mgu_eq_init(&dsp, 48000, 2, &on)) return 3;
    for (int i = 0; i < blocks; i++) { const double a = now_us(); mgu_eq_process(&dsp, MGU_EQ_S16_LE, in, out, FRAMES); t[i] = now_us() - a; }
    report("eq_15_bands", t, blocks);

    /* 3. Reconfigure + first (crossfading) block, as on a slider change. */
    const int changes = blocks / 10 > 50 ? blocks / 10 : 50;
    for (int i = 0; i < changes; i++) {
        on.bands[8].gain_db = (i % 2) ? 3.0 : -3.0;
        const double a = now_us();
        mgu_eq_configure(&dsp, &on);
        mgu_eq_process(&dsp, MGU_EQ_S16_LE, in, out, FRAMES);
        t[i] = now_us() - a;
        for (int k = 0; k < 3; k++) mgu_eq_process(&dsp, MGU_EQ_S16_LE, in, out, FRAMES);
    }
    report("reconfigure+crossfade", t, changes);
    free(t);
    return 0;
}

#ifdef MGU_BENCH_SO
__attribute__((constructor)) static void bench_ctor(void) { run(getenv("MGU_BENCH_BLOCKS")); fflush(stdout); }
#else
int main(int argc, char **argv) { return run(argc > 1 ? argv[1] : NULL); }
#endif
