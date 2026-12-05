/* Cross-language snapshot test: reads fixtures written by tests/equalizer_snapshot.test.js. */
#define _GNU_SOURCE
#include "eq_snapshot.h"
#include <assert.h>
#include <math.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static size_t load(const char *dir, const char *name, unsigned char *buf, size_t cap) {
    char path[512];
    snprintf(path, sizeof path, "%s/%s", dir, name);
    FILE *f = fopen(path, "rb");
    assert(f);
    const size_t n = fread(buf, 1, cap, f);
    fclose(f);
    return n;
}
static void reseal(unsigned char *buf, size_t crc_at) {
    const uint32_t crc = mgu_eq_crc32(buf, crc_at);
    for (int i = 0; i < 4; ++i) buf[crc_at + i] = (unsigned char)(crc >> (8 * i));
}
int main(int argc, char **argv) {
    assert(argc == 2);
    const char *dir = argv[1];
    unsigned char node[MGU_EQ_SNAPSHOT_MAX_SIZE + 8], mine[MGU_EQ_SNAPSHOT_SIZE];
    MguEqSnapshot s;
    const size_t V2 = MGU_EQ_SNAPSHOT_V2_SIZE;

    assert(mgu_eq_crc32((const unsigned char *)"123456789", 9) == 0xCBF43926u);

    /* Node fixture "boost" (v2): revision 42, enabled, no auto headroom, preamp -1.5 dB,
     * band 0 low shelf 32 Hz +6 dB Q 0.7, band 7 peak -3.5 dB, band 14 high shelf 12 kHz Q 2. */
    assert(load(dir, "boost.snapshot", node, sizeof node) == V2);
    assert(mgu_eq_snapshot_parse(node, V2, &s) == MGU_EQ_SNAP_OK);
    assert(s.revision == 42 && s.config.enabled == 1 && s.config.auto_headroom == 0);
    assert(s.config.preamp_db == -1.5 && s.config.band_count == 15);
    assert(s.config.bands[0].frequency_hz == 32 && s.config.bands[0].gain_db == 6 &&
           s.config.bands[0].q == 0.7 && s.config.bands[0].type == MGU_EQ_LOW_SHELF);
    assert(s.config.bands[7].gain_db == -3.5 && s.config.bands[7].type == MGU_EQ_PEAK);
    assert(s.config.bands[14].frequency_hz == 12000 && s.config.bands[14].q == 2 &&
           s.config.bands[14].type == MGU_EQ_HIGH_SHELF);
    /* The C encoder is byte-identical to snapshot.js. */
    assert(mgu_eq_snapshot_encode(&s.config, 42, mine) == MGU_EQ_SNAP_OK);
    assert(memcmp(mine, node, V2) == 0);

    assert(load(dir, "neutral.snapshot", node, sizeof node) == V2);
    assert(mgu_eq_snapshot_parse(node, V2, &s) == MGU_EQ_SNAP_OK);
    MguEqConfig defaults;
    mgu_eq_defaults(&defaults);
    assert(s.revision == 0 && !s.config.enabled && s.config.auto_headroom);
    assert(s.config.band_count == defaults.band_count);
    for (unsigned i = 0; i < defaults.band_count; ++i)
        assert(s.config.bands[i].frequency_hz == defaults.bands[i].frequency_hz &&
               s.config.bands[i].q == defaults.bands[i].q && s.config.bands[i].gain_db == 0);

    /* Legacy v1 (the filter installed on 05.12.2026 and old services) stays readable. */
    assert(load(dir, "legacy-v1.snapshot", node, sizeof node) == MGU_EQ_SNAPSHOT_V1_SIZE);
    assert(mgu_eq_snapshot_parse(node, MGU_EQ_SNAPSHOT_V1_SIZE, &s) == MGU_EQ_SNAP_OK);
    assert(s.revision == 4 && s.config.band_count == 7 && s.config.bands[0].frequency_hz == 100 &&
           s.config.bands[0].gain_db == 6.5 && s.config.bands[6].type == MGU_EQ_PEAK);

    /* Short band list (3 bands), unused slots zero. */
    assert(load(dir, "three.snapshot", node, sizeof node) == V2);
    assert(mgu_eq_snapshot_parse(node, V2, &s) == MGU_EQ_SNAP_OK && s.config.band_count == 3);

    /* Auto headroom (curve maximum) is identical to core.js. */
    assert(load(dir, "curve.snapshot", node, sizeof node) == V2);
    assert(mgu_eq_snapshot_parse(node, V2, &s) == MGU_EQ_SNAP_OK && s.config.auto_headroom);
    {
        char text[64] = {0};
        assert(load(dir, "curve.headroom", (unsigned char *)text, sizeof text - 1) > 0);
        const double js = strtod(text, NULL), c = mgu_eq_headroom_db(&s.config);
        printf("auto headroom: C %.4f dB, JS %.4f dB\n", c, js);
        assert(fabs(c - js) < 1e-9 && c < -8);
    }

    /* Rejections. */
    assert(load(dir, "boost.snapshot", node, sizeof node) == V2);
    assert(mgu_eq_snapshot_parse(node, 200, &s) == MGU_EQ_SNAP_ESIZE);
    node[44] ^= 1;
    assert(mgu_eq_snapshot_parse(node, V2, &s) == MGU_EQ_SNAP_ECRC);
    node[44] ^= 1;
    node[8] = 1;   /* v1 header on a v2-sized file */
    assert(mgu_eq_snapshot_parse(node, V2, &s) == MGU_EQ_SNAP_ELAYOUT);
    node[8] = 2;
    MguEqConfig bad = defaults;
    bad.bands[2].gain_db = 12;
    assert(mgu_eq_snapshot_encode(&bad, 1, mine) == MGU_EQ_SNAP_OK);
    mine[20] |= 8; reseal(mine, 552);           /* unknown flag */
    assert(mgu_eq_snapshot_parse(mine, V2, &s) == MGU_EQ_SNAP_EFLAGS);
    assert(mgu_eq_snapshot_encode(&bad, 1, mine) == MGU_EQ_SNAP_OK);
    mine[32] = 17; reseal(mine, 552);           /* band count out of range */
    assert(mgu_eq_snapshot_parse(mine, V2, &s) == MGU_EQ_SNAP_ECONFIG);
    assert(mgu_eq_snapshot_encode(&bad, 1, mine) == MGU_EQ_SNAP_OK);
    mine[40 + 2 * 32 + 24] = 7; reseal(mine, 552); /* unknown filter type */
    assert(mgu_eq_snapshot_parse(mine, V2, &s) == MGU_EQ_SNAP_ECONFIG);
    assert(mgu_eq_snapshot_encode(&bad, 1, mine) == MGU_EQ_SNAP_OK);
    mine[32] = 14; reseal(mine, 552);           /* slot 14 is not zero any more */
    assert(mgu_eq_snapshot_parse(mine, V2, &s) == MGU_EQ_SNAP_ECONFIG);
    bad.bands[2].gain_db = 12.5;
    assert(mgu_eq_snapshot_encode(&bad, 1, mine) == MGU_EQ_SNAP_ECONFIG);

    /* File reader: missing, symlink (never followed), wrong size. */
    char path[512], link_path[512];
    snprintf(path, sizeof path, "%s/missing.snapshot", dir);
    assert(mgu_eq_snapshot_read(path, &s) == MGU_EQ_SNAP_ENOENT);
    snprintf(path, sizeof path, "%s/boost.snapshot", dir);
    assert(mgu_eq_snapshot_read(path, &s) == MGU_EQ_SNAP_OK && s.revision == 42);
    snprintf(path, sizeof path, "%s/legacy-v1.snapshot", dir);
    assert(mgu_eq_snapshot_read(path, &s) == MGU_EQ_SNAP_OK && s.revision == 4);
    snprintf(path, sizeof path, "%s/boost.snapshot", dir);
    snprintf(link_path, sizeof link_path, "%s/link.snapshot", dir);
    unlink(link_path);
    assert(symlink(path, link_path) == 0);
    assert(mgu_eq_snapshot_read(link_path, &s) == MGU_EQ_SNAP_EIO);
    unlink(link_path);
    snprintf(path, sizeof path, "%s/short.snapshot", dir);
    FILE *f = fopen(path, "wb");
    assert(f && fwrite("MGEQSNP1", 1, 8, f) == 8);
    fclose(f);
    assert(mgu_eq_snapshot_read(path, &s) == MGU_EQ_SNAP_ESIZE);
    unlink(path);
    puts("PASS: snapshot v2 matches snapshot.js byte-for-byte, v1 still readable; corrupt, out-of-range, unknown-type, unknown-flag, symlinked and missing files rejected");
    return 0;
}
