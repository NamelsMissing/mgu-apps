/* SPDX-License-Identifier: GPL-2.0-or-later */
#define _GNU_SOURCE
#include "libretro.h"

#include <dlfcn.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

enum { MAX_WIDTH = 768, MAX_HEIGHT = 512, MAX_AUDIO = 4096,
       MAX_ROM = 32 * 1024 * 1024, MAX_SAVE = 512 * 1024 };
#define MAX_NDS_ROM ((size_t)512 * 1024 * 1024)
#define MAX_N64_ROM ((size_t)64 * 1024 * 1024)

static const struct { const char *id, *file; } cores[] = {
    {"nes", "nes.so"}, {"gba", "gba.so"}, {"a26", "a26.so"}, {"pce", "pce.so"},
    {"vb", "vb.so"}, {"ws", "ws.so"}, {"a78", "a78.so"},
    {"ngp", "ngp.so"}, {"ps1", "ps1.so"}, {"nds", "nds.so"}, {"n64", "n64.so"},
    {"snes", "snes.so"}, {"gb", "gb.so"}, {"md", "md.so"}
};

static struct retro_game_info_ext content;
static enum retro_pixel_format format = RETRO_PIXEL_FORMAT_0RGB1555;
static uint32_t width, height, input[2];
static uint8_t picture[MAX_WIDTH * MAX_HEIGHT * 4];
static int16_t pcm[MAX_AUDIO * 2];
static size_t samples;
static int frame_error;
static FILE *protocol;
static bool ngp, ps1, nds, n64;
/* n64: both analog sticks per port (left = control stick, right = C buttons), libretro range */
static int16_t analog[2][4];
/* nds: the touch screen, as libretro pointer coordinates over the whole picture */
static int16_t pointer_x, pointer_y;
static uint32_t pointer_down;
static const char *save_dir, *system_dir, *nds_layout = "Left/Right";

/* Direct video: frames go to a /dev/shm/mgu-video-* ring the renderer reads by
 * itself (mgu-render "Video": 64-byte header, nslot I420 frames). The picture is
 * enlarged by a whole number first, so the renderer's linear filter keeps pixels sharp. */
enum { VIDEO_SLOTS = 3, VIDEO_HEADER = 64, VIDEO_MAX_SIDE = 2048 };
static int video_fd = -1;
static uint8_t *video_map;
static size_t video_size;
static uint32_t video_seq, video_slot, out_w, out_h;
static uint8_t *yrow, *ys, *us, *vs;

