'use strict';
/**
 * Prepares a GIF or APNG for the KOMBI at full resolution (0.10.0).
 *
 * Until 0.9.2 all frames shared one 2048 x 1024 atlas of palette indices, so 96
 * frames were left with about 170 pixels of height. Now every frame is cut into
 * tiles and each different tile is stored once:
 *   - the still parts of a figure cost nothing per frame, empty tiles nothing
 *     at all; the position of the figure never changes (tiles keep their place
 *     in the frame);
 *   - tiles are ETC2 RGBA (1 byte a pixel, 8 bit alpha, decoded by the KOMBI's
 *     GPU), on several atlases of at most 2048 x 1024;
 *   - what is left of the budget keeps the longest visible tiles (face, body)
 *     lossless as RGBA;
 *   - an index texture tells the shader which tile lies where in which frame.
 * The picture is resampled at most once, to the pixels of the KOMBI, and then
 * drawn 1:1. Only when a budget is too small is it stored smaller and scaled up
 * by the GPU (tiles then carry a border of 1 pixel against bleeding).
 *
 * build() is a generator: it pauses every few milliseconds of work.
 */
const Gif = require('./gif_decode.js');
const Png = require('./apng_decode.js');
const { encodeBlock } = require('./etc2_encode.js');

const FORMAT = 3;                                   // of the prepared data (cache files)
const PAGE_W = 2048, PAGE_H = 1024, MAX_PAGES = 5;  // 5 pages + lossless page + index = 7 of the 8 textures GLSL ES 1.00 guarantees
const TOLERANCE = [0, 6, 12];                       // largest difference (0-255) at which a tile counts as unchanged
const MIN_SHARE = 0.5;                              // smallest stored size before frames are merged
const decoderOf = (buf) => (Png.isPng(buf) ? Png : Gif);

/** Antialiased bicubic (Catmull-Rom) weights for one axis. */
function weights(from, to, offset, size) {
    const ratio = from / to, sup = Math.max(1, ratio) * 2, out = [];
    const k = (x) => { x = Math.abs(x); return x < 1 ? 1.5 * x * x * x - 2.5 * x * x + 1 : x < 2 ? -0.5 * x * x * x + 2.5 * x * x - 4 * x + 2 : 0; };
    for (let i = 0; i < to; i++) {
        const c = (i + 0.5) * ratio - 0.5, a = Math.ceil(c - sup), b = Math.floor(c + sup), w = [];
        let sum = 0;
        for (let j = a; j <= b; j++) { const v = k((j - c) / Math.max(1, ratio)); w.push(v); sum += v; }
        const first = [];
        for (let j = a; j <= b; j++) first.push(offset + Math.max(0, Math.min(from - 1, j)));
        out.push({ at: first, w: w.map((v) => v / sum) });
    }
    return out;
}

