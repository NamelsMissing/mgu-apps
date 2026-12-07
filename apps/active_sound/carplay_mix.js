'use strict';
/*
 * carplay_mix.js - Active Sound mixed into the CarPlay music stream.
 *
 * Findings in the G21 (01.12.2026): BMW's overlay/interrupt app channels play, but the
 * car mutes them while CarPlay sends audio. The Equalizer's CarPlay filter
 * (libmgu_cp_live.so, loaded into the CarPlay process at start) sits exactly where the
 * music is written, so the DSP service (mgu-equalizer-dsp >= 0.4.0) hands it a second
 * stream: this app sends engine PCM over /run/mgu-equalizer-dsp/mix.sock, the service
 * writes it into a ring in tmpfs, and the filter adds it to the music block by block.
 *
 * Needs the CarPlay switch in the Equalizer app (the filter must be loaded; the EQ itself
 * may stay flat). Only sounds while CarPlay plays music: without music there are no
 * CarPlay writes to mix into.
 */
const net = require('net');
const path = require('path');

const RATE = 48000;
const LEAD_MS = 60;          // keep the ring this far ahead of real time (filter reads 64 ms behind)
const TICK_MS = 10;
const STATUS_MS = 2000;

/*
 * Level against the music. The mix happens before the car's volume stage, so the engine
 * follows the volume knob like the music; this only sets the balance between the two.
 * The subtle character sits around -37 dBFS at idle and -24 dBFS at 2000 rpm - under CarPlay
 * music (about -14 dBFS) that was inaudible in the G21 (07.12.). Soft knee above -2 dBFS.
 */
function boost(pcm, db) {
    if (!db) return pcm;
    const g = Math.pow(10, db / 20), K = 0.8;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
        let x = pcm.readInt16LE(i) / 32768 * g;
        const a = Math.abs(x);
        if (a > K) x = (x < 0 ? -1 : 1) * (K + (1 - K) * Math.tanh((a - K) / (1 - K)));
        pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x * 32767))), i);
    }
    return pcm;
}

class CarPlayMix {
    /**
     * render(frames) -> Buffer of S16LE stereo (the live engine synth)
     * opts: { runtime, log, onState, request (dsp-client request), connect, now, gainDb() }
     */
    constructor(render, opts) {
        const o = opts || {};
        this.render = render;
        this.runtime = o.runtime || '/run/mgu-equalizer-dsp';
        this.log = o.log || console;
        this.onState = o.onState || (() => {});
        this.request = o.request || null;
        this.connect = o.connect || ((p) => net.connect(p));
        this.now = o.now || Date.now;
        this.gainDb = o.gainDb || (() => 0);
        this.run = null; this.status = 'off'; this.detail = '';
        this.stats = { sent: 0, filter: null, hook: '' };
    }
    playing() { return !!this.run; }
    state(status, detail) {
        if (status === this.status && detail === this.detail) return;
        this.status = status; this.detail = detail || '';
        this.onState({ status, detail: this.detail });
    }
    start() {
        if (this.run) return true;
        const run = this.run = { produced: 0, t0: 0, sock: null, timer: null, statusTimer: null, ready: false, buf: '' };
        this.stats.sent = 0;
        this.state('connecting', 'Connecting to the Equalizer DSP service');
        const sock = run.sock = this.connect(path.join(this.runtime, 'mix.sock'));
        sock.on('error', (e) => this.fail(run, e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
            ? 'Equalizer DSP service 0.4.0+ not running - update it in the MGU Store' : 'DSP service: ' + e.message));
        sock.on('close', () => { if (this.run === run) this.fail(run, 'DSP service closed the engine stream'); });
        sock.on('connect', () => sock.write(JSON.stringify({ protocol: 1, format: 's16le', sampleRate: RATE, channels: 2, source: 'active_sound', gain: 1 }) + '\n'));
        sock.on('data', (d) => {
            if (run.ready) return;
            run.buf += d.toString('utf8');
            const nl = run.buf.indexOf('\n'); if (nl < 0) return;
            let r; try { r = JSON.parse(run.buf.slice(0, nl)); } catch (_) { r = null; }
            if (!r || !r.ok) return this.fail(run, 'DSP service refused the engine stream');
            run.ready = true; run.t0 = this.now();
            this.pump(run);
            run.timer = setInterval(() => this.pump(run), TICK_MS);
            this.state('playing', 'Engine stream to CarPlay filter');
            this.checkHook(run);
            run.statusTimer = setInterval(() => this.checkHook(run), STATUS_MS);
        });
        return true;
    }
    /** Clock-paced: never more than LEAD_MS ahead of real time, bounded catch-up after stalls. */
    pump(run) {
        if (this.run !== run || !run.ready || run.sock.destroyed) return;
        const due = Math.floor((this.now() - run.t0 + LEAD_MS) * RATE / 1000);
        let missing = due - run.produced;
        if (missing > RATE / 5) { run.produced = due - Math.floor(RATE * LEAD_MS / 1000); missing = due - run.produced; }   // stalled: skip, don't burst
        while (missing > 0) {
            const n = Math.min(missing, 960);
            const pcm = boost(this.render(n), this.gainDb()), head = Buffer.alloc(4);
            head.writeUInt32LE(pcm.length, 0);
            run.sock.write(Buffer.concat([head, pcm]));
            run.produced += n; missing -= n; this.stats.sent += n;
        }
    }
    /** Is the CarPlay filter loaded, and does it mix? (status of the DSP service) */
    checkHook(run) {
        if (!this.request || this.run !== run) return;
        this.request({ op: 'status' }, { runtime: this.runtime, timeout: 1500 }).then((st) => {
            if (this.run !== run) return;
            const cp = st && st.carplay, f = cp && cp.filter;
            this.stats.filter = f || null;
            const hook = !cp ? 'no CarPlay support in the DSP service'
                : !cp.enabled ? 'switch on CarPlay in the Equalizer app (the EQ may stay flat)'
                : !f ? 'CarPlay runs without the filter - restart the MGU or use "Activate now" in the Equalizer app'
                : f.mix_state === undefined ? 'CarPlay filter is too old - restart the MGU after the Store update'
                : f.mix_state === 2 ? 'mixing into CarPlay music'
                : 'waiting for CarPlay music';
            this.stats.hook = hook;
            this.state('playing', hook);
        }, () => { /* keep the last state */ });
    }
    fail(run, msg) {
        if (this.run !== run) return;
        this.stop();
        this.state('error', msg);
    }
    stop() {
        const run = this.run;
        if (!run) return Promise.resolve();
        this.run = null;
        clearInterval(run.timer); clearInterval(run.statusTimer);
        try { run.sock.destroy(); } catch (_) { /* closed */ }
        this.state('off', '');
        return Promise.resolve();
    }
}

module.exports = { CarPlayMix, RATE, LEAD_MS, boost };
