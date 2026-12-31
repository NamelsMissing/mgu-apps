'use strict';
// Small GIF and APNG writers and test figures for custom_cluster_tiles.test.js.
const zlib = require('zlib');
/** GIF89a from palette frames: { px (indices), x, y, w, h, delay, disposal, transparent, palette (local) }. */
function gif(width, height, palette, frames, interlaced) {
    const out = [Buffer.from('GIF89a')], u16 = (v) => Buffer.from([v & 255, v >> 8]);
    const pal = (p) => { let n = 1; while (2 << n < p.length) n++; const b = Buffer.alloc(3 * (2 << n)); p.forEach((c, i) => { b[i * 3] = c[0]; b[i * 3 + 1] = c[1]; b[i * 3 + 2] = c[2]; }); return { n, b }; };
    const g = palette ? pal(palette) : null;
    out.push(u16(width), u16(height), Buffer.from([g ? 0x80 | g.n : 0, 0, 0])); if (g) out.push(g.b);
    frames.forEach((f) => {
        const t = f.transparent === undefined ? -1 : f.transparent, l = f.palette ? pal(f.palette) : null, n = (l || g).n;
        out.push(Buffer.from([0x21, 0xf9, 4, ((f.disposal || 0) << 2) | (t >= 0 ? 1 : 0)]), u16(f.delay || 4), Buffer.from([t >= 0 ? t : 0, 0]));
        out.push(Buffer.from([0x2c]), u16(f.x || 0), u16(f.y || 0), u16(f.w || width), u16(f.h || height), Buffer.from([(l ? 0x80 | l.n : 0) | (interlaced ? 64 : 0)])); if (l) out.push(l.b);
        out.push(Buffer.from([n + 1]), lzw(f.px, n + 1), Buffer.from([0]));
    });
    out.push(Buffer.from([0x3b]));
    return Buffer.concat(out);
}
function lzw(px, min) {
    const bytes = [], clear = 1 << min; let acc = 0, bits = 0, size = min + 1, next = clear + 2, dict = new Map();
    const put = (c) => { acc |= c << bits; bits += size; while (bits >= 8) { bytes.push(acc & 255); acc >>>= 8; bits -= 8; } };
    put(clear); let cur = px[0];
    for (let i = 1; i < px.length; i++) {
        const k = cur * 256 + px[i], v = dict.get(k);
        if (v !== undefined) { cur = v; continue; }
        put(cur); dict.set(k, next++);
        if (next - 1 === 1 << size && size < 12) size++;
        if (next >= 4095) { put(clear); dict = new Map(); next = clear + 2; size = min + 1; }
        cur = px[i];
    }
    put(cur); put(clear + 1); if (bits) bytes.push(acc & 255);
    const out = []; for (let i = 0; i < bytes.length; i += 255) { const s = bytes.slice(i, i + 255); out.push(Buffer.from([s.length]), Buffer.from(s)); }
    return Buffer.concat(out);
}
/** RGBA8 APNG, every frame whole. */
function apng(w, h, frames, delay) {
    const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
    const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]); let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); const l = Buffer.alloc(4), e = Buffer.alloc(4); l.writeUInt32BE(d.length, 0); e.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0); return Buffer.concat([l, b, e]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    const actl = Buffer.alloc(8); actl.writeUInt32BE(frames.length, 0);
    const out = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('acTL', actl)]; let seq = 0;
    frames.forEach((px, i) => {
        const f = Buffer.alloc(26); f.writeUInt32BE(seq++, 0); f.writeUInt32BE(w, 4); f.writeUInt32BE(h, 8); f.writeUInt16BE(delay || 40, 20); f.writeUInt16BE(1000, 22);
        const raw = Buffer.alloc((w * 4 + 1) * h); for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
        const z = zlib.deflateSync(raw, { level: 1 });
        out.push(chunk('fcTL', f)); if (!i) out.push(chunk('IDAT', z)); else { const s = Buffer.alloc(4); s.writeUInt32BE(seq++, 0); out.push(chunk('fdAT', Buffer.concat([s, z]))); }
    });
    out.push(chunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(out);
}
const PAL = [[0, 0, 0], [240, 190, 150], [60, 30, 20], [230, 190, 90], [235, 230, 220], [40, 90, 200], [150, 40, 50], [255, 255, 255]];
/** A figure with a still head and body and a hem that rises with t (0..1); palette indices, 0 = clear. */
function figure(w, h, t) {
    const px = new Uint8Array(w * h), hem = Math.round(h * (0.85 - 0.45 * t)), cx = w / 2;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const dx = (x - cx) / w, dy = y / h, i = y * w + x, r = Math.hypot(dx * 1.6, dy - 0.17);
        if (r < 0.15) px[i] = r > 0.14 ? 2 : dy < 0.12 ? 3 : 1;
        else if (dy > 0.3) {
            const half = 0.36 - 0.1 * Math.sin((dy - 0.3) * 4);
            if (Math.abs(dx) < half) px[i] = Math.abs(dx) > half - 0.01 ? 2 : y < hem ? ((x + (y - hem)) % 24 < 2 ? 2 : 4) : y < hem + 4 ? 2 : 1;
        }
    }
    return px;
}
function rgba(px, pal) { const b = Buffer.alloc(px.length * 4); px.forEach((v, i) => { if (!v) return; const c = (pal || PAL)[v]; b[i * 4] = c[0]; b[i * 4 + 1] = c[1]; b[i * 4 + 2] = c[2]; b[i * 4 + 3] = 255; }); return b; }
/** n frames of the figure as a GIF. */
function figureGif(w, h, n) { const f = []; for (let i = 0; i < n; i++) f.push({ px: figure(w, h, n > 1 ? i / (n - 1) : 0), transparent: 0, disposal: 2 }); return gif(w, h, PAL, f); }
module.exports = { gif, apng, figure, figureGif, rgba, PAL };
