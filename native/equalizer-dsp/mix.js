'use strict';
/*
 * Engine mix ring writer (DSP service side).
 *
 * An app (Active Sound) streams S16LE 48 kHz stereo over mix.sock; the service
 * writes it into a world-readable ring in tmpfs that the CarPlay filter
 * (libmgu_cp_live.so, mix_ring.c) maps read-only and adds to the CarPlay music.
 * Layout: experiments/carplay_alsa/mix_ring.h.
 *
 * The app paces its writes by the clock (a little ahead of real time); the
 * filter reads a fixed lag behind the write position. When the app stops, the
 * heartbeat goes stale and the filter fades the engine out within one block.
 */
const fs = require('fs');
const path = require('path');

const FILE_NAME = 'engine-mix.ring';
const MAGIC = 'MGASDRG1';
const HEADER = 4096;
const RATE = 48000;
const CHANNELS = 2;
const CAPACITY = 32768;            // frames, 683 ms (the filter reads 128 ms behind and resyncs beyond 3/4)
const MAX_BLOCK = 16384;           // bytes per framed block

function monoMs() {
    // process.hrtime() is CLOCK_MONOTONIC on Linux, the clock the filter compares against
    const t = process.hrtime();
    return t[0] * 1000 + Math.floor(t[1] / 1e6);
}
function u64(buf, at, v) { buf.writeUInt32LE(v % 4294967296, at); buf.writeUInt32LE(Math.floor(v / 4294967296), at + 4); }

class MixRing {
    constructor(dir, opts) {
        this.file = path.join(dir, FILE_NAME);
        this.capacity = (opts && opts.capacity) || CAPACITY;
        this.clock = (opts && opts.clock) || monoMs;
        this.fd = null; this.wp = 0; this.gain = 32768; this.error = '';
    }
    open() {
        if (this.fd !== null) return;
        const size = HEADER + this.capacity * CHANNELS * 2;
        // Reuse an existing ring (same inode keeps the CarPlay mapping valid), else create it.
        let fd;
        try { fd = fs.openSync(this.file, 'r+'); if (fs.fstatSync(fd).size !== size) { fs.closeSync(fd); fd = null; } } catch (_) { fd = null; }
        if (fd === null) {
            const tmp = this.file + '.tmp';
            const t = fs.openSync(tmp, 'w', 0o644);
            try { fs.ftruncateSync(t, size); } finally { fs.closeSync(t); }
            fs.chmodSync(tmp, 0o644); fs.renameSync(tmp, this.file);
            fd = fs.openSync(this.file, 'r+');
        }
        this.fd = fd;
        const h = Buffer.alloc(32);
        h.write(MAGIC, 0, 'ascii');
        h.writeUInt32LE(1, 8); h.writeUInt32LE(RATE, 12); h.writeUInt32LE(CHANNELS, 16);
        h.writeUInt32LE(this.capacity, 20); h.writeUInt32LE(this.gain, 24); h.writeUInt32LE(0, 28);
        fs.writeSync(fd, h, 0, h.length, 0);
        // continue after whatever an earlier service instance wrote
        const pos = Buffer.alloc(24); fs.readSync(fd, pos, 0, 24, 32);
        const a = pos.readUInt32LE(0) + pos.readUInt32LE(4) * 4294967296, b = pos.readUInt32LE(16) + pos.readUInt32LE(20) * 4294967296;
        this.wp = a === b ? a : 0;
    }
    setGain(g) {
        this.gain = Math.max(0, Math.min(32768, Math.round(g * 32768)));
        if (this.fd === null) return;
        const b = Buffer.alloc(4); b.writeUInt32LE(this.gain, 0); fs.writeSync(this.fd, b, 0, 4, 24);
    }
    /** Append interleaved S16LE stereo frames and publish the new write position. */
    write(pcm) {
        this.open();
        const frames = pcm.length / 4;
        let done = 0;
        while (done < frames) {
            const at = this.wp % this.capacity, n = Math.min(frames - done, this.capacity - at);
            fs.writeSync(this.fd, pcm, done * 4, n * 4, HEADER + at * 4);
            done += n; this.wp += n;
        }
        // A, heartbeat and B in one write; the reader trusts the position only when A == B
        const pos = Buffer.alloc(24); u64(pos, 0, this.wp); u64(pos, 8, this.clock()); u64(pos, 16, this.wp);
        fs.writeSync(this.fd, pos, 0, 24, 32);
        return frames;
    }
    close() { if (this.fd !== null) { try { fs.closeSync(this.fd); } catch (_) { /* gone */ } this.fd = null; } }
}

/**
 * mix.sock handler. Handshake: one JSON line
 *   {protocol:1, format:'s16le', sampleRate:48000, channels:2, source, gain?}
 * answered with {ok:true, protocol:1, capacity}; then blocks of [u32 LE length][PCM].
 * Only one writer at a time: a new client replaces the previous one.
 */
class MixServer {
    constructor(ring) { this.ring = ring; this.client = null; this.stats = { source: '', frames: 0, blocks: 0, lastAt: null, clients: 0, error: '' }; }
    status() { return Object.assign({ file: this.ring.file, writePos: this.ring.wp, gain: this.ring.gain / 32768, active: !!this.client }, this.stats); }
    handle(socket) {
        let pending = Buffer.alloc(0), hello = false, length = null;
        const timer = setTimeout(() => { if (!hello) socket.destroy(); }, 2000);
        socket.on('error', () => {});
        socket.on('close', () => { clearTimeout(timer); if (this.client === socket) this.client = null; });
        const fail = (e) => { this.stats.error = String(e && e.message || e); socket.destroy(); };
        socket.on('data', (chunk) => {
            if (pending.length + chunk.length > 131072) return fail('mix client too far ahead');
            pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            try {
                if (!hello) {
                    const nl = pending.indexOf(10);
                    if (nl < 0) { if (pending.length > 1024) fail('oversized handshake'); return; }
                    const h = JSON.parse(pending.slice(0, nl).toString('utf8')); pending = pending.slice(nl + 1);
                    if (h.protocol !== 1 || h.format !== 's16le' || h.sampleRate !== RATE || h.channels !== CHANNELS || typeof h.source !== 'string')
                        throw new Error('invalid mix handshake (s16le, 48000 Hz, 2 channels)');
                    this.ring.open();
                    if (typeof h.gain === 'number' && isFinite(h.gain)) this.ring.setGain(h.gain);
                    if (this.client && this.client !== socket) this.client.destroy();
                    this.client = socket; hello = true; clearTimeout(timer);
                    this.stats.source = h.source.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 64); this.stats.clients++; this.stats.error = '';
                    socket.write(JSON.stringify({ ok: true, protocol: 1, capacity: this.ring.capacity, rate: RATE }) + '\n');
                }
                for (;;) {
                    if (length === null) { if (pending.length < 4) return; length = pending.readUInt32LE(0); pending = pending.slice(4); }
                    if (length < 4 || length > MAX_BLOCK || length % 4) throw new Error('invalid mix block size');
                    if (pending.length < length) return;
                    const block = pending.slice(0, length); pending = pending.slice(length); length = null;
                    if (this.client !== socket) return;
                    this.stats.frames += this.ring.write(block); this.stats.blocks++; this.stats.lastAt = Date.now();
                }
            } catch (e) { fail(e); }
        });
    }
}

module.exports = { MixRing, MixServer, FILE_NAME, MAGIC, HEADER, RATE, CHANNELS, CAPACITY, monoMs };
