/* Offline test of carplay_format_probe.c against fake ALSA. Usage: test_cp_probe LOGFILE */
#define _GNU_SOURCE
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct _snd_pcm snd_pcm_t;
typedef struct _snd_pcm_hw_params {int format; unsigned channels, rate; int access;} snd_pcm_hw_params_t;
int snd_pcm_open(snd_pcm_t **, const char *, int, int);
int snd_pcm_hw_params(snd_pcm_t *, snd_pcm_hw_params_t *);
long snd_pcm_writei(snd_pcm_t *, const void *, unsigned long);
long snd_pcm_mmap_writei(snd_pcm_t *, const void *, unsigned long);
int snd_pcm_close(snd_pcm_t *);
double fake_alsa_rms(void);
void fake_alsa_partial(int);
void mgu_cp_probe_flush(void);

static int16_t in[1024 * 2], copy[1024 * 2];
static char logbuf[65536];
static void slurp(const char *path) {
    FILE *f = fopen(path, "rb"); assert(f);
    size_t n = fread(logbuf, 1, sizeof logbuf - 1, f); logbuf[n] = 0; fclose(f);
}
int main(int argc, char **argv) {
    assert(argc == 2);
    remove(argv[1]);
    setenv("MGU_CP_PROBE_LOG", argv[1], 1);
    setenv("MGU_CP_PROBE_MANUAL_FLUSH", "1", 1);
    for (int i = 0; i < 2048; i++) in[i] = (int16_t)(i * 31 - 9000);
    memcpy(copy, in, sizeof in);
    snd_pcm_t *main_pcm = 0, *alt = 0;
    assert(snd_pcm_open(&main_pcm, "smartx:CarPlayMain_CF_48_STEREO", 0, 0) == 0);
    assert(snd_pcm_open(&alt, "smartx:CarPlayAlternate_CF_24_MONO", 0, 1) == 0);
    snd_pcm_hw_params_t p = {2, 2, 44100, 3}, q = {2, 1, 24000, 0};
    assert(snd_pcm_hw_params(main_pcm, &p) == 0);
    assert(snd_pcm_hw_params(alt, &q) == 0);
    for (int i = 0; i < 50; i++) assert(snd_pcm_writei(main_pcm, in, 441) == 441);
    double rms = fake_alsa_rms();
    assert(snd_pcm_writei(main_pcm, in, 1024) == 1024);
    assert(memcmp(in, copy, sizeof in) == 0);             /* caller buffer untouched */
    assert(fake_alsa_rms() > 0 && rms > 0);                /* data reached the backend */
    fake_alsa_partial(1);
    assert(snd_pcm_writei(main_pcm, in, 1024) < 1024);    /* short write forwarded as is */
    fake_alsa_partial(0);
    assert(snd_pcm_mmap_writei(alt, in, 240) == 240);
    mgu_cp_probe_flush();
    slurp(argv[1]);
    assert(strstr(logbuf, "probe version=2"));
    assert(strstr(logbuf, "open slot=0 name=smartx:CarPlayMain_CF_48_STEREO stream=playback"));
    assert(strstr(logbuf, "hw_params slot=0 name=smartx:CarPlayMain_CF_48_STEREO rc=0 getter_rc=0 format=2 channels=2 rate=44100 access=3"));
    assert(strstr(logbuf, "hw_params slot=1 name=smartx:CarPlayAlternate_CF_24_MONO rc=0 getter_rc=0 format=2 channels=1 rate=24000 access=0"));
    assert(strstr(logbuf, "writei=52/") && strstr(logbuf, "frames_per_call=441..1024") && strstr(logbuf, "short=1"));
    assert(strstr(logbuf, "mmap_writei=1/240fr"));
    assert(snd_pcm_close(main_pcm) == 0);
    assert(snd_pcm_close(alt) == 0);
    mgu_cp_probe_flush();
    slurp(argv[1]);
    assert(strstr(logbuf, "close slot=0") && strstr(logbuf, "close slot=1"));
    /* Slots are reused after close; 20 opens exceed 16 slots and are reported, not fatal. */
    snd_pcm_t *many[20];
    for (int i = 0; i < 20; i++) assert(snd_pcm_open(&many[i], "hw:0,0", 0, 0) == 0);
    for (int i = 0; i < 20; i++) assert(snd_pcm_writei(many[i], in, 8) == 8);
    mgu_cp_probe_flush();
    for (int i = 0; i < 20; i++) assert(snd_pcm_close(many[i]) == 0);
    mgu_cp_probe_flush();
    slurp(argv[1]);
    assert(strstr(logbuf, "slots_full dropped_opens=4"));
    fputs(logbuf, stdout);
    puts("PASS: format probe is pass-through and logs name, format, rate, access, call sizes, short writes and slot overflow");
    return 0;
}
