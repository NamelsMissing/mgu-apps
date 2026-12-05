/*
 * Read-only CarPlay ALSA format probe (LD_PRELOAD), version 1.
 * Copyright 2026 NamelsMissing contributors. SPDX-License-Identifier: MIT
 *
 * Pure pass-through: every call is forwarded unchanged, return values and PCM
 * data are never modified, no audio payload is read or stored. It records per
 * PCM handle: name, stream direction, negotiated format/channels/rate/access,
 * period/buffer size, write calls, frames, short writes, errors, writer threads
 * and the largest gap between writes.
 *
 * Realtime rules: the write path only does a fixed 16-slot pointer scan, a
 * vDSO clock read and relaxed atomics. No locks, no allocation, no I/O. A
 * signal-blocked logger thread (started lazily at the first snd_pcm_open)
 * writes text lines to MGU_CP_PROBE_LOG (default /tmp/mgu-cp-probe.<pid>.log),
 * capped at 512 KiB. Link it against mgu_abi/ stubs so it loads on the MGU's
 * glibc 2.27 (dlsym in libdl.so.2, pthread_* in libpthread.so.0); verify with
 * mgu_abi/check_mgu_abi.py.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>


#define PROBE_VERSION 2
#define SLOTS 16
#define NAME_MAX_LEN 64
#define LOG_CAP (512 * 1024)
#define TICK_MS 1000
#define STATS_TICKS 10

typedef struct _snd_pcm snd_pcm_t;
typedef struct _snd_pcm_hw_params snd_pcm_hw_params_t;
typedef unsigned long snd_pcm_uframes_t;
typedef long snd_pcm_sframes_t;
typedef int (*OpenFn)(snd_pcm_t **, const char *, int, int);
typedef int (*ParamsFn)(snd_pcm_t *, snd_pcm_hw_params_t *);
typedef int (*GetIntFn)(const snd_pcm_hw_params_t *, int *);
typedef int (*GetUFn)(const snd_pcm_hw_params_t *, unsigned *);
typedef int (*GetRateFn)(const snd_pcm_hw_params_t *, unsigned *, int *);
typedef int (*GetPeriodFn)(const snd_pcm_hw_params_t *, snd_pcm_uframes_t *, int *);
typedef int (*GetBufferFn)(const snd_pcm_hw_params_t *, snd_pcm_uframes_t *);
typedef snd_pcm_sframes_t (*WriteFn)(snd_pcm_t *, const void *, snd_pcm_uframes_t);
typedef int (*CloseFn)(snd_pcm_t *);

enum { FREE = 0, OPEN = 1, CLOSING = 2 };
typedef struct {
    _Atomic(int) state;
    _Atomic(uintptr_t) pcm;
    char name[NAME_MAX_LEN];
    int stream, mode;
    _Atomic(int) open_logged, hw_dirty;
    int hw_rc, format, access, getter_rc;
    unsigned channels, rate;
    long period, buffer;
    _Atomic(uint64_t) writei_calls, writei_frames, mmap_calls, mmap_frames;
    _Atomic(uint64_t) short_writes, errors, min_frames, max_frames, max_gap_ns, last_ns;
    _Atomic(int) last_error;
    _Atomic(long) first_tid;
    _Atomic(uint64_t) foreign_tid_writes;
    uint64_t logged_calls;
} Slot;

static Slot g_slots[SLOTS];
static _Atomic(uint64_t) g_dropped_opens;
static pthread_mutex_t g_open_lock = PTHREAD_MUTEX_INITIALIZER; /* open/close/hw_params only */
static pthread_once_t g_once = PTHREAD_ONCE_INIT, g_logger_once = PTHREAD_ONCE_INIT;
static OpenFn r_open;
static ParamsFn r_params;
static GetIntFn r_get_format, r_get_access;
static GetUFn r_get_channels;
static GetRateFn r_get_rate;
static GetPeriodFn r_get_period;
static GetBufferFn r_get_buffer;
static WriteFn r_writei, r_mmap_writei;
static CloseFn r_close;
static char g_log_path[256];
static long g_log_bytes;

/* alsa-lib exports the hw_params getters twice: ALSA_0.9 (old API, returns the
 * value) and ALSA_0.9.0rc4 (stores it, returns 0). On the MGU (glibc 2.27) a plain
 * dlsym() returned the old one, so every getter "failed" (probe log 2026-12-05).
 * Ask for the new ABI explicitly; fall back for unversioned test doubles. */