class Framer {
    /** Turns a decoded canvas (W x H) into the stored picture w x h, padded to the tile grid. */
    constructor(src, box, w, h, tile, gutter, soften) {
        this.W = src.W; this.box = box; this.w = w; this.h = h; this.T = tile; this.G = gutter; this.S = tile + 2 * gutter;
        this.cols = Math.ceil(w / tile); this.rows = Math.ceil(h / tile);
        this.pw = this.cols * tile + 2 * gutter; this.ph = this.rows * tile + 2 * gutter;
        this.px = Buffer.alloc(this.pw * this.ph * 4);
        this.words = new Int32Array(this.px.buffer, this.px.byteOffset, this.pw * this.ph);
        this.old = new Int32Array(this.pw * this.ph); this.first = true; this.mask = new Uint8Array((w + 4) * (h + 4));
        this.exact = w === box.w && h === box.h;
        this.soften = soften;
        if (!this.exact) { this.wx = weights(box.w, w, box.x, src.W); this.wy = weights(box.h, h, box.y, src.H); this.mid = new Float32Array(w * box.h * 4); }
    }
    take(rgba) {
        const { px, pw, w, h, G, box, W } = this;
        if (this.used) { this.old.set(this.words); this.first = false; }
        this.used = true;
        px.fill(0);
        if (this.exact) {
            for (let y = 0; y < h; y++) {
                const s = ((box.y + y) * W + box.x) * 4, d = ((y + G) * pw + G) * 4;
                for (let i = 0; i < w * 4; i++) px[d + i] = rgba[s + i];
            }
            if (this.soften) this.edges();
        } else this.resample(rgba);
        if (G) this.bleed();
        return px;
    }
    resample(rgba) {
        const { px, pw, w, h, G, box, W, mid, wx, wy } = this;
        for (let y = 0; y < box.h; y++) for (let x = 0; x < w; x++) {
            const e = wx[x]; let r = 0, g = 0, b = 0, a = 0;
            for (let k = 0; k < e.w.length; k++) { const i = ((box.y + y) * W + e.at[k]) * 4, al = rgba[i + 3] * e.w[k]; r += rgba[i] * al; g += rgba[i + 1] * al; b += rgba[i + 2] * al; a += al; }
            const o = (y * w + x) * 4; mid[o] = r; mid[o + 1] = g; mid[o + 2] = b; mid[o + 3] = a;      // premultiplied: no dark or light fringes
        }
        for (let y = 0; y < h; y++) {
            const e = wy[y];
            for (let x = 0; x < w; x++) {
                let r = 0, g = 0, b = 0, a = 0;
                for (let k = 0; k < e.w.length; k++) { const i = ((e.at[k] - box.y) * w + x) * 4, v = e.w[k]; r += mid[i] * v; g += mid[i + 1] * v; b += mid[i + 2] * v; a += mid[i + 3] * v; }
                if (a < 1.5) continue;
                const o = ((y + G) * pw + x + G) * 4;
                px[o] = r / a < 0 ? 0 : Math.min(255, Math.round(r / a)); px[o + 1] = g / a < 0 ? 0 : Math.min(255, Math.round(g / a));
                px[o + 2] = b / a < 0 ? 0 : Math.min(255, Math.round(b / a)); px[o + 3] = Math.min(255, Math.round(a));
            }
        }
    }
    /** GIF has only on/off transparency: turns the staircase of the contour into a soft edge. */
    edges() {
        const { px, pw, w, h, G, mask } = this, set = [], M = w + 4;
        // Opaque or not, with a clear border of 2; below the picture the last row goes on.
        mask.fill(0);
        for (let y = 0; y < h; y++) for (let x = 0, s = ((y + G) * pw + G) * 4 + 3, d = (y + 2) * M + 2; x < w; x++, s += 4, d++) mask[d] = px[s] ? 1 : 0;
        for (let y = h + 2; y < h + 4; y++) mask.copyWithin(y * M, (h + 1) * M, (h + 2) * M);
        const on = (x, y) => (y >= h ? 0 : mask[(y + 2) * M + x + 2]), K = [1, 4, 6, 4, 1];
        // The bottom row stays solid: figures are cut off there on purpose.
        for (let y = 0; y < h - 1; y++) for (let x = 0, c = (y + 2) * M + 2; x < w; x++, c++) {
            const me = mask[c];
            if (mask[c - 1] === me && mask[c + 1] === me && mask[c - M] === me && mask[c + M] === me) continue;
            let s = 0;
            for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) s += K[i + 2] * K[j + 2] * mask[c + j * M + i];
            const cover = Math.max(0, Math.min(1, (s / 256 - 0.5) * 1.8 + 0.5));
            const a = me ? Math.max(0.6, cover) : Math.min(0.45, cover);       // thin strands stay visible
            if (me) { if (a < 1) set.push([x, y, a]); } else if (a > 0.06) set.push([x, y, a]);
        }
        const add = [];
        set.forEach((e) => {
            const d = ((e[1] + G) * pw + e[0] + G) * 4;
            if (px[d + 3]) { add.push([d, px[d], px[d + 1], px[d + 2], e[2]]); return; }
            let r = 0, g = 0, b = 0, n = 0;
            for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) if (on(e[0] + i, e[1] + j)) { const q = d + (j * pw + i) * 4; r += px[q]; g += px[q + 1]; b += px[q + 2]; n++; }
            if (n) add.push([d, Math.round(r / n), Math.round(g / n), Math.round(b / n), e[2]]);
        });
        add.forEach((e) => { px[e[0]] = e[1]; px[e[0] + 1] = e[2]; px[e[0] + 2] = e[3]; px[e[0] + 3] = Math.round(e[4] * 255); });
    }
    /** Colour of the contour carried 2 pixels into the clear area, for the GPU's filter. */
    bleed() {
        const { px, pw, ph } = this;
        const seen = new Uint8Array(pw * ph);
        for (let i = 0; i < seen.length; i++) if (px[i * 4 + 3]) seen[i] = 1;
        for (let r = 0; r < 2; r++) {
            const add = [];
            for (let y = 1; y < ph - 1; y++) for (let x = 1; x < pw - 1; x++) {
                const i = y * pw + x;
                if (seen[i] || !(seen[i - 1] || seen[i + 1] || seen[i - pw] || seen[i + pw])) continue;
                let R = 0, G = 0, B = 0, n = 0;
                [i - 1, i + 1, i - pw, i + pw].forEach((q) => { if (seen[q]) { R += px[q * 4]; G += px[q * 4 + 1]; B += px[q * 4 + 2]; n++; } });
                add.push([i, R / n, G / n, B / n]);
            }
            add.forEach((e) => { seen[e[0]] = 1; px[e[0] * 4] = e[1]; px[e[0] * 4 + 1] = e[2]; px[e[0] * 4 + 2] = e[3]; });
        }
    }
    /** Is this tile word for word the one of the frame taken before? */
    same(tx, ty) {
        if (this.first) return false;
        const { words, old, pw, S, T } = this;
        for (let y = 0; y < S; y++) { let i = (ty * T + y) * pw + tx * T; for (const e = i + S; i < e; i++) if (words[i] !== old[i]) return false; }
        return true;
    }
    empty(tx, ty) {
        const { px, pw, S, T } = this;
        for (let y = 0; y < S; y++) { let i = ((ty * T + y) * pw + tx * T) * 4 + 3; for (let x = 0; x < S; x++, i += 4) if (px[i]) return false; }
        return true;
    }
}

