'use strict';
const net = require('net');
const path = require('path');
const { Transform } = require('stream');
const RUNTIME = '/run/mgu-equalizer-dsp';
// EQ model shared with native/equalizer-dsp/core.js (tests/equalizer_client_math.test.js
// keeps both identical): 15 bands on the ISO 2/3-octave grid, up to 16 bands,
// peaking / low shelf / high shelf, auto headroom from the real curve maximum.
const FREQUENCIES = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000];
const TYPES = ['peak', 'lowshelf', 'highshelf'];
const MAX_BANDS = 16;
// Frequency steps for − / +: ISO 3 R40 preferred numbers (1/12 octave), 20 Hz .. 20 kHz.
const R40 = [10, 10.6, 11.2, 11.8, 12.5, 13.2, 14, 15, 16, 17, 18, 19, 20, 21.2, 22.4, 23.6, 25, 26.5, 28, 30,
    31.5, 33.5, 35.5, 37.5, 40, 42.5, 45, 47.5, 50, 53, 56, 60, 63, 67, 71, 75, 80, 85, 90, 95];
const FREQ_STEPS = [];
for (const decade of [1, 10, 100, 1000]) R40.forEach((v) => { const hz = Math.round(v * decade * 10) / 10; if (hz >= 20 && hz <= 20000) FREQ_STEPS.push(hz); });
function defaults() { return { enabled: false, preampDb: 0, autoHeadroom: true,
    bands: FREQUENCIES.map((frequencyHz) => ({ frequencyHz, gainDb: 0, q: 1.4, type: 'peak' })) }; }
