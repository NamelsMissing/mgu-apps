/* glibc 2.17 compatibility for a core built against newer glibc headers.
 * All definitions are hidden: they satisfy this library's own references only. */
#define _GNU_SOURCE
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#define HIDDEN __attribute__((visibility("hidden")))

/* glibc 2.32: read by libstdc++ to skip atomics; 0 keeps them (always correct). */
HIDDEN char __libc_single_threaded = 0;

/* glibc 2.38 C23 entry points used by headers in _GNU_SOURCE/C++ mode. The plain
 * names would be redirected to these again, so call the original versions by symbol. */
extern long gs_strtol(const char *, char **, int);
extern unsigned long gs_strtoul(const char *, char **, int);
extern long long gs_strtoll(const char *, char **, int);
extern unsigned long long gs_strtoull(const char *, char **, int);
extern int gs_vsscanf(const char *, const char *, va_list);
__asm__(".symver gs_strtol,strtol@GLIBC_2.2.5");
__asm__(".symver gs_strtoul,strtoul@GLIBC_2.2.5");
__asm__(".symver gs_strtoll,strtoll@GLIBC_2.2.5");
__asm__(".symver gs_strtoull,strtoull@GLIBC_2.2.5");
__asm__(".symver gs_vsscanf,vsscanf@GLIBC_2.2.5");
HIDDEN long __isoc23_strtol(const char *s, char **e, int b) { return gs_strtol(s, e, b); }
HIDDEN unsigned long __isoc23_strtoul(const char *s, char **e, int b) { return gs_strtoul(s, e, b); }
HIDDEN long long __isoc23_strtoll(const char *s, char **e, int b) { return gs_strtoll(s, e, b); }
HIDDEN unsigned long long __isoc23_strtoull(const char *s, char **e, int b) { return gs_strtoull(s, e, b); }
HIDDEN int __isoc23_sscanf(const char *s, const char *f, ...)
{
    va_list a; va_start(a, f); int r = gs_vsscanf(s, f, a); va_end(a); return r;
}

/* glibc 2.33 exported stat/fstat/lstat; older releases only have __xstat. */
extern int __xstat(int, const char *, struct stat *);
extern int __fxstat(int, int, struct stat *);
extern int __lxstat(int, const char *, struct stat *);
__asm__(".symver __xstat,__xstat@GLIBC_2.2.5");
__asm__(".symver __fxstat,__fxstat@GLIBC_2.2.5");
__asm__(".symver __lxstat,__lxstat@GLIBC_2.2.5");
HIDDEN int stat(const char *p, struct stat *b) { return __xstat(1, p, b); }
HIDDEN int fstat(int f, struct stat *b) { return __fxstat(1, f, b); }
HIDDEN int lstat(const char *p, struct stat *b) { return __lxstat(1, p, b); }

/* Used by the statically linked libstdc++/libgcc (built against newer glibc). */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <unistd.h>
#include <sys/syscall.h>

HIDDEN int __isoc23_vsscanf(const char *s, const char *f, va_list a) { return gs_vsscanf(s, f, a); }

/* glibc 2.25 getentropy / 2.36 arc4random (std::random_device). */
HIDDEN int getentropy(void *buf, size_t len)
{
    if (len > 256) { errno = EIO; return -1; }
    unsigned char *p = buf;
    while (len) {
        long n = syscall(SYS_getrandom, p, len, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
            if (fd < 0) return -1;
            n = read(fd, p, len);
            close(fd);
            if (n <= 0) { errno = EIO; return -1; }
        }
        p += n; len -= (size_t)n;
    }
    return 0;
}
HIDDEN uint32_t arc4random(void)
{
    uint32_t v = 0;
    if (getentropy(&v, sizeof v) < 0) v = (uint32_t)rand();
    return v;
}

/* glibc 2.34 moved these into libc with a new version; bind the 2.2.5 ones. */
extern int gs_real_pthread_once(pthread_once_t *, void (*)(void));
extern int gs_real_pthread_key_create(pthread_key_t *, void (*)(void *));
__asm__(".symver gs_real_pthread_once,pthread_once@GLIBC_2.2.5");
__asm__(".symver gs_real_pthread_key_create,pthread_key_create@GLIBC_2.2.5");
HIDDEN int pthread_once(pthread_once_t *o, void (*f)(void)) { return gs_real_pthread_once(o, f); }
HIDDEN int __pthread_key_create(pthread_key_t *k, void (*d)(void *)) { return gs_real_pthread_key_create(k, d); }

/* glibc 2.35: absent here, so the unwinder falls back to dl_iterate_phdr. */
struct dl_find_object;
HIDDEN int _dl_find_object(void *pc, struct dl_find_object *r) { (void)pc; (void)r; return -1; }