/** Which tiles are new, which repeat; one tracker per tolerance. */
class Tracker {
    constructor(f, tolerance) {
        this.f = f; this.tol = tolerance; this.ref = Buffer.alloc(f.px.length); this.rw = new Int32Array(this.ref.buffer, this.ref.byteOffset, f.words.length); this.id = new Int32Array(f.cols * f.rows).fill(-1);
        this.known = new Map(); this.count = 0;
    }
    /** Id of the tile's content: >= 0, or -1 when empty. onNew(id) for content not stored yet. */
    put(tx, ty, empty, onNew, same) {
        const f = this.f, k = ty * f.cols + tx;
        if (same) return this.id[k];
        if (empty) { this.id[k] = -1; return -1; }
        const { px, pw, S, T } = f, ref = this.ref, tol = this.tol, base = (ty * T * pw + tx * T) * 4;
        if (this.id[k] >= 0) {
            let same = true;
            for (let y = 0; y < S && same; y++) {
                const o = base + y * pw * 4;
                if (!tol) { const W = f.words, V = this.rw; for (let i = o >> 2, e = i + S; i < e; i++) if (W[i] !== V[i]) { same = false; break; } continue; }
                for (let i = o; i < o + S * 4; i += 4) {
                    const a = px[i + 3], b = ref[i + 3];
                    if (!a && !b) continue;
                    // A clear pixel may never become visible by reuse, nor the other way round.
                    if (!a !== !b || Math.abs(a - b) > tol || Math.abs(px[i] - ref[i]) > tol || Math.abs(px[i + 1] - ref[i + 1]) > tol || Math.abs(px[i + 2] - ref[i + 2]) > tol) { same = false; break; }
                }
            }
            if (same) return this.id[k];
        }
        // Two independent 32 bit hashes of the content.
        let h1 = 0x811c9dc5 | 0, h2 = 0x1b873593 | 0;
        for (let y = 0; y < S; y++) {
            const o = base + y * pw * 4;
            for (let i = o >> 2, e = i + S; i < e; i++) { const v = f.words[i]; this.rw[i] = v; h1 = Math.imul(h1 ^ v, 0x01000193); h1 ^= h1 >>> 15; h2 = Math.imul(h2 + v, 0x5bd1e995); h2 ^= h2 >>> 13; }
        }
        const key = (h1 >>> 0) * 1048576 + ((h2 >>> 0) & 1048575);
        let id = this.known.get(key);
        if (id === undefined) { id = this.count++; this.known.set(key, id); if (onNew) onNew(id); }
        this.id[k] = id;
        return id;
    }
}