static bool environment(unsigned cmd, void *data)
{
    switch (cmd) {
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        if (data) *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
        *(bool *)data = false;
        return true;
    case RETRO_ENVIRONMENT_GET_VARIABLE: {
        struct retro_variable *variable = data;
        variable->value = NULL;
        if (!strcmp(variable->key, "gpsp_bios")) variable->value = "builtin";
        if (nds) {
            static const char *const options[][2] = {
                {"melonds_console_mode", "DS"}, {"melonds_boot_directly", "enabled"},
                {"melonds_screen_gap", "0"}, {"melonds_touch_mode", "Touch"},
                {"melonds_jit_enable", "enabled"}, {"melonds_jit_block_size", "32"},
                {"melonds_jit_branch_optimisations", "enabled"}, {"melonds_jit_literal_optimisations", "enabled"},
                {"melonds_jit_fast_memory", "enabled"}, {"melonds_threaded_renderer", "enabled"},
                {"melonds_randomize_mac_address", "disabled"}, {"melonds_audio_interpolation", "None"},
                {"melonds_use_fw_settings", "disabled"}, {"melonds_mic_input", "Blow Noise"},
            };
            for (size_t i = 0; i < sizeof(options) / sizeof(*options); i++)
                if (!strcmp(variable->key, options[i][0])) variable->value = options[i][1];
            if (!strcmp(variable->key, "melonds_screen_layout")) variable->value = nds_layout;
        }
        if (n64) {
            /* Software RDP (angrylion, threaded): no GPU needed. "auto" RSP runs the known
             * Nintendo microcodes high-level (far cheaper) and others on the cycle-level RSP. */
            static const char *const options[][2] = {
                {"parallel-n64-gfxplugin", "angrylion"}, {"parallel-n64-rspplugin", "auto"},
                {"parallel-n64-cpucore", "dynamic_recompiler_ari64"},
                {"parallel-n64-angrylion-multithread", "all threads"}, {"parallel-n64-angrylion-sync", "Low"},
                {"parallel-n64-angrylion-vioverlay", "Unfiltered"}, {"parallel-n64-angrylion-overscan", "disabled"},
                {"parallel-n64-angrylion-deinterlace", "bob"}, {"parallel-n64-dithering", "disabled"},
                {"parallel-n64-pak1", "memory"}, {"parallel-n64-pak2", "memory"},
                {"parallel-n64-enhanced-hle-audio", "disabled"},
            };
            for (size_t i = 0; i < sizeof(options) / sizeof(*options); i++)
                if (!strcmp(variable->key, options[i][0])) variable->value = options[i][1];
            if (!strcmp(variable->key, "parallel-n64-cpucore") && getenv("GS_N64_CPU")) {
                const char *cpu = getenv("GS_N64_CPU");
                if (!strcmp(cpu, "dynamic_recompiler") || !strcmp(cpu, "cached_interpreter")) variable->value = cpu;
            }
        }
        if (ps1) {
            if (!strcmp(variable->key, "pcsx_rearmed_bios")) variable->value = "HLE";
            if (!strcmp(variable->key, "pcsx_rearmed_memcard1")) variable->value = "libretro";
            if (!strcmp(variable->key, "pcsx_rearmed_memcard2")) variable->value = "none";
        }
        return variable->value != NULL;
    }
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: {
        enum retro_pixel_format value = *(enum retro_pixel_format *)data;
        if (value != RETRO_PIXEL_FORMAT_XRGB8888 &&
            value != RETRO_PIXEL_FORMAT_RGB565 && value != RETRO_PIXEL_FORMAT_0RGB1555) return false;
        format = value;
        return true;
    }
    case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
    case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
        if (nds) {
            /* The app's own folders: optional BIOS files, and the cartridge saves the core writes. */
            *(const char **)data = cmd == RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY ? save_dir : system_dir;
            return true;
        }
        if (!ngp && !ps1 && !n64) return false;
        /* Block core-managed files. PS1 uses HLE and the frontend memory card. */
        *(const char **)data = "/dev/null";
        return true;
    case RETRO_ENVIRONMENT_GET_GAME_INFO_EXT:
        if (!content.data) return false;
        *(const struct retro_game_info_ext **)data = &content;
        return true;
    case RETRO_ENVIRONMENT_SET_CONTENT_INFO_OVERRIDE:
    case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
    case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
    case RETRO_ENVIRONMENT_SET_GEOMETRY:
        return true;
    default:
        return false;
    }
}

static inline void source_rgb(const uint8_t *row, unsigned x, unsigned bytes, int *r, int *g, int *b)
{
    if (bytes == 4) {
        *r = row[x * 4 + 2]; *g = row[x * 4 + 1]; *b = row[x * 4];
        return;
    }
    unsigned p = row[x * 2] | ((unsigned)row[x * 2 + 1] << 8);
    unsigned rgb565 = format == RETRO_PIXEL_FORMAT_RGB565;
    *r = (int)(((p >> (10 + rgb565)) & 31) * 255 / 31);
    *g = (int)(((p >> 5) & (rgb565 ? 63 : 31)) * 255 / (rgb565 ? 63 : 31));
    *b = (int)((p & 31) * 255 / 31);
}

/* Largest whole-number enlargement within 1536 x 768 (and the renderer's sides). */
static unsigned video_scale(unsigned w, unsigned h)
{
    unsigned s = 4;
    while (s > 1 && (w * s > 1536 || h * s > 768)) s--;
    return s;
}

static int video_reserve(size_t frame)
{
    size_t need = VIDEO_HEADER + VIDEO_SLOTS * frame;
    if (need <= video_size) return 0;
    if (video_map) munmap(video_map, video_size);
    video_map = NULL;
    /* Grow only: the renderer reads with pread, so a longer file is always safe. */
    if (ftruncate(video_fd, (off_t)need) < 0) return -1;
    void *map = mmap(NULL, need, PROT_READ | PROT_WRITE, MAP_SHARED, video_fd, 0);
    if (map == MAP_FAILED) return -1;
    video_map = map;
    video_size = need;
    return 0;
}