// Seven-band configurations (before 0.3.0) keep their bands on the 15-band grid.
function migrate(v) {
    // Same key order as core.js validate(), so read-back comparisons stay exact.
    const bands = (v && v.bands || []).map((b) => ({ frequencyHz: b.frequencyHz, gainDb: b.gainDb, q: b.q, type: b.type || 'peak' }));
    if (bands.length !== 7) return Object.assign({}, v, { bands });
    const next = defaults(), used = {};
    next.enabled = v.enabled; next.preampDb = v.preampDb; next.autoHeadroom = v.autoHeadroom;
    bands.forEach((b) => {
        let best = -1;
        next.bands.forEach((d, i) => {
            if (used[i]) return;
            if (best < 0 || Math.abs(Math.log(d.frequencyHz / b.frequencyHz)) < Math.abs(Math.log(next.bands[best].frequencyHz / b.frequencyHz))) best = i;
        });
        used[best] = true; next.bands[best] = { frequencyHz: b.frequencyHz, gainDb: b.gainDb, q: b.q, type: 'peak' };
    });
    next.bands.sort((a, b) => a.frequencyHz - b.frequencyHz);
    return next;
}
function coefficients(rate, band) {
    const type = band.type || 'peak', w = 2 * Math.PI * band.frequencyHz / rate, A = Math.pow(10, band.gainDb / 40);
    const cw = Math.cos(w), alpha = Math.sin(w) / (2 * band.q);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'peak') {
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
    } else {
        const s = 2 * Math.sqrt(A) * alpha, sign = type === 'lowshelf' ? 1 : -1;
        b0 = A * ((A + 1) - sign * (A - 1) * cw + s);
        b1 = sign * 2 * A * ((A - 1) - sign * (A + 1) * cw);
        b2 = A * ((A + 1) - sign * (A - 1) * cw - s);
        a0 = (A + 1) + sign * (A - 1) * cw + s;
        a1 = -sign * 2 * ((A - 1) + sign * (A + 1) * cw);
        a2 = (A + 1) + sign * (A - 1) * cw - s;
    }
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}
function magnitude(c, rate, hz) {
    const w = 2 * Math.PI * hz / rate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    return Math.sqrt((Math.pow(c.b0 + c.b1 * c1 + c.b2 * c2, 2) + Math.pow(c.b1 * s1 + c.b2 * s2, 2))
        / (Math.pow(1 + c.a1 * c1 + c.a2 * c2, 2) + Math.pow(c.a1 * s1 + c.a2 * s2, 2)));
}
function response(v, rate, hz) {
    return v.bands.reduce((db, b) => b.gainDb ? db + 20 * Math.log10(magnitude(coefficients(rate, b), rate, hz)) : db, 0);
}
function headroom(v) {
    if (!v.autoHeadroom) return v.preampDb;
    let peak = 0;
    for (let i = 0; i <= 120; i++) peak = Math.max(peak, response(v, 48000, 20 * Math.pow(1000, i / 120)));
    v.bands.forEach((b) => { peak = Math.max(peak, response(v, 48000, b.frequencyHz)); });
    return v.preampDb - Math.round(peak * 100) / 100;
}
function request(op, opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
        const socket = net.connect(path.join(opts.runtime || RUNTIME, 'control.sock')); let buf = '', done = false;
        const finish = (e, result) => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); e ? reject(e) : resolve(result); };
        const timer = setTimeout(() => finish(new Error('DSP-Dienst antwortet nicht')), opts.timeout || 2000);
        socket.on('connect', () => socket.write(JSON.stringify(op) + '\n'));
        socket.on('error', (e) => finish(e)); socket.on('end', () => { if (!done) finish(new Error('DSP-Verbindung vorzeitig beendet')); });
        socket.on('data', (chunk) => {
            buf += chunk.toString('utf8'); if (buf.length > 65536) return finish(new Error('DSP-Antwort zu groß'));
            const nl = buf.indexOf('\n'); if (nl < 0) return;
            try { const r = JSON.parse(buf.slice(0, nl)); if (!r.ok) throw new Error(r.error || 'DSP-Fehler'); finish(null, r.data); } catch (e) { finish(e); }
        });
    });
}
class PcmFilter extends Transform {
    constructor(opts) {
        super({ highWaterMark: 16384 }); this.opts = opts || {}; this.frameBytes = 2 * (this.opts.channels || 2);
        this.socket = null; this.ready = false; this.failed = false; this.input = Buffer.alloc(0); this.rx = Buffer.alloc(0);
        this.pending = null; this.timer = null; this.closing = false; this.fallback = this.opts.onFallback || (() => {});
        this.on('error', () => this.close());
    }
    close() { this.closing = true; clearTimeout(this.timer); this.timer = null; if (this.socket) this.socket.destroy(); this.socket = null; }
    fail(error) {
        if (this.failed || this.destroyed) return;
        this.failed = true; this.close(); this.rx = Buffer.alloc(0);
        this.fallback(String(error && error.message || error));
        if (this.pending) { const p = this.pending; this.pending = null; this.push(p.raw); p.cb(); }
    }
    connect() {
        const socket = this.socket = net.connect(path.join(this.opts.runtime || RUNTIME, 'pcm.sock'));
        socket.on('connect', () => socket.write(JSON.stringify({ protocol: 1, format: 's16le', sampleRate: this.opts.sampleRate || 44100,
            channels: this.opts.channels || 2, source: this.opts.source || 'custom-app' }) + '\n'));
        socket.on('error', (e) => this.fail(e)); socket.on('close', () => { if (!this.closing && !this.failed && !this.destroyed) this.fail(new Error('DSP-Stream getrennt')); });
        socket.on('data', (chunk) => {
            if (this.failed || this.destroyed) return;
            if (!this.ready) {
                this.rx = this.rx.length ? Buffer.concat([this.rx, chunk]) : chunk;
                const nl = this.rx.indexOf(10); if (nl < 0) { if (this.rx.length > 1024) this.fail(new Error('DSP-Handshake zu groß')); return; }
                try { const h = JSON.parse(this.rx.slice(0, nl).toString('utf8')); if (!h.ok || h.protocol !== 1) throw new Error('DSP-Protokoll abgewiesen'); }
                catch (e) { this.fail(e); return; }
                this.rx = this.rx.slice(nl + 1); this.ready = true; this.send();
            } else this.rx = this.rx.length ? Buffer.concat([this.rx, chunk]) : chunk;
            if (this.rx.length < 4) return;
            const len = this.rx.readUInt32LE(0);
            if (!this.pending || len !== this.pending.raw.length || len > 16384) return this.fail(new Error('DSP-Blockgröße stimmt nicht'));
            if (this.rx.length < len + 4) return;
            if (this.rx.length !== len + 4) return this.fail(new Error('Unerwartete DSP-Zusatzdaten'));
            const out = this.rx.slice(4), p = this.pending; this.pending = null; this.rx = Buffer.alloc(0); clearTimeout(this.timer);
            this.push(out); p.cb();
        });
    }
    send() {
        if (!this.ready || !this.pending || this.pending.sent || this.failed) return;
        this.pending.sent = true; const h = Buffer.allocUnsafe(4); h.writeUInt32LE(this.pending.raw.length, 0);
        this.socket.write(Buffer.concat([h, this.pending.raw]));
    }
    block(raw, cb) {
        if (this.failed) { this.push(raw); return cb(); }
        this.pending = { raw, cb, sent: false };
        this.timer = setTimeout(() => this.fail(new Error('DSP-Block-Zeitüberschreitung')), this.opts.timeout || 600);
        if (!this.socket) this.connect(); else this.send();
    }
    _transform(chunk, encoding, callback) {
        const b = this.input.length ? Buffer.concat([this.input, chunk]) : chunk;
        const whole = b.length - b.length % this.frameBytes;
        this.input = b.slice(whole);
        let offset = 0;
        const next = () => {
            if (offset >= whole) return callback();
            const end = Math.min(whole, offset + 16384 - 16384 % this.frameBytes), raw = b.slice(offset, end); offset = end;
            this.block(raw, next);
        };
        next();
    }
    _flush(callback) {
        // Preserve even a truncated upstream tail; never invent or duplicate audio bytes.
        if (this.input.length) this.push(this.input);
        this.input = Buffer.alloc(0); this.close(); callback();
    }
    _destroy(error, callback) { this.close(); this.pending = null; callback(error); }
}
module.exports = { defaults, migrate, coefficients, magnitude, response, headroom, FREQUENCIES, FREQ_STEPS, TYPES, MAX_BANDS, request, PcmFilter, RUNTIME };