/** How far the picture moves from frame to frame (pixels): block matching on a few busy tiles. */
function displacement(prev, f, tiles) {
    const { px, pw, ph, T, G } = f, B = Math.min(16, T), out = [];
    const lum = (b, i) => b[i] * 3 + b[i + 1] * 5 + b[i + 2] * 2 + b[i + 3];
    tiles.slice(0, 5).forEach((t) => {
        const x0 = t[0] * T + G, y0 = t[1] * T + G; let be = Infinity, bd = 0, lo = Infinity, hi = -Infinity;
        for (let y = 0; y < B; y += 2) for (let x = 0; x < B; x += 2) { const v = lum(px, ((y0 + y) * pw + x0 + x) * 4); if (v < lo) lo = v; if (v > hi) hi = v; }
        if (hi - lo < 500) return;                      // flat: nothing to follow
        for (let dy = -10; dy <= 10; dy++) for (let dx = -10; dx <= 10; dx++) {
            if (x0 + dx < 0 || y0 + dy < 0 || x0 + dx + B > pw || y0 + dy + B > ph) continue;
            let e = 0;
            for (let y = 0; y < B && e < be; y += 2) for (let x = 0; x < B; x += 2) e += Math.abs(lum(px, ((y0 + y) * pw + x0 + x) * 4) - lum(prev, ((y0 + dy + y) * pw + x0 + dx + x) * 4));
            const d = Math.sqrt(dx * dx + dy * dy); e += d * 8;
            if (e < be) { be = e; bd = d; }
        }
        out.push(bd);
    });
    return out;
}

function indexSize(cols, rows, frames) {
    const per = Math.max(1, Math.min(frames, Math.floor(PAGE_W / cols)));
    return { per, w: per * cols, h: Math.ceil(frames / per) * rows };
}
/** Runs body(canvas, delay, number) - a generator - for every frame of the file. */
function* each(D, buf, body) {
    let px = null, delay = 0;
    const g = D.decodeSteps(buf, (p, d) => { px = p; delay = d; });
    let i = 0;
    for (let r = g.next(); !r.done; r = g.next()) { yield* body(px, delay, i++); }
}
/** m of n frames, evenly spread, first and last included. */
function pick(n, m) { const l = []; for (let i = 0; i < m; i++) l.push(m === 1 ? 0 : Math.round(i * (n - 1) / (m - 1))); return l; }

/**
 * opts: budget (bytes of cluster-render's pixel memory), exactShare (0-1 of the
 *   budget that may hold lossless tiles), boxW, boxH (picture area), maxFrames,
 *   soft (bytes: below this no tolerance is used to save memory; default budget).
 * If the memory is short, in this order: nearly equal tiles are shared, frames
 * above KEEP_FRAMES are left out evenly, the picture is stored smaller, more
 * frames are left out. Yields progress 0..1; returns the prepared animation.
 */