/* Full-range BT.601 I420, chroma averaged over each 2 x 2 block of the enlarged picture. */
static void video_direct(const void *data, unsigned w, unsigned h, size_t pitch, unsigned bytes)
{
    unsigned s = video_scale(w, h);
    unsigned W = (w * s + 1) & ~1u, H = (h * s + 1) & ~1u;
    if (W < 16 || H < 16 || W > VIDEO_MAX_SIDE || H > VIDEO_MAX_SIDE) { frame_error = 1; return; }
    size_t ysz = (size_t)W * H, csz = (size_t)(W / 2) * (H / 2), frame = ysz + 2 * csz;
    if (video_reserve(frame) < 0) { frame_error = 1; return; }
    for (unsigned y = 0; y < h; y++) {
        const uint8_t *row = (const uint8_t *)data + pitch * y;
        for (unsigned x = 0; x < w; x++) {
            int r, g, b;
            source_rgb(row, x, bytes, &r, &g, &b);
            size_t i = (size_t)y * w + x;
            ys[i] = (uint8_t)((19595 * r + 38470 * g + 7471 * b + 32768) >> 16);
            us[i] = (uint8_t)((-11059 * r - 21709 * g + 32768 * b + 8421376) >> 16);
            vs[i] = (uint8_t)((32768 * r - 27439 * g - 5329 * b + 8421376) >> 16);
        }
    }
    uint32_t slot = (video_slot + 1) % VIDEO_SLOTS;
    uint8_t *Y = video_map + VIDEO_HEADER + (size_t)slot * frame, *U = Y + ysz, *V = U + csz;
    for (unsigned oy = 0; oy < H; oy++) {
        unsigned sy = oy / s < h ? oy / s : h - 1;
        if (oy && oy / s == (oy - 1) / s && sy == (oy - 1) / s) { memcpy(Y + (size_t)oy * W, Y + (size_t)(oy - 1) * W, W); continue; }
        const uint8_t *src = ys + (size_t)sy * w;
        for (unsigned ox = 0; ox < W; ox++) yrow[ox] = src[ox / s < w ? ox / s : w - 1];
        memcpy(Y + (size_t)oy * W, yrow, W);
    }
    for (unsigned cy = 0; cy < H / 2; cy++) {
        unsigned y0 = (2 * cy) / s, y1 = (2 * cy + 1) / s;
        if (y0 >= h) y0 = h - 1;
        if (y1 >= h) y1 = h - 1;
        for (unsigned cx = 0; cx < W / 2; cx++) {
            unsigned x0 = (2 * cx) / s, x1 = (2 * cx + 1) / s;
            if (x0 >= w) x0 = w - 1;
            if (x1 >= w) x1 = w - 1;
            size_t a = (size_t)y0 * w + x0, b = (size_t)y0 * w + x1, c = (size_t)y1 * w + x0, d = (size_t)y1 * w + x1;
            U[(size_t)cy * (W / 2) + cx] = (uint8_t)((us[a] + us[b] + us[c] + us[d] + 2) >> 2);
            V[(size_t)cy * (W / 2) + cx] = (uint8_t)((vs[a] + vs[b] + vs[c] + vs[d] + 2) >> 2);
        }
    }
    uint32_t *head = (uint32_t *)video_map;
    head[0] = 0x4656474d; head[1] = 1; head[2] = W; head[3] = H;
    head[6] = VIDEO_SLOTS; head[7] = 0; head[8] = 1; head[9] = 0;
    /* The renderer reads the header, then the slot: publish the slot, then the sequence. */
    __atomic_store_n(&head[5], slot, __ATOMIC_RELEASE);
    __atomic_store_n(&head[4], ++video_seq, __ATOMIC_RELEASE);
    video_slot = slot;
    out_w = W;
    out_h = H;
}

static void video(const void *data, unsigned w, unsigned h, size_t pitch)
{
    unsigned bytes = format == RETRO_PIXEL_FORMAT_XRGB8888 ? 4 : 2;
    if (!data) return; /* Repeat the last frame. */
    unsigned max_w = nds ? 1024 : MAX_WIDTH, max_h = nds ? 1024 : MAX_HEIGHT;
    if (!w || !h || w > max_w || h > max_h || pitch < w * bytes) {
        frame_error = 1;
        return;
    }
    if (video_fd >= 0) {
        video_direct(data, w, h, pitch, bytes);
        return;
    }
    if (w > MAX_WIDTH || h > MAX_HEIGHT) { frame_error = 1; return; }
    width = w;
    height = h;
    for (unsigned y = 0; y < h; y++) {
        const uint8_t *row = (const uint8_t *)data + pitch * y;
        uint8_t *out = picture + y * w * 4;
        for (unsigned x = 0; x < w; x++, out += 4) {
            if (bytes == 4) {
                out[0] = row[x * 4 + 2];
                out[1] = row[x * 4 + 1];
                out[2] = row[x * 4];
            } else {
                unsigned p = row[x * 2] | ((unsigned)row[x * 2 + 1] << 8);
                unsigned rgb565 = format == RETRO_PIXEL_FORMAT_RGB565;
                out[0] = ((p >> (10 + rgb565)) & 31) * 255 / 31;
                out[1] = ((p >> 5) & (rgb565 ? 63 : 31)) * 255 / (rgb565 ? 63 : 31);
                out[2] = (p & 31) * 255 / 31;
            }
            out[3] = 255;
        }
    }
}

