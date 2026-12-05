/* CarPlay filter + engine mix ring with fake ALSA (LD_PRELOAD=libmgu_cp_live.so). Offline only.
 * Usage: test_cp_mix <tmpdir> */
#define _GNU_SOURCE
#include "carplay_live_filter.h"
#include "mix_ring.h"
#include <assert.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
typedef struct _snd_pcm snd_pcm_t;
typedef struct _snd_pcm_hw_params {int format;unsigned channels,rate;int access;} snd_pcm_hw_params_t;
int snd_pcm_open(snd_pcm_t **,const char *,int,int);
int snd_pcm_hw_params(snd_pcm_t *,snd_pcm_hw_params_t *);
long snd_pcm_writei(snd_pcm_t *,const void *,unsigned long);
int snd_pcm_close(snd_pcm_t *);
double fake_alsa_rms(void);

#define CAP 16384u
#define FRAMES 1024
static uint64_t now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (uint64_t)t.tv_sec * 1000u + (uint64_t)t.tv_nsec / 1000000u; }
static void sleep_ms(long ms) { struct timespec t = {ms / 1000, (ms % 1000) * 1000000L}; nanosleep(&t, NULL); }
static int fd;
static uint64_t wp;
static void put_header(uint32_t gain) {
    uint8_t h[MGU_MIX_HEADER_BYTES]; memset(h, 0, sizeof h);
    memcpy(h, MGU_MIX_MAGIC, 8);
    uint32_t v[6] = {1, 48000, 2, CAP, gain, 0}; memcpy(h + 8, v, sizeof v);
    assert(pwrite(fd, h, sizeof h, 0) == (ssize_t)sizeof h);
}
static void produce(unsigned frames, int16_t value) {
    int16_t buf[FRAMES * 2];
    for (unsigned i = 0; i < FRAMES; ++i) { buf[i * 2] = value; buf[i * 2 + 1] = value; }
    for (unsigned done = 0; done < frames;) {
        const unsigned at = (unsigned)(wp % CAP);
        unsigned n = frames - done < CAP - at ? frames - done : CAP - at;
        if (n > FRAMES) n = FRAMES;
        assert(pwrite(fd, buf, n * 4, MGU_MIX_HEADER_BYTES + (off_t)at * 4) == (ssize_t)(n * 4));
        done += n; wp += n;
    }
    uint64_t pos[3] = {wp, now_ms(), wp};
    assert(pwrite(fd, pos, sizeof pos, 32) == (ssize_t)sizeof pos);
}
int main(int argc, char **argv) {
    assert(argc == 2);
    char ring[512], snap[512], status[512];
    snprintf(ring, sizeof ring, "%s/engine-mix.ring", argv[1]);
    snprintf(snap, sizeof snap, "%s/no-such.snapshot", argv[1]);
    snprintf(status, sizeof status, "%s/mix.status", argv[1]);
    unlink(ring);
    fd = open(ring, O_RDWR | O_CREAT | O_TRUNC, 0644);
    assert(fd >= 0 && ftruncate(fd, MGU_MIX_HEADER_BYTES + CAP * 4) == 0);
    put_header(32768);
    setenv("MGU_CP_LIVE_SNAPSHOT", snap, 1);   /* missing snapshot = EQ bypass */
    setenv("MGU_CP_LIVE_MIX", ring, 1);
    setenv("MGU_CP_LIVE_STATUS", status, 1);

    int16_t music[FRAMES * 2]; memset(music, 0, sizeof music);
    snd_pcm_t *other = 0, *target = 0;
    snd_pcm_hw_params_t okay = {2, 2, 48000, 3};
    assert(snd_pcm_open(&target, "smartx:CarPlayMain_CF_48_STEREO", 0, 0) == 0);
    assert(snd_pcm_hw_params(target, &okay) == 0);
    sleep_ms(400);                              /* bridge maps the ring */

    /* ring present but never written: music bit-exact */
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);
    assert(fake_alsa_rms() == 0);

    /* engine at 1000/32768 under silent music with the EQ off: mixed in after the ramp */
    produce(6000, 1000);
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);   /* ramp block */
    assert(fake_alsa_rms() > 0.005);
    for (int i = 0; i < 3; ++i) { produce(FRAMES, 1000); assert(snd_pcm_writei(target, music, FRAMES) == FRAMES); }
    assert(fabs(fake_alsa_rms() - 1000.0 / 32768) < 1e-4);
    for (int i = 0; i < FRAMES * 2; ++i) assert(music[i] == 0);  /* caller buffer untouched */

    /* other CarPlay PCMs (Siri, phone) never get the engine */
    assert(snd_pcm_open(&other, "smartx:CarPlayAlternate_CF_24_MONO", 0, 0) == 0);
    assert(snd_pcm_hw_params(other, &okay) == 0);
    assert(snd_pcm_writei(other, music, FRAMES) == FRAMES);
    assert(fake_alsa_rms() == 0);

    /* gain 0 in the header: silent again (after a fade block) */
    put_header(0); produce(FRAMES, 1000);
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);
    produce(FRAMES, 1000);
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);
    assert(fake_alsa_rms() == 0);

    /* writer stops (app closed): stale heartbeat fades the engine out */
    put_header(32768); produce(FRAMES * 4, 1000);
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);
    assert(fake_alsa_rms() > 0.02);
    sleep_ms(MGU_MIX_STALE_MS + 150);
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);  /* fade-out block */
    assert(snd_pcm_writei(target, music, FRAMES) == FRAMES);
    assert(fake_alsa_rms() == 0);

    /* status file reports the mix */
    sleep_ms(1200);
    FILE *f = fopen(status, "r"); assert(f);
    char text[2048]; size_t n = fread(text, 1, sizeof text - 1, f); fclose(f); text[n] = 0;
    assert(strstr(text, "mix_state=") && strstr(text, "mix_frames="));
    assert(!strstr(text, "mix_frames=0\n") && !strstr(text, "mix_frames=0 "));
    assert(snd_pcm_close(other) == 0);
    assert(snd_pcm_close(target) == 0);
    close(fd); unlink(ring);
    puts("PASS: CarPlay filter mixes the engine ring into CarPlay music only, EQ off, ramp, gain 0, stale fade-out, status");
    return 0;
}
