'use strict';
// Biquad coefficients: RBJ / W3C Audio EQ Cookbook (peaking, low shelf, high shelf).
// https://www.w3.org/TR/audio-eq-cookbook/
// Default layout: 15 bands on the ISO 266 2/3-octave grid, every band freely tunable.
const FREQUENCIES = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000];
const TYPES = ['peak', 'lowshelf', 'highshelf'];
const MAX_BANDS = 16;
const LEGACY_FREQUENCIES = [100, 200, 500, 1000, 2000, 5000, 10000];
const clone = (v) => JSON.parse(JSON.stringify(v));
const finite = (n) => typeof n === 'number' && isFinite(n);
function defaults() {
    return { enabled: false, preampDb: 0, autoHeadroom: true,
        bands: FREQUENCIES.map((frequencyHz) => ({ frequencyHz, gainDb: 0, q: 1.4, type: 'peak' })) };
}
function validate(v) {
    if (!v || typeof v.enabled !== 'boolean' || typeof v.autoHeadroom !== 'boolean'
        || !finite(v.preampDb) || v.preampDb < -24 || v.preampDb > 0 || !Array.isArray(v.bands)
        || v.bands.length < 1 || v.bands.length > MAX_BANDS) throw new Error('Invalid DSP configuration');
    return { enabled: v.enabled, preampDb: v.preampDb, autoHeadroom: v.autoHeadroom, bands: v.bands.map((b) => {
        // Configurations written before 0.3.0 have no type: they are peaking filters.
        const type = b && b.type === undefined ? 'peak' : b && b.type;
        if (!b || TYPES.indexOf(type) < 0 || !finite(b.frequencyHz) || b.frequencyHz < 20 || b.frequencyHz > 20000
            || !finite(b.gainDb) || b.gainDb < -12 || b.gainDb > 12 || !finite(b.q) || b.q < 0.3
            || b.q > (type === 'peak' ? 10 : 2)) throw new Error('Invalid DSP band');
        return { frequencyHz: b.frequencyHz, gainDb: b.gainDb, q: b.q, type };
    }) };
}
// Seven-band configurations (service and app before 0.3.0) move onto the 15-band
// grid: every old band keeps frequency, gain and Q and replaces the nearest free
// default band, so the sound stays the same and the new bands start neutral.
function migrate(v) {
    const old = validate(v);
    if (old.bands.length !== 7) return old;
    const next = defaults(), used = {};
    next.enabled = old.enabled; next.preampDb = old.preampDb; next.autoHeadroom = old.autoHeadroom;
    old.bands.forEach((b) => {
        let best = -1;
        next.bands.forEach((d, i) => {
            if (used[i]) return;
            if (best < 0 || Math.abs(Math.log(d.frequencyHz / b.frequencyHz)) < Math.abs(Math.log(next.bands[best].frequencyHz / b.frequencyHz))) best = i;
        });
        used[best] = true; next.bands[best] = { frequencyHz: b.frequencyHz, gainDb: b.gainDb, q: b.q, type: 'peak' };
    });
    next.bands.sort((a, b) => a.frequencyHz - b.frequencyHz);
    return validate(next);
}
function coefficients(rate, band) {
    const type = band.type || 'peak', hz = band.frequencyHz, gain = band.gainDb, q = band.q;
    if (!finite(rate) || rate < 44100 || rate > 192000 || !finite(hz) || hz <= 0 || hz >= rate / 2
        || !finite(gain) || !finite(q) || q <= 0 || TYPES.indexOf(type) < 0) throw new Error('Invalid filter parameters');
    const w = 2 * Math.PI * hz / rate, A = Math.pow(10, gain / 40), cw = Math.cos(w), alpha = Math.sin(w) / (2 * q);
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
function peaking(rate, hz, gain, q) { return coefficients(rate, { frequencyHz: hz, gainDb: gain, q, type: 'peak' }); }
function magnitude(c, rate, hz) {
    const w = 2 * Math.PI * hz / rate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    return Math.sqrt((Math.pow(c.b0 + c.b1 * c1 + c.b2 * c2, 2) + Math.pow(c.b1 * s1 + c.b2 * s2, 2))
        / (Math.pow(1 + c.a1 * c1 + c.a2 * c2, 2) + Math.pow(c.a1 * s1 + c.a2 * s2, 2)));
}
// Steady-state response of the whole cascade in dB (without preamp/headroom).
function response(v, rate, hz) {
    return v.bands.reduce((db, b) => b.gainDb ? db + 20 * Math.log10(magnitude(coefficients(rate, b), rate, hz)) : db, 0);
}
// Auto headroom removes the highest boost of the actual curve (121 log points
// 20 Hz .. 20 kHz plus every band centre at 48 kHz). The C filter
// (experiments/carplay_alsa/eq_dsp.c) computes the identical value. Sample
// saturation below still bounds transient peaks; it is counted, not hidden.
function headroom(v) {
    if (!v.autoHeadroom) return v.preampDb;
    let peak = 0;
    for (let i = 0; i <= 120; i++) peak = Math.max(peak, response(v, 48000, 20 * Math.pow(1000, i / 120)));
    v.bands.forEach((b) => { peak = Math.max(peak, response(v, 48000, b.frequencyHz)); });
    return v.preampDb - Math.round(peak * 100) / 100;
}
class Bank {
    constructor(config, rate, channels) {
        this.config = config; this.enabled = config.enabled; this.gain = Math.pow(10, headroom(config) / 20);
        this.coefficients = config.bands.map((b) => coefficients(rate, b)); this.count = this.coefficients.length;
        this.z1 = new Float64Array(channels * this.count); this.z2 = new Float64Array(channels * this.count);
    }
    sample(x, channel) {
        if (!this.enabled) return x;
        x *= this.gain;
        for (let i = 0; i < this.count; i++) {
            const k = channel * this.count + i, c = this.coefficients[i];
            const y = c.b0 * x + this.z1[k];
            this.z1[k] = c.b1 * x - c.a1 * y + this.z2[k];
            this.z2[k] = c.b2 * x - c.a2 * y;
            // Suppress denormals during long silence on low-power x86 CPUs.
            if (Math.abs(this.z1[k]) < 1e-30) this.z1[k] = 0;
            if (Math.abs(this.z2[k]) < 1e-30) this.z2[k] = 0;
            x = y;
        }
        return x;
    }
}
class Processor {
    constructor(rate, channels, config) {
        if ([44100, 48000, 88200, 96000].indexOf(rate) < 0 || [1, 2].indexOf(channels) < 0) throw new Error('Unsupported PCM format');
        this.rate = rate; this.channels = channels; this.current = new Bank(validate(config || defaults()), rate, channels);
        this.previous = null; this.queued = null; this.fade = 0; this.fadeFrames = Math.round(rate * 0.025);
        this.history = new Float64Array(2048 * channels); this.historyFrames = 0; this.historyPos = 0;
        this.frames = 0; this.filteredFrames = 0; this.clipped = 0; this.peakIn = 0; this.peakOut = 0;
    }
    configure(config) {
        const next = validate(config);
        if (this.previous) { this.queued = next; return; }
        this.beginTransition(next);
    }
    beginTransition(config) {
        const next = new Bank(config, this.rate, this.channels);
        // Warm the new filters with the actual recent input before a 25 ms crossfade.
        const used = Math.min(2048, this.historyFrames), start = (this.historyPos - used + 2048) % 2048;
        for (let i = 0; i < used; i++) for (let ch = 0; ch < this.channels; ch++) next.sample(this.history[((start + i) % 2048) * this.channels + ch], ch);
        this.previous = this.current; this.current = next; this.fade = this.fadeFrames;
    }
    process(input) {
        if (!Buffer.isBuffer(input) || input.length % (this.channels * 2) || input.length > 16384) throw new Error('Unaligned or oversized PCM block');
        const output = Buffer.allocUnsafe(input.length), frames = input.length / (this.channels * 2);
        for (let frame = 0; frame < frames; frame++) {
            if (this.current.enabled || (this.previous && this.previous.enabled)) this.filteredFrames++;
            const mix = this.previous ? 1 - this.fade / this.fadeFrames : 1;
            for (let ch = 0; ch < this.channels; ch++) {
                const offset = (frame * this.channels + ch) * 2, x = input.readInt16LE(offset) / 32768;
                this.history[this.historyPos * this.channels + ch] = x;
                let y = this.current.sample(x, ch);
                if (this.previous) y = (1 - mix) * this.previous.sample(x, ch) + mix * y;
                this.peakIn = Math.max(this.peakIn, Math.abs(x));
                if (!isFinite(y)) throw new Error('Non-finite DSP output');
                let raw = Math.round(y * 32768);
                if (raw > 32767 || raw < -32768) { this.clipped++; raw = Math.max(-32768, Math.min(32767, raw)); }
                this.peakOut = Math.max(this.peakOut, Math.abs(raw / 32768));
                output.writeInt16LE(raw, offset);
            }
            this.historyPos = (this.historyPos + 1) % 2048; this.historyFrames++;
            if (this.previous && --this.fade <= 0) {
                this.previous = null;
                if (this.queued) {
                    const config = this.queued; this.queued = null;
                    this.beginTransition(config);
                }
            }
        }
        this.frames += frames; return output;
    }
    stats() { return { sampleRate: this.rate, channels: this.channels, format: 's16le', frames: this.frames, filteredFrames: this.filteredFrames, clippedSamples: this.clipped,
        peakIn: this.peakIn, peakOut: this.peakOut, enabled: this.current.enabled, effectivePreampDb: headroom(this.current.config) }; }
}
module.exports = { FREQUENCIES, LEGACY_FREQUENCIES, TYPES, MAX_BANDS, clone, defaults, validate, migrate, coefficients, peaking, magnitude, response, headroom, Processor };