static size_t audio_batch(const int16_t *data, size_t count)
{
    size_t accepted = count < MAX_AUDIO - samples ? count : MAX_AUDIO - samples;
    memcpy(pcm + samples * 2, data, accepted * 2 * sizeof(*data));
    samples += accepted;
    return count;
}

static void audio_sample(int16_t left, int16_t right)
{
    int16_t pair[2] = {left, right};
    audio_batch(pair, 1);
}

static void poll_input(void) {}

static int16_t input_state(unsigned port, unsigned device, unsigned index, unsigned id)
{
    if (device == RETRO_DEVICE_POINTER && nds && port == 0 && index == 0) {
        if (id == RETRO_DEVICE_ID_POINTER_X) return pointer_x;
        if (id == RETRO_DEVICE_ID_POINTER_Y) return pointer_y;
        if (id == RETRO_DEVICE_ID_POINTER_PRESSED) return (int16_t)(pointer_down & 1);
        return 0;
    }
    if (device == RETRO_DEVICE_ANALOG && n64 && port < 2 && index < 2 && id < 2) return analog[port][index * 2 + id];
    if (port >= 2 || device != RETRO_DEVICE_JOYPAD || index != 0) return 0;
    if (id == RETRO_DEVICE_ID_JOYPAD_MASK) return (int16_t)input[port];
    return id < 16 && ((input[port] >> id) & 1);
}

static void *load_core(const char *id)
{
    char file[4096];
    const char *leaf = NULL;
    for (size_t i = 0; i < sizeof(cores) / sizeof(*cores); i++)
        if (!strcmp(cores[i].id, id)) leaf = cores[i].file;
    if (!leaf) return NULL;
    ssize_t len = readlink("/proc/self/exe", file, sizeof(file) - 1);
    if (len < 0 || (size_t)len == sizeof(file) - 1) return NULL;
    file[len] = '\0';
    char *slash = strrchr(file, '/');
    if (!slash || strlen(leaf) >= sizeof(file) - (size_t)(slash + 1 - file)) return NULL;
    strcpy(slash + 1, leaf);
    return dlopen(file, RTLD_NOW | RTLD_LOCAL);
}

static int send_packet(const uint32_t *header, size_t words, const void *save, size_t save_size)
{
    size_t pixels_size = video_fd >= 0 ? 0 : (size_t)width * height * 4;
    if (fwrite(header, 4, words, protocol) != words) return -1;
    if (pixels_size && fwrite(picture, 1, pixels_size, protocol) != pixels_size) return -1;
    if (samples && fwrite(pcm, 4, samples, protocol) != samples) return -1;
    if (save_size && fwrite(save, 1, save_size, protocol) != save_size) return -1;
    return fflush(protocol);
}

/* gpSP streams cartridge pages. Keep its file path backed by a private,
 * already unlinked file so quitting or killing the helper leaves no ROM file. */
static int rom_file(const uint8_t *rom, size_t size, char *path, size_t capacity)
{
    int fd = -1;
#ifdef SYS_memfd_create
    fd = syscall(SYS_memfd_create, "gamestation-cart", 0);
#endif
    if (fd < 0) {
        char tmp[] = "/tmp/mgu-retro-XXXXXX";
        fd = mkstemp(tmp);
        if (fd >= 0 && unlink(tmp) < 0) { close(fd); return -1; }
    }
    if (fd < 0) return -1;
    for (size_t written = 0; written < size;) {
        ssize_t count = write(fd, rom + written, size - written);
        if (count <= 0) { close(fd); return -1; }
        written += (size_t)count;
    }
    snprintf(path, capacity, "/proc/self/fd/%d", fd);
    return fd;
}

