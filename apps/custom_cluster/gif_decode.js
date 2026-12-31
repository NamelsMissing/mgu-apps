'use strict';
/**
 * GIF87a/GIF89a decoder for the KOMBI centre animation (0.9.0).
 *
 * Based on GIF Home's decoder (apps/gif_home/gif.js, same repository), with
 * three changes for the cluster:
 *   - frames are handed to a callback one at a time instead of being kept,
 *     so a portrait GIF with many frames does not fill the head unit's RAM;
 *   - disposal 2 clears to transparent (what browsers do), so a figure on a
 *     transparent background stays free-standing over the black KOMBI;
 *   - portrait and square GIFs up to 800 x 800 are accepted.
 * Plain Node 8, no native modules.
 */
// 0.10.0: file size and frame count are our own limits (decode time), not the car's.
const LIMIT = { bytes: 40 * 1024 * 1024, width: 800, height: 800, frames: 480 };

function decodeLzw(data, minBits, count) {
    if (minBits < 2 || minBits > 8) throw new Error('Invalid GIF LZW code size');
    const clear = 1 << minBits, end = clear + 1;
    const prefix = new Uint16Array(4096), suffix = new Uint8Array(4096), stack = new Uint8Array(4097);
    const out = new Uint8Array(count);
    let size = minBits + 1, next = end + 1, previous = -1, first = 0;
    let bit = 0, pos = 0;
    while (bit + size <= data.length * 8) {
        const offset = bit >> 3;
        const word = data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16);
        const input = (word >> (bit & 7)) & ((1 << size) - 1);
        bit += size;
        if (input === clear) { size = minBits + 1; next = end + 1; previous = -1; continue; }
        if (input === end) break;
        if (previous === -1) {
            if (input >= clear) throw new Error('Invalid GIF LZW stream');
            if (pos < count) out[pos++] = input;
            previous = input; first = input;
            continue;
        }
        let code = input, sp = 0;
        if (code >= next) {
            if (code > next) throw new Error('Invalid GIF LZW code');
            stack[sp++] = first;
            code = previous;
        }
        while (code >= clear) {
            if (sp >= 4096) throw new Error('Invalid GIF LZW chain');
            stack[sp++] = suffix[code];
            code = prefix[code];
        }
        first = code;
        stack[sp++] = code;
        while (sp && pos < count) out[pos++] = stack[--sp];
        if (next < 4096) {
            prefix[next] = previous;
            suffix[next] = first;
            next++;
            if (next === (1 << size) && size < 12) size++;
        }
        previous = input;
    }
    // A short last frame is common in the wild; the missing pixels stay index 0.
    return out;
}

/** decodeSteps() run to its end in one go. */
function decode(buf, onFrame) {
    const g = decodeSteps(buf, onFrame);
    let r = g.next();
    while (!r.done) r = g.next();
    return r.value;
}
/** Structure check without decompressing: { width, height, frames }; throws on a broken file. */
function probe(buf) {
    if (buf.length > LIMIT.bytes) throw new Error('GIF is too large (max 40 MB)');
    if (buf.length < 13 || !/^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) throw new Error('Not a GIF87a/GIF89a file');
    const width = buf.readUInt16LE(6), height = buf.readUInt16LE(8);
    if (!width || !height || width > LIMIT.width || height > LIMIT.height) throw new Error('GIF must be at most ' + LIMIT.width + ' x ' + LIMIT.height + ' pixels');
    let p = 13 + (buf[10] & 128 ? 3 * (2 << (buf[10] & 7)) : 0), frames = 0;
    const skip = () => { while (p < buf.length && buf[p]) p += buf[p] + 1; p++; };
    while (p < buf.length && buf[p] !== 0x3b) {
        if (buf[p] === 0x21) { p += 2; skip(); }
        else if (buf[p] === 0x2c) { const f = buf[p + 9]; p += 10 + (f & 128 ? 3 * (2 << (f & 7)) : 0) + 1; skip(); if (p <= buf.length) frames++; }
        else throw new Error('Unexpected GIF block');
    }
    if (!frames) throw new Error('GIF contains no image');
    return { width, height, frames };
}

/**
 * decode(buffer, onFrame) -> { width, height, frames, duration }
 * onFrame(rgba Uint8Array (width*height*4, reused between calls), delayMs, index)
 */