static void *hw_getter(const char *name) {
    void *f = dlvsym(RTLD_NEXT, name, "ALSA_0.9.0rc4");
    return f ? f : dlsym(RTLD_NEXT, name);
}
static void resolve(void) {
    *(void **)&r_open = dlsym(RTLD_NEXT, "snd_pcm_open");
    *(void **)&r_params = dlsym(RTLD_NEXT, "snd_pcm_hw_params");
    *(void **)&r_get_format = hw_getter("snd_pcm_hw_params_get_format");
    *(void **)&r_get_access = hw_getter("snd_pcm_hw_params_get_access");
    *(void **)&r_get_channels = hw_getter("snd_pcm_hw_params_get_channels");
    *(void **)&r_get_rate = hw_getter("snd_pcm_hw_params_get_rate");
    *(void **)&r_get_period = hw_getter("snd_pcm_hw_params_get_period_size");
    *(void **)&r_get_buffer = hw_getter("snd_pcm_hw_params_get_buffer_size");
    *(void **)&r_writei = dlsym(RTLD_NEXT, "snd_pcm_writei");
    *(void **)&r_mmap_writei = dlsym(RTLD_NEXT, "snd_pcm_mmap_writei");
    *(void **)&r_close = dlsym(RTLD_NEXT, "snd_pcm_close");
}
static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}
static long tid(void) { return (long)syscall(SYS_gettid); }
static void atomic_max(_Atomic(uint64_t) *v, uint64_t x) {
    uint64_t cur = atomic_load_explicit(v, memory_order_relaxed);
    while (x > cur && !atomic_compare_exchange_weak_explicit(v, &cur, x, memory_order_relaxed, memory_order_relaxed)) {}
}
static void atomic_min_nz(_Atomic(uint64_t) *v, uint64_t x) {
    uint64_t cur = atomic_load_explicit(v, memory_order_relaxed);
    while ((cur == 0 || x < cur) &&
           !atomic_compare_exchange_weak_explicit(v, &cur, x, memory_order_relaxed, memory_order_relaxed)) {}
}