int main(int argc, char **argv)
{
    if (argc != 3 && argc != 4) return 2;
    int output = dup(STDOUT_FILENO);
    if (output < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0) return 2;
    protocol = fdopen(output, "wb");
    if (!protocol) return 2;
    ngp = !strcmp(argv[1], "ngp");
    ps1 = !strcmp(argv[1], "ps1");
    nds = !strcmp(argv[1], "nds");
    n64 = !strcmp(argv[1], "n64");
    bool by_path = ps1 || nds || n64, mapped = nds || n64;
    const char *base = strrchr(argv[2], '/');
    if (by_path ? argv[2][0] != '/' : base != NULL) return 2;
    base = base ? base + 1 : argv[2];
    const char *ext = strrchr(base, '.');
    if (!ext || strchr(base, '\\')) return 2;
    if (ps1 && strcasecmp(ext, ".chd") && strcasecmp(ext, ".iso")) return 2;
    if (nds) {
        if (strcasecmp(ext, ".nds")) return 2;
        save_dir = getenv("GS_SAVE_DIR");
        system_dir = getenv("GS_SYSTEM_DIR");
        const char *layout = getenv("GS_NDS_LAYOUT");
        if (!save_dir || save_dir[0] != '/' || !system_dir || system_dir[0] != '/') return 2;
        if (layout && (!strcmp(layout, "Left/Right") || !strcmp(layout, "Top/Bottom"))) nds_layout = layout;
    }
    if (n64 && strcasecmp(ext, ".z64") && strcasecmp(ext, ".n64") && strcasecmp(ext, ".v64")) return 2;
    if (argc == 4) {
        static const char prefix[] = "/dev/shm/mgu-video-";
        const char *leaf = argv[3] + sizeof(prefix) - 1;
        if (strncmp(argv[3], prefix, sizeof(prefix) - 1) || !*leaf || *leaf == '.' || strlen(leaf) > 64) return 2;
        for (const char *c = leaf; *c; c++)
            if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') ||
                  *c == '-' || *c == '_' || *c == '.')) return 2;
        video_fd = open(argv[3], O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
        yrow = malloc(VIDEO_MAX_SIDE);
        ys = malloc(1024 * 1024); us = malloc(1024 * 1024); vs = malloc(1024 * 1024);
        if (video_fd < 0 || !yrow || !ys || !us || !vs) {
            fprintf(stderr, "Could not create the video frame file\n");
            return 2;
        }
    }
    void *core = load_core(argv[1]);
    if (!core) {
        const char *error = dlerror();
        fprintf(stderr, "Could not load retro core%s%s\n", error ? ": " : "", error ? error : "");
        return 2;
    }
