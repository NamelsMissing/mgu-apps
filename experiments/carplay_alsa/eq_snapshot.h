#ifndef MGU_EQ_SNAPSHOT_H
#define MGU_EQ_SNAPSHOT_H
/*
 * Reader for the versioned DSP snapshot written by native/equalizer-dsp/snapshot.js.
 * Layout v1 (204 bytes, 7 peaking bands) and v2 (556 bytes, up to 16 typed bands)
 * are documented there; the service writes v2, v1 stays readable. Parsing is pure and
 * allocation-free; reading a file performs I/O and must never run in an audio callback.
 */
#include <stddef.h>
#include <stdint.h>
#include "eq_dsp.h"

#define MGU_EQ_SNAPSHOT_V1_SIZE 204
#define MGU_EQ_SNAPSHOT_V2_SIZE 556
#define MGU_EQ_SNAPSHOT_SIZE MGU_EQ_SNAPSHOT_V2_SIZE      /* size written by encode */
#define MGU_EQ_SNAPSHOT_MAX_SIZE MGU_EQ_SNAPSHOT_V2_SIZE
#define MGU_EQ_SNAPSHOT_LAYOUT 2

enum {
    MGU_EQ_SNAP_OK = 0,
    MGU_EQ_SNAP_ESIZE = -1,
    MGU_EQ_SNAP_ELAYOUT = -2,
    MGU_EQ_SNAP_ECRC = -3,
    MGU_EQ_SNAP_EFLAGS = -4,
    MGU_EQ_SNAP_ECONFIG = -5,
    MGU_EQ_SNAP_EIO = -6,
    MGU_EQ_SNAP_ENOENT = -7
};

typedef struct {
    uint32_t revision;
    MguEqConfig config;
} MguEqSnapshot;

uint32_t mgu_eq_crc32(const unsigned char *data, size_t len);
int mgu_eq_snapshot_parse(const unsigned char *data, size_t len, MguEqSnapshot *out);
/* Test/tooling helper: serialises layout v2 exactly like snapshot.js
 * (buffer must hold MGU_EQ_SNAPSHOT_SIZE bytes). */
int mgu_eq_snapshot_encode(const MguEqConfig *config, uint32_t revision, unsigned char *out);
/* Non-realtime: opens without following symlinks, requires a regular file of
 * exactly the v1 or v2 size. */
int mgu_eq_snapshot_read(const char *path, MguEqSnapshot *out);

#endif
