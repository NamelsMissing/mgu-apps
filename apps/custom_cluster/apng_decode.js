'use strict';
/**
 * PNG / APNG decoder for the centre animation (0.10.0): true colour and a full
 * 8 bit alpha channel, which GIF does not have. Same interface as
 * gif_decode.js: decodeSteps(buffer, onFrame) is a generator that pauses after
 * every frame. Colour types 0, 2, 3, 4, 6; 1-16 bit (16 reduced to 8); not
 * interlaced. Plain Node 8 (zlib only).
 */
const zlib = require('zlib');
const LIMIT = { bytes: 80 * 1024 * 1024, width: 1600, height: 1600, frames: 480 };
const SIG = '89504e470d0a1a0a';

function chunks(buf) {
    if (buf.length > LIMIT.bytes) throw new Error('PNG is too large (max 80 MB)');
    if (buf.length < 45 || buf.toString('hex', 0, 8) !== SIG) throw new Error('Not a PNG file');
    const out = [];
    for (let p = 8; p + 12 <= buf.length;) {
        const n = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8);
        if (p + 12 + n > buf.length) throw new Error('Truncated PNG');
        out.push({ type, data: buf.slice(p + 8, p + 8 + n) });
        p += 12 + n;
        if (type === 'IEND') break;
    }
    return out;
}
function header(list) {
    const h = list[0];
    if (!h || h.type !== 'IHDR' || h.data.length < 13) throw new Error('PNG without header');
    const d = h.data, info = { width: d.readUInt32BE(0), height: d.readUInt32BE(4), depth: d[8], type: d[9], interlace: d[12] };
    if (!info.width || !info.height || info.width > LIMIT.width || info.height > LIMIT.height) throw new Error('PNG must be at most ' + LIMIT.width + ' x ' + LIMIT.height + ' pixels');
    info.channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[info.type];
    if (!info.channels || [1, 2, 4, 8, 16].indexOf(info.depth) < 0) throw new Error('Unsupported PNG colour type');
    if (info.interlace) throw new Error('Interlaced PNG is not supported');
    return info;
}
function probe(buf) {
    const list = chunks(buf), h = header(list), n = list.filter((c) => c.type === 'fcTL').length;
    if (!list.some((c) => c.type === 'IDAT')) throw new Error('PNG contains no image');
    if (n > LIMIT.frames) throw new Error('PNG has more than ' + LIMIT.frames + ' frames');
    return { width: h.width, height: h.height, frames: n || 1 };
}
/** Inflated and unfiltered scan lines -> RGBA of a w x h part. */
function pixels(parts, info, w, h, plte, trns) {
    const bits = info.channels * info.depth, row = Math.ceil(w * bits / 8), bpp = Math.max(1, bits >> 3);
    const raw = zlib.inflateSync(Buffer.concat(parts));
    if (raw.length < (row + 1) * h) throw new Error('Truncated PNG image');
    const out = Buffer.alloc(w * h * 4);
    let prev = new Uint8Array(row), cur = new Uint8Array(row);
    for (let y = 0, p = 0; y < h; y++) {
        const f = raw[p++];
        for (let x = 0; x < row; x++) {
            const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
            let v = raw[p++];
            if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
            else if (f === 4) { const e = a + b - c, pa = Math.abs(e - a), pb = Math.abs(e - b), pc = Math.abs(e - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
            cur[x] = v;
        }
        const step = info.depth === 16 ? 2 : 1, max = (1 << Math.min(8, info.depth)) - 1;
        const at = info.depth >= 8 ? (i) => cur[i * step] : (i) => (cur[(i * info.depth) >> 3] >> (8 - info.depth - (i * info.depth) % 8)) & max;
        for (let x = 0, d = y * w * 4; x < w; x++, d += 4) {
            if (info.type === 6) { out[d] = at(x * 4); out[d + 1] = at(x * 4 + 1); out[d + 2] = at(x * 4 + 2); out[d + 3] = at(x * 4 + 3); }
            else if (info.type === 2) {
                out[d] = at(x * 3); out[d + 1] = at(x * 3 + 1); out[d + 2] = at(x * 3 + 2);
                out[d + 3] = trns && trns.length >= 6 && trns[1] === out[d] && trns[3] === out[d + 1] && trns[5] === out[d + 2] ? 0 : 255;
            } else if (info.type === 3) {
                const i = at(x);
                if (!plte || i * 3 + 2 >= plte.length) throw new Error('Invalid PNG colour index');
                out[d] = plte[i * 3]; out[d + 1] = plte[i * 3 + 1]; out[d + 2] = plte[i * 3 + 2]; out[d + 3] = trns && i < trns.length ? trns[i] : 255;
            } else {
                const k = info.type === 4 ? 2 : 1, g = at(x * k), v = info.depth < 8 ? Math.round(g * 255 / max) : g;
                out[d] = out[d + 1] = out[d + 2] = v; out[d + 3] = k === 2 ? at(x * 2 + 1) : trns && trns.length >= 2 && trns[1] === g ? 0 : 255;
            }
        }
        const t = prev; prev = cur; cur = t;
    }
    return out;
}
function* decodeSteps(buf, onFrame) {
    const list = chunks(buf), info = header(list), W = info.width, H = info.height;
    let plte = null, trns = null, frames = 0, duration = 0, cur = null, first = true;
    const canvas = new Uint8Array(W * H * 4), pend = [];
    const animated = list.some((c) => c.type === 'acTL');
    function* emit() {
        const f = cur; cur = null;
        if (!f || !f.parts.length) return;
        if (frames + 1 > LIMIT.frames) throw new Error('PNG has more than ' + LIMIT.frames + ' frames');
        const px = pixels(f.parts, info, f.w, f.h, plte, trns), saved = f.dispose === 2 && frames ? canvas.slice() : null;
        for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
            const s = (y * f.w + x) * 4, d = ((f.y + y) * W + f.x + x) * 4, a = px[s + 3];
            if (!f.blend || a === 255) { canvas[d] = px[s]; canvas[d + 1] = px[s + 1]; canvas[d + 2] = px[s + 2]; canvas[d + 3] = a; }
            else if (a) {
                const b = canvas[d + 3] * (255 - a) / 255, t = a + b;
                for (let k = 0; k < 3; k++) canvas[d + k] = Math.round((px[s + k] * a + canvas[d + k] * b) / t);
                canvas[d + 3] = Math.round(t);
            }
        }
        if (onFrame) onFrame(canvas, f.delay, frames);
        frames++; duration += f.delay;
        yield frames;               // the canvas stays as shown until the caller goes on
        if (saved) canvas.set(saved);
        else if (f.dispose) for (let y = f.y; y < f.y + f.h; y++) canvas.fill(0, (y * W + f.x) * 4, (y * W + f.x + f.w) * 4);
    }
    for (let i = 1; i < list.length; i++) {
        const c = list[i];
        if (c.type === 'PLTE') plte = c.data;
        else if (c.type === 'tRNS') trns = c.data;
        else if (c.type === 'fcTL') {
            yield* emit();
            const d = c.data;
            if (d.length < 26) throw new Error('Invalid APNG frame');
            const num = d.readUInt16BE(20), den = d.readUInt16BE(22) || 100, ms = Math.round(1000 * num / den);
            cur = { w: d.readUInt32BE(4), h: d.readUInt32BE(8), x: d.readUInt32BE(12), y: d.readUInt32BE(16), delay: ms > 10 ? ms : 100, dispose: d[24], blend: d[25], parts: [] };
            if (!cur.w || !cur.h || cur.x + cur.w > W || cur.y + cur.h > H) throw new Error('Invalid APNG frame bounds');
        } else if (c.type === 'IDAT') {
            if (!cur && !animated && first) { cur = { w: W, h: H, x: 0, y: 0, delay: 100, dispose: 0, blend: 0, parts: [] }; first = false; }
            if (cur) cur.parts.push(c.data);            // a default image before the first fcTL is not a frame
        } else if (c.type === 'fdAT' && cur) cur.parts.push(c.data.slice(4));
        else if (c.type === 'IEND') break;
    }
    yield* emit();
    if (!frames) throw new Error('PNG contains no image');
    return { width: W, height: H, frames, duration };
}
function decode(buf, onFrame) {
    const g = decodeSteps(buf, onFrame);
    let r = g.next();
    while (!r.done) r = g.next();
    return r.value;
}
module.exports = { decode, decodeSteps, probe, LIMIT, isPng: (b) => b.length > 8 && b.toString('hex', 0, 8) === SIG };