#define IMPORT(kind, name, args) \
    kind (*name) args; do { \
        void *symbol = dlsym(core, #name); \
        if (!symbol) { fprintf(stderr, "Missing " #name "\n"); return 2; } \
        memcpy(&name, &symbol, sizeof(name)); \
    } while (0)
    IMPORT(unsigned, retro_api_version, (void));
    IMPORT(void, retro_set_environment, (retro_environment_t));
    IMPORT(void, retro_set_video_refresh, (retro_video_refresh_t));
    IMPORT(void, retro_set_audio_sample, (retro_audio_sample_t));
    IMPORT(void, retro_set_audio_sample_batch, (retro_audio_sample_batch_t));
    IMPORT(void, retro_set_input_poll, (retro_input_poll_t));
    IMPORT(void, retro_set_input_state, (retro_input_state_t));
    IMPORT(void, retro_init, (void));
    IMPORT(void, retro_deinit, (void));
    IMPORT(bool, retro_load_game, (const struct retro_game_info *));
    IMPORT(void, retro_get_system_av_info, (struct retro_system_av_info *));
    IMPORT(size_t, retro_get_memory_size, (unsigned));
    IMPORT(void *, retro_get_memory_data, (unsigned));
    IMPORT(void, retro_run, (void));
    IMPORT(void, retro_unload_game, (void));
#undef IMPORT

    uint32_t sizes[2];
    if (retro_api_version() != RETRO_API_VERSION || fread(sizes, 4, 2, stdin) != 2 ||
        (by_path ? sizes[0] != 0 : !sizes[0] || sizes[0] > MAX_ROM) || sizes[1] > MAX_SAVE) return 2;
    uint8_t *rom = by_path ? NULL : malloc(sizes[0]), *before = malloc(MAX_SAVE);
    if ((!by_path && (!rom || fread(rom, 1, sizes[0], stdin) != sizes[0])) || !before ||
        fread(before, 1, sizes[1], stdin) != sizes[1]) return 2;
    size_t rom_size = sizes[0];
    if (mapped) {
        /* Map the cartridge read-only instead of piping a copy of up to 512 MiB. */
        int fd = open(argv[2], O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        struct stat st;
        if (fd < 0 || fstat(fd, &st) < 0 || !S_ISREG(st.st_mode) || st.st_size < 0x200 ||
            (size_t)st.st_size > (n64 ? MAX_N64_ROM : MAX_NDS_ROM)) return 2;
        void *map = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
        close(fd);
        if (map == MAP_FAILED) return 2;
        rom = map;
        rom_size = (size_t)st.st_size;
    }
    char stem[121];
    size_t stem_length = (size_t)(ext - base);
    if (!stem_length || stem_length >= sizeof(stem)) return 2;
    memcpy(stem, base, stem_length);
    stem[stem_length] = '\0';
    content.full_path = argv[2];
    content.name = stem;
    content.ext = ext + 1;
    content.data = rom;
    content.size = rom_size;
    content.persistent_data = true;
    char filename[64];
    int cart = -1;
    if (!strcmp(argv[1], "gba")) {
        cart = rom_file(rom, sizes[0], filename, sizeof(filename));
        if (cart < 0) { fprintf(stderr, "Could not prepare cartridge file\n"); return 2; }
    }
    const struct retro_game_info game = {.path = cart >= 0 ? filename : argv[2], .data = rom, .size = rom_size};
    retro_set_environment(environment);
    retro_set_video_refresh(video);
    retro_set_audio_sample(audio_sample);
    retro_set_audio_sample_batch(audio_batch);
    retro_set_input_poll(poll_input);
    retro_set_input_state(input_state);
    retro_init();
    if (!retro_load_game(&game)) {
        fprintf(stderr, "Retro core rejected the game image\n");
        return 2;
    }
    struct retro_system_av_info info = {0};
    retro_get_system_av_info(&info);
    if (!(info.timing.fps >= 10 && info.timing.fps <= 100) ||
        !(info.timing.sample_rate >= 8000 && info.timing.sample_rate <= 192000)) {
        fprintf(stderr, "Unsupported core timing\n");
        return 2;
    }
    size_t save_size = retro_get_memory_size(RETRO_MEMORY_SAVE_RAM);
    void *save = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!save || save_size > MAX_SAVE) save_size = 0;
    if (!strcmp(argv[1], "nes")) {
        if (sizes[0] < 16) return 2;
        /* Share the legacy 8 KiB iNES battery file only if the core exposes that exact layout. */
        size_t expected = (rom[6] & 2) ? 8192 : 0;
        if (save_size != expected || (sizes[1] && sizes[1] != expected)) {
            fprintf(stderr, "NES core has an incompatible battery RAM layout\n");
            return 2;
        }
    }
    bool have_save = save_size && save_size == sizes[1];
    if (have_save) memcpy(save, before, save_size);
    uint32_t ready[6] = {1, (uint32_t)(info.timing.fps * 1000 + 0.5),
                         (uint32_t)(info.timing.sample_rate + 0.5), 0, 0, 0};
    width = height = samples = 0;
    if (send_packet(ready, 6, NULL, 0) < 0) return 1;
    for (;;) {
        if (fread(input, 4, 2, stdin) != 2) break;
        if (nds) {
            /* nds requests carry the touch screen: i16 x, i16 y, u32 flags (bit 0 pressed). */
            int16_t at[2];
            if (fread(at, 2, 2, stdin) != 2 || fread(&pointer_down, 4, 1, stdin) != 1) break;
            pointer_x = at[0];
            pointer_y = at[1];
        }
        if (n64 && fread(analog, 2, 8, stdin) != 8) break;
        samples = 0;
        retro_run();
        if (frame_error) {
            fprintf(stderr, "Invalid retro video frame\n");
            return 2;
        }
        bool changed = save_size && (!have_save || memcmp(save, before, save_size));
        /* type 3: the picture went to the video file (out_w x out_h), none follows */
        uint32_t frame[6] = {video_fd >= 0 ? 3 : 2, video_fd >= 0 ? out_w : width, video_fd >= 0 ? out_h : height,
                             (uint32_t)samples, changed ? (uint32_t)save_size : 0, 0};
        if (send_packet(frame, 6, save, frame[4]) < 0) return 1;
        if (changed) { memcpy(before, save, save_size); have_save = true; }
    }
    retro_unload_game();
    retro_deinit();
    if (mapped) munmap(rom, rom_size);
    else free(rom);
    if (video_fd >= 0) {
        unlink(argv[3]);
        close(video_fd);
    }
    free(before);
    dlclose(core);
    if (cart >= 0) close(cart);
    fclose(protocol);
    return 0;
}