// The same as a generator that pauses after every frame, for work in small slices.
function* decodeSteps(buf, onFrame) {
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
    if (buf.length > LIMIT.bytes) throw new Error('GIF is too large (max 40 MB)');
    if (buf.length < 13 || !/^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) throw new Error('Not a GIF87a/GIF89a file');
    let p = 6;
    const u8 = () => { if (p >= buf.length) throw new Error('Truncated GIF'); return buf[p++]; };
    const u16 = () => u8() | (u8() << 8);
    function block(collect) {
        const start = p;
        let len, total = 0;
        while ((len = u8()) !== 0) {
            if (p + len > buf.length) throw new Error('Truncated GIF sub-block');
            p += len; total += len;
        }
        if (!collect) return null;
        const out = Buffer.alloc(total + 3);    // +3: the LZW reader looks two bytes ahead
        let offset = start, written = 0;
        while ((len = buf[offset++]) !== 0) {
            buf.copy(out, written, offset, offset + len);
            offset += len; written += len;
        }
        return out.slice(0, total + 3);
    }
    function palette(n) {
        if (p + n * 3 > buf.length) throw new Error('Truncated GIF colour table');
        const value = buf.slice(p, p + n * 3); p += n * 3; return value;
    }
    const width = u16(), height = u16(), packed = u8();
    u8(); u8(); // background index (cleared to transparent instead), pixel aspect ratio
    if (!width || !height || width > LIMIT.width || height > LIMIT.height)
        throw new Error('GIF must be at most ' + LIMIT.width + ' x ' + LIMIT.height + ' pixels');
    const globalColors = packed & 128 ? palette(1 << ((packed & 7) + 1)) : null;
    const rgba = new Uint8Array(width * height * 4);
    let gce = { disposal: 0, transparent: -1, delay: 100 };
    let frames = 0, duration = 0;
    for (;;) {
        if (p >= buf.length) break;           // missing trailer: keep what was decoded
        const kind = u8();
        if (kind === 0x3b) break;
        if (kind === 0x21) {
            const label = u8();
            if (label === 0xf9) {
                if (u8() !== 4) throw new Error('Invalid GIF graphic-control block');
                const flags = u8(), hundredths = u16(), transparentIndex = u8();
                if (u8() !== 0) throw new Error('Invalid GIF graphic-control terminator');
                // Browsers play 0 and 1 hundredths as 100 ms.
                gce = { disposal: (flags >> 2) & 7, transparent: (flags & 1) ? transparentIndex : -1,
                    delay: hundredths > 1 ? hundredths * 10 : 100 };
            } else block();
            continue;
        }
        if (kind !== 0x2c) throw new Error('Unexpected GIF block');
        const left = u16(), top = u16(), w = u16(), h = u16(), flags = u8();
        if (!w || !h || left + w > width || top + h > height) throw new Error('Invalid GIF frame bounds');
        const colors = flags & 128 ? palette(1 << ((flags & 7) + 1)) : globalColors;
        if (!colors) throw new Error('Missing GIF colour table');
        if (frames + 1 > LIMIT.frames) throw new Error('GIF has more than ' + LIMIT.frames + ' frames');
        const minBits = u8(), indices = decodeLzw(block(true), minBits, w * h);
        const saved = gce.disposal === 3 ? rgba.slice() : null;
        const rows = [];
        if (flags & 64) {
            [[0, 8], [4, 8], [2, 4], [1, 2]].forEach((pass) => {
                for (let y = pass[0]; y < h; y += pass[1]) rows.push(y);
            });
        } else for (let y = 0; y < h; y++) rows.push(y);
        for (let sy = 0; sy < h; sy++) {
            const dstRow = ((top + rows[sy]) * width + left) * 4;
            for (let x = 0; x < w; x++) {
                const idx = indices[sy * w + x];
                if (idx === gce.transparent) continue;
                const ci = idx * 3, di = dstRow + x * 4;
                if (ci + 2 >= colors.length) continue;   // out-of-table index: leave the pixel
                rgba[di] = colors[ci]; rgba[di + 1] = colors[ci + 1]; rgba[di + 2] = colors[ci + 2]; rgba[di + 3] = 255;
            }
        }
        if (onFrame) onFrame(rgba, gce.delay, frames);
        frames++;
        duration += gce.delay;
        yield frames;               // the canvas stays as shown until the caller goes on
        if (gce.disposal === 2) {
            for (let y = top; y < top + h; y++) rgba.fill(0, (y * width + left) * 4, (y * width + left + w) * 4);
        } else if (gce.disposal === 3 && saved) rgba.set(saved);
        gce = { disposal: 0, transparent: -1, delay: 100 };
    }
    if (!frames) throw new Error('GIF contains no image');
    return { width, height, frames, duration };
}

module.exports = { decode, decodeSteps, probe, LIMIT };
