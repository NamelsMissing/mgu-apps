'use strict';

// Small I420 pictures of the running game for the cluster / HUD mirror (screen_mirror.js):
// at most 640 x 480, width a multiple of 4 and height even, as cluster-render wants.
// JavaScript cores paint RGBA; native cores write I420 frames to /dev/shm (runner.c), which
// were enlarged by a whole number, so taking every n-th pixel gives back the original.
const fs = require('fs');

const MAX_W = 640, MAX_H = 480, VIDEO_HEADER = 64, VIDEO_MAGIC = 0x4656474d;

/** Output size for a w x h source: a whole-number reduction to fit MAX_W x MAX_H, w % 4 == 0, h even. */
function plan(w, h) {
    const step = Math.max(1, Math.ceil(w / MAX_W), Math.ceil(h / MAX_H));
    const ow = Math.floor(w / step) & ~3, oh = Math.floor(h / step) & ~1;
    return ow >= 16 && oh >= 16 ? {step, w: ow, h: oh} : null;
}
function buffer(into, size) { return into && into.length === size ? into : Buffer.alloc(size); }

/** RGBA (w x h) -> I420 (full-range BT.601, like the native path). Returns {frame, w, h} or null. */
function fromRgba(rgba, w, h, into) {
    const p = plan(w, h);
    if (!p) return null;
    const ysz = p.w * p.h, cw = p.w >> 1, csz = cw * (p.h >> 1), out = buffer(into, ysz + 2 * csz);
    for (let y = 0; y < p.h; y++) {
        const row = y * p.step * w;
        for (let x = 0; x < p.w; x++) {
            const i = (row + x * p.step) * 4, r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            out[y * p.w + x] = (19595 * r + 38470 * g + 7471 * b + 32768) >> 16;
            if (!(x & 1) && !(y & 1)) {
                const c = (y >> 1) * cw + (x >> 1);
                out[ysz + c] = Math.max(0, Math.min(255, (-11059 * r - 21709 * g + 32768 * b + 8421376) >> 16));
                out[ysz + csz + c] = Math.max(0, Math.min(255, (32768 * r - 27439 * g - 5329 * b + 8421376) >> 16));
            }
        }
    }
    return {frame: out, w: p.w, h: p.h};
}

/**
 * The newest frame of a native core's /dev/shm video file -> small I420. state keeps the
 * file descriptor and buffers between calls ({} to start; close(state) when done).
 * Returns {frame, w, h, seq} or null (no frame yet, or the same one as last time).
 */
function fromVideoFile(file, state) {
    try {
        if (state.file !== file) { close(state); state.fd = fs.openSync(file, 'r'); state.file = file; }
        const head = state.head = state.head || Buffer.alloc(VIDEO_HEADER);
        if (fs.readSync(state.fd, head, 0, VIDEO_HEADER, 0) !== VIDEO_HEADER || head.readUInt32LE(0) !== VIDEO_MAGIC) return null;
        const W = head.readUInt32LE(8), H = head.readUInt32LE(12), seq = head.readUInt32LE(16), slot = head.readUInt32LE(20);
        const slots = head.readUInt32LE(24);
        if (!seq || seq === state.seq || W < 16 || H < 16 || W > 2048 || H > 2048 || W % 2 || H % 2 || slot >= slots) return null;
        const ysz = W * H, csz = (W >> 1) * (H >> 1), size = ysz + 2 * csz;
        const src = state.src = buffer(state.src, size);
        if (fs.readSync(state.fd, src, 0, size, VIDEO_HEADER + slot * size) !== size) return null;
        state.seq = seq;
        const p = plan(W, H);
        if (!p) return null;
        const oy = p.w * p.h, ocw = p.w >> 1, och = p.h >> 1, ocsz = ocw * och;
        const out = state.out = buffer(state.out, oy + 2 * ocsz), cw = W >> 1;
        for (let y = 0; y < p.h; y++) {
            const row = y * p.step * W;
            for (let x = 0; x < p.w; x++) out[y * p.w + x] = src[row + x * p.step];
        }
        for (let y = 0; y < och; y++) {
            const row = Math.min((H >> 1) - 1, y * p.step) * cw;
            for (let x = 0; x < ocw; x++) {
                const at = row + Math.min(cw - 1, x * p.step);
                out[oy + y * ocw + x] = src[ysz + at];
                out[oy + ocsz + y * ocw + x] = src[ysz + csz + at];
            }
        }
        return {frame: out, w: p.w, h: p.h, seq};
    } catch (_) {
        close(state);
        return null;
    }
}
function close(state) {
    if (state.fd !== undefined) try { fs.closeSync(state.fd); } catch (_) { /* gone */ }
    state.fd = undefined; state.file = null; state.seq = 0;
}

module.exports = {plan, fromRgba, fromVideoFile, close, MAX_W, MAX_H};