/* ---------------- logger thread (non-realtime) ---------------- */
static void logf_line(const char *fmt, ...) {
    if (g_log_bytes >= LOG_CAP) return;
    char line[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    if (n <= 0) return;
    if ((size_t)n >= sizeof line) n = sizeof line - 1;
    const int fd = open(g_log_path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0644);
    if (fd < 0) return;
    if (write(fd, line, (size_t)n) > 0) g_log_bytes += n;
    close(fd);
}
static void log_slot_stats(int i, Slot *s, const char *tag) {
    const uint64_t calls = atomic_load(&s->writei_calls) + atomic_load(&s->mmap_calls);
    logf_line("%s slot=%d name=%s writei=%llu/%llufr mmap_writei=%llu/%llufr frames_per_call=%llu..%llu "
              "short=%llu errors=%llu last_error=%d max_gap_ms=%.2f tid=%ld foreign_tid_writes=%llu\n",
              tag, i, s->name,
              (unsigned long long)atomic_load(&s->writei_calls), (unsigned long long)atomic_load(&s->writei_frames),
              (unsigned long long)atomic_load(&s->mmap_calls), (unsigned long long)atomic_load(&s->mmap_frames),
              (unsigned long long)atomic_load(&s->min_frames), (unsigned long long)atomic_load(&s->max_frames),
              (unsigned long long)atomic_load(&s->short_writes), (unsigned long long)atomic_load(&s->errors),
              atomic_load(&s->last_error), atomic_load(&s->max_gap_ns) / 1e6, atomic_load(&s->first_tid),
              (unsigned long long)atomic_load(&s->foreign_tid_writes));
    s->logged_calls = calls;
}
static void logger_tick(int stats) {
    for (int i = 0; i < SLOTS; ++i) {
        Slot *s = &g_slots[i];
        const int st = atomic_load_explicit(&s->state, memory_order_acquire);
        if (st == FREE) continue;
        if (!atomic_exchange(&s->open_logged, 1))
            logf_line("open slot=%d name=%s stream=%s mode=0x%x\n", i, s->name,
                      s->stream == 0 ? "playback" : "capture", (unsigned)s->mode);
        if (atomic_exchange(&s->hw_dirty, 0)) {
            pthread_mutex_lock(&g_open_lock);
            logf_line("hw_params slot=%d name=%s rc=%d getter_rc=%d format=%d channels=%u rate=%u access=%d period=%ld buffer=%ld\n",
                      i, s->name, s->hw_rc, s->getter_rc, s->format, s->channels, s->rate, s->access, s->period, s->buffer);
            pthread_mutex_unlock(&g_open_lock);
        }
        if (st == CLOSING) {
            log_slot_stats(i, s, "close");
            atomic_store_explicit(&s->state, FREE, memory_order_release);
        } else if (stats && atomic_load(&s->writei_calls) + atomic_load(&s->mmap_calls) != s->logged_calls) {
            log_slot_stats(i, s, "stats");
        }
    }
    const uint64_t dropped = atomic_exchange(&g_dropped_opens, 0);
    if (dropped) logf_line("warning slots_full dropped_opens=%llu\n", (unsigned long long)dropped);
}
static void *logger_main(void *arg) {
    (void)arg;
    for (unsigned tick = 1;; ++tick) {
        struct timespec ts = {TICK_MS / 1000, (TICK_MS % 1000) * 1000000L};
        nanosleep(&ts, NULL);
        logger_tick(tick % STATS_TICKS == 0);
    }
    return NULL;
}
static void start_logger(void) {
    const char *env = getenv("MGU_CP_PROBE_LOG");
    if (env && *env && strlen(env) < sizeof g_log_path) snprintf(g_log_path, sizeof g_log_path, "%s", env);
    else snprintf(g_log_path, sizeof g_log_path, "/tmp/mgu-cp-probe.%d.log", (int)getpid());
    const char *preload = getenv("LD_PRELOAD");
    logf_line("probe version=%d pid=%d uid=%d ld_preload=%s\n", PROBE_VERSION, (int)getpid(), (int)getuid(),
              preload ? preload : "");
    const char *manual = getenv("MGU_CP_PROBE_MANUAL_FLUSH"); /* offline tests only */
    if (manual && *manual == '1') return;
    sigset_t all, old;
    sigfillset(&all);
    pthread_sigmask(SIG_SETMASK, &all, &old);
    pthread_t t;
    if (pthread_create(&t, NULL, logger_main, NULL) == 0) pthread_detach(t);
    pthread_sigmask(SIG_SETMASK, &old, NULL);
}

/* ---------------- interposed ALSA API (pass-through) ---------------- */
static Slot *find(snd_pcm_t *pcm) {
    if (!pcm) return NULL;
    for (int i = 0; i < SLOTS; ++i)
        if (atomic_load_explicit(&g_slots[i].pcm, memory_order_acquire) == (uintptr_t)pcm) return &g_slots[i];
    return NULL;
}
int snd_pcm_open(snd_pcm_t **pcm, const char *name, int stream, int mode) {
    pthread_once(&g_once, resolve);
    if (!r_open) return -ENOSYS;
    const int rc = r_open(pcm, name, stream, mode);
    if (rc != 0 || !pcm || !*pcm) return rc;
    pthread_once(&g_logger_once, start_logger);
    pthread_mutex_lock(&g_open_lock);
    Slot *s = NULL;
    for (int i = 0; i < SLOTS && !s; ++i)
        if (atomic_load(&g_slots[i].state) == FREE) s = &g_slots[i];
    if (s) {
        snprintf(s->name, sizeof s->name, "%s", name ? name : "(null)");
        s->stream = stream; s->mode = mode;
        s->hw_rc = 0; s->format = -1; s->access = -1; s->channels = 0; s->rate = 0; s->period = -1; s->buffer = -1;
        atomic_store(&s->open_logged, 0); atomic_store(&s->hw_dirty, 0);
        atomic_store(&s->writei_calls, 0); atomic_store(&s->writei_frames, 0);
        atomic_store(&s->mmap_calls, 0); atomic_store(&s->mmap_frames, 0);
        atomic_store(&s->short_writes, 0); atomic_store(&s->errors, 0);
        atomic_store(&s->min_frames, 0); atomic_store(&s->max_frames, 0);
        atomic_store(&s->max_gap_ns, 0); atomic_store(&s->last_ns, 0);
        atomic_store(&s->last_error, 0); atomic_store(&s->first_tid, 0); atomic_store(&s->foreign_tid_writes, 0);
        s->logged_calls = 0;
        atomic_store_explicit(&s->state, OPEN, memory_order_release);
        atomic_store_explicit(&s->pcm, (uintptr_t)*pcm, memory_order_release);
    } else atomic_fetch_add(&g_dropped_opens, 1);
    pthread_mutex_unlock(&g_open_lock);
    return rc;
}
int snd_pcm_hw_params(snd_pcm_t *pcm, snd_pcm_hw_params_t *params) {
    pthread_once(&g_once, resolve);
    if (!r_params) return -ENOSYS;
    const int rc = r_params(pcm, params);
    pthread_mutex_lock(&g_open_lock);
    Slot *s = find(pcm);
    if (s) {
        int f = -1, a = -1, dir = 0; unsigned ch = 0, rate = 0; snd_pcm_uframes_t per = 0, buf = 0;
        s->hw_rc = rc;
        s->getter_rc = (rc == 0 && params && r_get_format) ? r_get_format(params, &f) : -999;
        f = -1;
        s->format = (rc == 0 && params && r_get_format && !r_get_format(params, &f)) ? f : -1;
        s->access = (rc == 0 && params && r_get_access && !r_get_access(params, &a)) ? a : -1;
        s->channels = (rc == 0 && params && r_get_channels && !r_get_channels(params, &ch)) ? ch : 0;
        s->rate = (rc == 0 && params && r_get_rate && !r_get_rate(params, &rate, &dir)) ? rate : 0;
        s->period = (rc == 0 && params && r_get_period && !r_get_period(params, &per, &dir)) ? (long)per : -1;
        s->buffer = (rc == 0 && params && r_get_buffer && !r_get_buffer(params, &buf)) ? (long)buf : -1;
        atomic_store(&s->hw_dirty, 1);
    }
    pthread_mutex_unlock(&g_open_lock);
    return rc;
}
static void account(Slot *s, snd_pcm_uframes_t frames, snd_pcm_sframes_t result, int mmap) {
    const uint64_t now = now_ns();
    const uint64_t prev = atomic_exchange_explicit(&s->last_ns, now, memory_order_relaxed);
    if (prev && now > prev) atomic_max(&s->max_gap_ns, now - prev);
    atomic_fetch_add_explicit(mmap ? &s->mmap_calls : &s->writei_calls, 1, memory_order_relaxed);
    if (result > 0) atomic_fetch_add_explicit(mmap ? &s->mmap_frames : &s->writei_frames, (uint64_t)result, memory_order_relaxed);
    atomic_min_nz(&s->min_frames, frames ? frames : 1);
    atomic_max(&s->max_frames, frames);
    if (result < 0) { atomic_fetch_add_explicit(&s->errors, 1, memory_order_relaxed); atomic_store_explicit(&s->last_error, (int)result, memory_order_relaxed); }
    else if ((snd_pcm_uframes_t)result < frames) atomic_fetch_add_explicit(&s->short_writes, 1, memory_order_relaxed);
    const long me = tid();
    long expected = 0;
    if (!atomic_compare_exchange_strong_explicit(&s->first_tid, &expected, me, memory_order_relaxed, memory_order_relaxed) &&
        expected != me)
        atomic_fetch_add_explicit(&s->foreign_tid_writes, 1, memory_order_relaxed);
}
snd_pcm_sframes_t snd_pcm_writei(snd_pcm_t *pcm, const void *buf, snd_pcm_uframes_t frames) {
    pthread_once(&g_once, resolve);
    if (!r_writei) return -ENOSYS;
    const snd_pcm_sframes_t rc = r_writei(pcm, buf, frames);
    Slot *s = find(pcm);
    if (s) account(s, frames, rc, 0);
    return rc;
}
snd_pcm_sframes_t snd_pcm_mmap_writei(snd_pcm_t *pcm, const void *buf, snd_pcm_uframes_t frames) {
    pthread_once(&g_once, resolve);
    if (!r_mmap_writei) return -ENOSYS;
    const snd_pcm_sframes_t rc = r_mmap_writei(pcm, buf, frames);
    Slot *s = find(pcm);
    if (s) account(s, frames, rc, 1);
    return rc;
}
int snd_pcm_close(snd_pcm_t *pcm) {
    pthread_once(&g_once, resolve);
    if (!r_close) return -ENOSYS;
    pthread_mutex_lock(&g_open_lock);
    Slot *s = find(pcm);
    if (s) {
        atomic_store_explicit(&s->pcm, 0, memory_order_release);
        atomic_store_explicit(&s->state, CLOSING, memory_order_release);
    }
    pthread_mutex_unlock(&g_open_lock);
    return r_close(pcm);
}

/* Test hook: flush pending log lines synchronously (never called in the car). */
void mgu_cp_probe_flush(void) { logger_tick(1); }