const KEEP_FRAMES = 96;
function* build(buf, opts) {
    const D = decoderOf(buf), budget = opts.budget, soft = Math.min(budget, opts.soft || budget), boxW = opts.boxW, boxH = opts.boxH, t0 = Date.now();
    // 1. What is ever visible, timing, colours.
    const delays = [];
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, binary = true;
    const colours = new Set(), dim = D.probe(buf), W = dim.width, H = dim.height, total = dim.frames || 1;
    yield* each(D, buf, function* (px, delay, n) {
        delays.push(delay);
        for (let y = 0; y < H; y++) for (let x = 0, i = y * W * 4; x < W; x++, i += 4) {
            const a = px[i + 3]; if (!a) continue;
            if (a !== 255) binary = false;
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
            if (!n && colours.size < 200) colours.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
        }
        yield 0.1 * ((n + 1) / total);
    });
    if (x1 < 0) throw new Error('The animation is fully transparent');
    const src = { W, H }, box = { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, n = delays.length;
    const fit = Math.min(boxW / box.w, boxH / box.h);
    const show = fit >= 1 && fit <= 1.25 ? 1 : fit;              // near enough: pixel for pixel is sharper than filling the box
    const full = Math.min(1, show), pixelArt = fit > 1.25 && colours.size < 200 && box.w <= 256;
    let share = full, use = pick(n, Math.min(n, opts.maxFrames || 240)), plan = null, tries = 0;
    // 2. Count the different tiles, without storing anything; reduce only if the budget demands it.
    for (;;) {
        const w = Math.max(1, Math.round(box.w * share)), h = Math.max(1, Math.round(box.h * share)), pixelExact = Math.abs(share - show) < 1e-6;
        const tile = pixelExact ? 16 : 30, gutter = pixelExact ? 0 : 1;
        const f = new Framer(src, box, w, h, tile, gutter, binary && !pixelArt), frames = use.length;
        const tr = TOLERANCE.map((t) => new Tracker(f, t)), idx = indexSize(f.cols, f.rows, frames), moves = [], wanted = new Set(use);
        let prev = null, k = 0, same = 0;
        yield* each(D, buf, function* (px, delay, i) {
            if (!wanted.has(i)) { yield 0.1 + 0.2 * (i / n); return; }
            f.take(px);
            yield 0.1 + 0.2 * (i / n);
            const busy = []; let changed = false;
            for (let ty = 0; ty < f.rows; ty++) {
                for (let tx = 0; tx < f.cols; tx++) {
                    if (f.same(tx, ty)) continue;
                    const e = f.empty(tx, ty), before = tr[2].count, was = tr[0].id[ty * f.cols + tx];
                    for (let q = 0; q < tr.length; q++) tr[q].put(tx, ty, e);
                    if (tr[0].id[ty * f.cols + tx] !== was) changed = true;
                    if (tr[2].count !== before) busy.push([tx, ty]);
                }
                if (ty % 4 === 3) yield 0.1 + 0.2 * (i / n);
            }
            if (k && !changed) same++;
            if (prev && busy.length && k % Math.max(1, Math.floor(frames / 24)) === 0) {
                const some = busy.filter((q, j) => j % Math.max(1, Math.floor(busy.length / 5)) === 0);
                for (let q = 0; q < some.length && q < 5; q++) { moves.push.apply(moves, displacement(prev, f, [some[q]])); yield 0.1 + 0.2 * (i / n); }
            }
            if (!prev) prev = Buffer.alloc(f.px.length);
            f.px.copy(prev); k++;
        });
        const cost = tr.map((t) => t.count * f.S * f.S + idx.w * idx.h * 8), slots = MAX_PAGES * Math.floor(PAGE_W / f.S) * Math.floor(PAGE_H / f.S);
        const fits = (lim) => cost.findIndex((v, i) => v <= lim && tr[i].count <= slots);
        const top = cost.length - 1;
        let level = fits(soft);
        if (level < 0 && cost[top] <= budget && tr[top].count <= slots) level = top;
        moves.sort((a, b) => a - b);
        plan = { f, w, h, level, idx, frames, same, move: moves.length ? moves[Math.floor(moves.length * 0.75)] : 0, pixelExact };
        if (level >= 0 && idx.h <= 2048) break;
        if (++tries > 12) throw new Error('The animation does not fit the memory budget');
        const ratio = Math.min(0.97, budget / cost[top], slots / tr[top].count) * 0.98, least = share <= full * MIN_SHARE * 1.001;
        if (frames > KEEP_FRAMES || least) use = pick(n, Math.max(least ? 2 : KEEP_FRAMES, Math.floor(frames * ratio)));
        else share = Math.max(full * MIN_SHARE, share * Math.sqrt(ratio));
    }
    const { f, level, idx, frames } = plan, S = f.S, notes = [], keepAt = new Map();
    use.forEach((v, i) => keepAt.set(v, i));
    if (level > 0) notes.push('nearly equal tiles shared (difference up to ' + TOLERANCE[level] + ' of 255)');
    if (frames < n) notes.push(frames + ' of ' + n + ' frames, evenly spread: memory budget');
    if (!plan.pixelExact && share < full) notes.push('stored at ' + Math.round(100 * share / full) + ' % size: memory budget');
    // 3. Encode every different tile once.
    f.used = false; f.first = true;                 // a new pass: nothing to compare the first frame with
    const tr = new Tracker(f, TOLERANCE[level]), etc = [], err = [], seen = [], home = [], map = new Int32Array(frames * f.cols * f.rows);
    yield* each(D, buf, function* (px, delay, i) {
        const k = keepAt.get(i), at = 0.3 + 0.6 * (i / n);
        yield at;
        if (k === undefined) return;
        f.take(px);
        let c = 0;
        for (let ty = 0; ty < f.rows; ty++) for (let tx = 0; tx < f.cols; tx++) {
            let fresh = -1;
            const still = f.same(tx, ty), id = tr.put(tx, ty, !still && f.empty(tx, ty), (d) => { fresh = d; }, still);
            map[(k * f.rows + ty) * f.cols + tx] = id;
            if (id >= 0) seen[id] = (seen[id] || 0) + 1;
            if (fresh < 0) continue;
            const out = Buffer.alloc(S * S);
            let e = 0;
            for (let y = 0, p = 0; y < S; y += 4) for (let x = 0; x < S; x += 4, p += 16) e += encodeBlock(f.px, f.pw, tx * f.T + x, ty * f.T + y, out, p, f.G ? 0.15 : 0);
            etc[fresh] = out; err[fresh] = e; home[fresh] = [k, tx, ty];
            if (++c % (S > 16 ? 1 : 4) === 0) yield at;
        }
    });
    // 4. The rest of the budget: lossless copies of the tiles whose error would be seen longest.
    const stored = etc.length, spare = Math.min(budget * (opts.exactShare || 0), soft - stored * S * S - idx.w * idx.h * 8 - 65536);
    const perRow = Math.floor(PAGE_W / S), room = Math.max(0, Math.min(Math.floor(spare / (S * S * 8)), perRow * Math.floor(PAGE_H / S)));
    const order = [];
    for (let i = 0; i < stored; i++) if (seen[i] === frames && err[i] > 0) order.push(i);     // only tiles that never change: no visible switch between the two formats
    order.sort((a, b) => err[b] * seen[b] - err[a] * seen[a]);
    const slot = new Int32Array(stored).fill(-1), chosen = order.slice(0, room), byFrame = new Map();
    let exact = null;
    if (chosen.length) {
        const cols = Math.min(perRow, chosen.length), eh = Math.ceil(chosen.length / cols) * S, ew = cols * S;
        exact = { w: ew, h: eh, data: Buffer.alloc(ew * eh * 4), cols };
        chosen.forEach((id, i) => { slot[id] = -2 - i; const o = home[id]; if (!byFrame.has(o[0])) byFrame.set(o[0], []); byFrame.get(o[0]).push([i, o[1], o[2]]); });
        yield* each(D, buf, function* (px, delay, i) {
            const l = byFrame.get(keepAt.get(i));
            yield 0.9 + 0.08 * (i / n);
            if (!l) return;
            f.take(px);
            l.forEach((q) => { for (let y = 0; y < S; y++) { const s = ((q[2] * f.T + y) * f.pw + q[1] * f.T) * 4, d = ((Math.floor(q[0] / cols) * S + y) * ew + (q[0] % cols) * S) * 4; f.px.copy(exact.data, d, s, s + S * 4); } });
        });
    }
    // 5. Pack the ETC2 tiles into atlases, write the index texture.
    let next = 0;
    for (let i = 0; i < stored; i++) if (slot[i] === -1) slot[i] = next++;
    const perCol = Math.floor(PAGE_H / S), perPage = perRow * perCol, pages = [];
    for (let left = next; left > 0; left -= perPage) { const rows = Math.ceil(Math.min(left, perPage) / perRow); pages.push({ w: PAGE_W, h: rows * S, data: Buffer.alloc(PAGE_W * rows * S) }); }
    const BW = S / 4;
    for (let i = 0; i < stored; i++) {
        const s = slot[i]; if (s < 0) continue;
        const pg = pages[Math.floor(s / perPage)], q = s % perPage, bx = (q % perRow) * BW, by = Math.floor(q / perRow) * BW, line = PAGE_W / 4 * 16;
        for (let y = 0; y < BW; y++) etc[i].copy(pg.data, (by + y) * line + bx * 16, y * BW * 16, (y + 1) * BW * 16);
    }
    const index = Buffer.alloc(idx.w * idx.h * 4);
    for (let i = 0; i < index.length; i += 4) index[i + 3] = 255;
    for (let fr = 0; fr < frames; fr++) for (let ty = 0; ty < f.rows; ty++) for (let tx = 0; tx < f.cols; tx++) {
        const id = map[(fr * f.rows + ty) * f.cols + tx]; if (id < 0) continue;
        const o = ((Math.floor(fr / idx.per) * f.rows + ty) * idx.w + (fr % idx.per) * f.cols + tx) * 4, s = slot[id];
        if (s >= 0) { const q = s % perPage; index[o] = q % perRow; index[o + 1] = Math.floor(q / perRow); index[o + 2] = Math.floor(s / perPage) + 1; }
        else { const q = -2 - s; index[o] = q % exact.cols; index[o + 1] = Math.floor(q / exact.cols); index[o + 2] = pages.length + 1; }
    }
    const kept = [];
    use.forEach((v, i) => { let d = 0; for (let j = v; j < (i + 1 < use.length ? use[i + 1] : n); j++) d += delays[j]; kept.push(Math.max(10, d)); });
    const memory = pages.reduce((a, p) => a + p.data.length, 0) + (exact ? exact.data.length * 2 : 0) + index.length * 2;
    return {
        meta: { format: FORMAT, kind: 'tiles', width: plan.w, height: plan.h, showW: Math.round(box.w * show), showH: Math.round(box.h * show),
            tile: f.T, gutter: f.G, size: S, cols: f.cols, rows: f.rows, per: idx.per, indexW: idx.w, indexH: idx.h,
            pages: pages.map((p) => [p.w, p.h]), exact: exact ? [exact.w, exact.h] : null, frames, sourceFrames: n, delays: kept,
            duration: kept.reduce((a, b) => a + b, 0), source: { width: W, height: H, cropW: box.w, cropH: box.h, type: D === Png ? 'PNG' : 'GIF', alpha: !binary },
            memory, tiles: stored, tilesTotal: frames * f.cols * f.rows, exactTiles: chosen.length, sameFrames: plan.same,
            move: Math.round(plan.move * 10) / 10, sharp: pixelArt, tolerance: TOLERANCE[level], budget, notes, buildMs: Date.now() - t0 },
        buffers: { index, pages: pages.map((p) => p.data), exact: exact ? exact.data : null },
    };
}

/** One file: magic, length of the JSON, JSON, data. */
function serialize(r) {
    const head = Buffer.from(JSON.stringify(r.meta), 'utf8'), pre = Buffer.alloc(12);
    pre.write('CCANIM' + ('0' + FORMAT).slice(-2), 0, 'ascii'); pre.writeUInt32LE(head.length, 8);
    return Buffer.concat([pre, head, r.buffers.index].concat(r.buffers.pages, r.buffers.exact ? [r.buffers.exact] : []));
}
function parse(buf) {
    if (buf.length < 12 || buf.toString('ascii', 0, 8) !== 'CCANIM' + ('0' + FORMAT).slice(-2)) throw new Error('not a prepared animation');
    let p = 12 + buf.readUInt32LE(8);
    const meta = JSON.parse(buf.toString('utf8', 12, p)), cut = (n) => { const b = buf.slice(p, p + n); if (b.length !== n) throw new Error('prepared animation is cut off'); p += n; return b; };
    const index = cut(meta.indexW * meta.indexH * 4), pages = meta.pages.map((g) => cut(g[0] * g[1])), exact = meta.exact ? cut(meta.exact[0] * meta.exact[1] * 4) : null;
    return { meta, buffers: { index, pages, exact } };
}
module.exports = { build, serialize, parse, decoderOf, FORMAT, PAGE_W, PAGE_H, MAX_PAGES, Framer };
