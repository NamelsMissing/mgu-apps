'use strict';

// MGU render protocol v4: I420 ring buffer, not an HTML5 video/web browser.
// Decoder is deliberately external: the BMW OAP Node 8 runtime has no video codec.
//
// Pacing (0.2.0): ffmpeg decodes as fast as the pipe allows and this module
// hands one frame to the renderer every 1/fps s. ffmpeg's own "-re" pacing
// follows the wall clock, so a decoder resumed after SIGSTOP raced through
// everything it had "missed" (a 3 s pause played 4 s of video in half a
// second). Pausing now simply stops handing out frames; the full pipe holds
// ffmpeg back.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const SLOTS = 3, HEADER = 64, ID = 73;
const MAGIC = 0x4656474d;
const QUEUE_FRAMES = 3;
// Buffer (0.6.2): up to 0.6.1 at most QUEUE_FRAMES frames (about 0.1 s) waited between ffmpeg and the screen, so
// any short hold-up of the decoder (the MGU busy elsewhere, a slow read from the stick) emptied it: the picture
// waited and the sound was held with it - a short hang of both. Now about BUFFER_S of frames (at most
// MAX_QUEUE_FRAMES: 19 MB at 960 x 540), and at the start and after a stall the picture goes on once PREROLL_S
// of frames are there again (at most REFILL_MS later), not with the very next frame (which stalled again at once).
const BUFFER_S = 0.8, MAX_QUEUE_FRAMES = 24, PREROLL_S = 0.3, REFILL_MS = 1500;
// A picture that is late (0.6.3): the sound goes on for up to COAST_MS, and the frames whose time has passed are
// left out, so that the picture is back where the sound is. Up to 0.6.2 every empty queue stopped the sound too.
// Later than that both wait as before, and for COAST_AGAIN_MS after it every time: a decoder that is too slow
// would only freeze the picture for longer. Without sound nothing is left out: the video just waits.
const COAST_MS = 1000, COAST_AGAIN_MS = 20000, CATCH_UP_MS = 500;
// Hang-ups of the app itself (garbage collection, a blocking write): measured every LAG_MS while a video plays
// and logged with the memory line (lag=<longest>ms/<count over LAG_LOG_MS>).
const LAG_MS = 50, LAG_LOG_MS = 100;
// Frame rate (0.5.0): the video's own (a 23.98 fps film plays at 23.98, not at 15 with every third frame
// dropped unevenly), at most MAX_FPS (a 50 / 60 fps video plays at 30); ffmpeg names the rate it delivers.
// Settings > Frame rate "15" keeps 0.4's fixed ECONOMY_FPS. A local video that the MGU cannot decode in
// time (SLOW_STALLS stalls within SLOW_WINDOW_MS) goes on at ECONOMY_FPS by itself.
const MAX_FPS = 30, ECONOMY_FPS = 15, FALLBACK_FPS = 25, RATE_WAIT_MS = 1500;
const SLOW_STALLS = 4, SLOW_WINDOW_MS = 20000;
const FPS = ECONOMY_FPS;            // 0.4.x name, kept for callers
const SHM_DIR = '/dev/shm', SHM_PREFIX = 'mgu-video-vhub-';
const RESOLVE_TIMEOUT_MS = 60000,   // Python start-up and Node 22's challenge solving on the MGU's CPU
      RESOLVE_CACHE_MS = 10 * 60 * 1000;
// Sound (0.4.10): the decoder runs without "-re" and this module hands its PCM on in AUDIO_PUMP_MS steps up to
// where the picture is, plus AUDIO_LEAD_S for the output's queue (GameStation PCM Output keeps about 96 ms and
// drops the oldest samples of anything far beyond). With "-re" a decoder held during a stall or a pause raced
// through the time it had "missed" when it went on, the car's output cut that burst, and the sound stayed ahead
// of the picture by the length of the stall (about 10 s after a stalled YouTube stream).
// 0.6.3: PCM Output 0.5.0 is asked to keep CAR_TARGET_MS queued (it says so in its status lines, and the lead
// follows): with 96 ms the sound broke off whenever the app itself was held up for about 0.1 s. An older one
// keeps its 96 ms and AUDIO_LEAD_S.
const AUDIO_PUMP_MS = 20, AUDIO_LEAD_S = 0.1, APLAY_LEAD_S = 0.25, AUDIO_AHEAD_S = 2, AUDIO_SKIP_S = 0.3;
const CAR_TARGET_MS = 300, CAR_RATE = 48000;
// Network inputs: ffmpeg reconnects by itself after a dropped connection or a server error (YouTube's video
// servers answer a reopened stream with 5xx now and then: the decoder stopped after a seek).
const HTTP_RETRY = ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1',
    '-reconnect_on_http_error', '5xx', '-reconnect_delay_max', '4'];
// A YouTube stream that fails all the same is looked up again and continued where it stopped, this often
// within STREAM_RETRY_WINDOW_MS.
const STREAM_RETRIES = 2, STREAM_RETRY_WINDOW_MS = 120000;
// The platform stops the app above its memory limit (app.json memoryKB, measured with the decoders). Frames are
// put together in reused buffers (0.5.0: 0.4.10 copied every pipe chunk into a new, growing buffer, about
// 1 MB of garbage per frame); a full collection blocks the app for a moment (sound and picture stop), so it
// runs only when the app really grows.
const GC_RSS_BYTES = 220 << 20, MEMORY_LOG_MS = 30000, POOL_SPARE = 3;
let collect;                        // global.gc, made available at run time (undefined: not looked up yet)
function collector() {
    if (collect !== undefined) return collect;
    collect = null;
    try {
        if (typeof global.gc === 'function') collect = global.gc;
        else { require('v8').setFlagsFromString('--expose-gc'); collect = require('vm').runInNewContext('gc'); }
    } catch (_) { collect = null; }
    return collect;
}

/** ffmpeg's error lines from its stderr ("[error] ..." at loglevel level+info; all of it at loglevel error). */
function errorText(text) {
    const lines = String(text || '').split(/\r?\n/);
    const errors = lines.filter(l => /\[(error|fatal)\]/.test(l));
    if (!errors.length) return /\[info\]/.test(text) ? '' : String(text || '').trim();
    return errors.map(l => l.replace(/\[(error|fatal)\]\s*/g, '').trim()).join(' ').trim();
}
function executable(name, extraDirs) {
    const dirs = String(process.env.PATH || '').split(':').filter(Boolean).concat(extraDirs || []);
    const parts = name.indexOf('/') >= 0 ? [name] : dirs.map(p => path.join(p, name));
    return parts.find(p => {
        try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch (_) { return false; }
    }) || null;
}
function frameHeader(w, h, seq, slot) {
    const b = Buffer.alloc(HEADER);
    [MAGIC, 1, w, h, seq, slot, SLOTS, 1, 0].forEach((x, i) => b.writeUInt32LE(x >>> 0, i * 4));
    return b;
}
function videoOp(cv, id, x, y, w, h, radius) {
    cv._grow(7);
    const i = cv.n;
    cv.u[i] = 19;
    cv.f[i + 1] = x; cv.f[i + 2] = y;
    cv.f[i + 3] = w; cv.f[i + 4] = h;
    cv.f[i + 5] = radius || 0;
    cv.u[i + 6] = id;
    cv.n += 7;
}
function rendererRegister(gpu, file, id) {
    if (!gpu || !gpu.ready || !gpu.native || !gpu.info || !gpu.info.video || !gpu._write) return false;
    const p = Buffer.from(file + '\0', 'utf8');
    const len = (p.length + 3) & ~3;
    const b = Buffer.alloc(8 + 4 + len);
    b.writeUInt32LE(13, 0); b.writeUInt32LE(4 + len, 4);
    b.writeUInt32LE(id, 8); p.copy(b, 12);
    return !!gpu._write(b);
}

/** "3:25", "1:02:03" or "45" (yt-dlp --get-duration) -> seconds, else null. */
function parseClock(text) {
    const m = /^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,5})(?:\.\d+)?$/.exec(String(text || '').trim());
    if (!m) return null;
    const parts = [m[1], m[2], m[3]].filter(x => x !== undefined).map(Number);
    const seconds = parts.reduce((total, part) => total * 60 + part, 0);
    return seconds > 0 && seconds < 360000 ? seconds : null;
}
/** yt-dlp prints title, stream URL and duration on separate lines (title and duration are optional). */
function parseResolver(stdout) {
    const lines = String(stdout || '').split(/\r?\n/).map(s => s.trim());
    const urls = lines.filter(s => /^https:\/\/\S+$/.test(s));
    if (urls.length !== 1) return null;
    const at = lines.indexOf(urls[0]);
    const title = at > 0 ? lines[at - 1].replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120) : '';
    return {url:urls[0], title, duration:parseClock(lines[at + 1])};
}
/** yt-dlp's message, as a line the Player can show (the whole one stays in the log). */
function youtubeError(message) {
    const m = String(message || '');
    if (/CERTIFICATE_VERIFY_FAILED|certificate verify failed/i.test(m))
        return 'No CA certificates for HTTPS: update "Video Hub YouTube (yt-dlp)" in the MGU Store (1.1.1+)';
    if (/Sign in to confirm|not a bot/i.test(m)) return 'YouTube asks to sign in for this video (bot check)';
    if (/Video unavailable|Private video|removed/i.test(m)) return 'This YouTube video is not available';
    if (/timed out|Unable to download|Connection|proxy|Tunnel/i.test(m)) return 'YouTube not reachable: check Internet on Connection';
    return m.replace(/^ERROR:\s*(\[youtube\]\s*[\w-]+:\s*)?/, '').slice(0, 180);
}
function resolveYoutube(id, resolver, callback, proxyUrl) {
    let done = false, timer = null, p = null;
    function finish(error, value) {
        if (done) return;
        done = true; clearTimeout(timer);
        if (error && p) { try { p.kill('SIGKILL'); } catch (_) {} }
        callback(error, value);
    }
    if (!resolver) {
        // Asynchronous like every other outcome, so the caller's handle is already stored.
        setImmediate(() => finish(new Error('yt-dlp is missing on the MGU')));
        return {kill() { done = true; }};
    }
    const url = 'https://www.youtube.com/watch?v=' + id;
    const args = ['--no-playlist', '--no-warnings', '--encoding', 'utf-8',
        '--get-title', '--get-url', '--get-duration', '-f', 'best[height<=720]/best', url];
    if (proxyUrl) args.unshift('--proxy', proxyUrl);
    try { p = cp.spawn(resolver, args, {stdio: ['ignore', 'pipe', 'pipe']}); }
    catch (e) { setImmediate(() => finish(e)); return {kill() { done = true; }}; }
    let stdout = '', stderr = '';
    timer = setTimeout(() => finish(new Error('YouTube resolver timed out')), RESOLVE_TIMEOUT_MS);
    p.stdout.on('data', b => { stdout += b.toString('utf8'); if (stdout.length > 8192) finish(new Error('Resolver output too large')); });
    p.stderr.on('data', b => { if (stderr.length < 1500) stderr += b.toString('utf8'); });
    p.on('error', e => finish(e));
    p.on('close', code => {
        const found = code === 0 ? parseResolver(stdout) : null;
        if (!found) finish(new Error((stderr.trim() || 'No playable single-stream format').slice(0, 180)));
        else finish(null, found);
    });
    return {kill(signal) { done = true; clearTimeout(timer); try { p.kill(signal || 'SIGKILL'); } catch (_) {} }};
}

/** Length of a local file in seconds: ffmpeg prints it for an input without any output. */
function probeDuration(ffmpeg, file, callback) {
    let done = false, text = '', p;
    const finish = value => { if (done) return; done = true; clearTimeout(timer); callback(value); };
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} finish(null); }, 6000);
    try { p = cp.spawn(ffmpeg, ['-nostdin', '-hide_banner', '-i', file], {stdio: ['ignore', 'ignore', 'pipe']}); }
    catch (_) { return finish(null); }
    p.stderr.on('data', b => { if (text.length < 16384) text += b.toString('utf8'); });
    p.on('error', () => finish(null));
    p.on('close', () => {
        const m = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(text);
        const seconds = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
        finish(seconds > 0 ? seconds : null);
    });
}

/** Frame buffers of earlier runs that were killed before they could clean up (1-2 MB of RAM each). */
function sweepStale(dir, ownPid) {
    let removed = 0, names;
    try { names = fs.readdirSync(dir || SHM_DIR); } catch (_) { return 0; }
    names.forEach(name => {
        const m = /^mgu-video-vhub-(\d+)-[0-9a-f]{8}$/.exec(name);
        if (!m) return;
        const pid = Number(m[1]);
        if (pid === (ownPid || process.pid)) return;
        try { process.kill(pid, 0); return; }                    // still running
        catch (e) { if (e.code !== 'ESRCH') return; }             // EPERM: somebody else's live process
        try { fs.unlinkSync(path.join(dir || SHM_DIR, name)); removed++; } catch (_) {}
    });
    return removed;
}

class VideoBridge {
    constructor(log, opts) {
        this.log = log || console;
        opts = opts || {};
        this.opts = opts;
        this.proxyProvider = opts.proxyProvider || (() => null);
        this.mediaProxyProvider = opts.mediaProxyProvider || (() => null);
        this.onEvent = opts.onEvent || (() => {});
        this.onMeta = opts.onMeta || (() => {});
        this.path = path.join(opts.shmDir || SHM_DIR, SHM_PREFIX + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
        this.fd = null;
        this.status = 'Idle'; this.error = ''; this.warning = '';
        this.audioHeld = false;               // audio pair SIGSTOPped while the picture waits (start, stall)
        this.onFrame = opts.onFrame || null;  // (i420, w, h): every frame shown, for the cluster / HUD mirror
        this.position = 0; this.duration = null;
        this.playing = false; this.paused = false; this.ended = false;
        this.child = null; this.audioDec = null; this.audioOut = null; this.resolving = null;
        this.audioFilter = null; this.dspClient = opts.dspClient || null; this.dspRuntime = opts.dspRuntime;
        this.source = null; this.generation = 0; this.frames = 0;
        this.pool = []; this.filling = null; this.fillAt = 0;   // frames being put together (_onData)
        this.fps = ECONOMY_FPS; this.frameMs = 1000 / ECONOMY_FPS;
        this.frameRate = opts.frameRate || 'auto';               // 'auto' (the video's, up to 30) | '15'
        this.picture = opts.picture || null;                     // picture.js: brightness of every frame
        this.stalls = []; this.slowInput = null;
        this.refillAt = 0; this.refillTimer = null;            // waiting for PREROLL_S of frames (_filling)
        this.hitches = 0; this.lag = {max:0, over:0};          // since the last memory line
        this.coastTimer = null; this.skipped = 0; this.toSkip = 0; this.stalledAt = 0;   // a late picture (_late)
        this.lates = 0; this.leftOut = 0; this.soundGaps = 0;        // since the last memory line
        this.width = 640; this.height = 360; this.frameSize = 0;
        this.queue = []; this.timer = null; this.due = 0; this.startedAt = 0;
        this.decoderDone = false; this.exitCode = null; this.stderrText = '';
        this.resolved = null;                 // {id, url, title, duration, at}: seeking does not ask yt-dlp again
        this.durations = new Map();           // local path -> seconds
        this.probeTools();
    }
    /** Look for the helper programs (again): they may be installed while the app runs. */
    probeTools() {
        const o = this.opts, dirs = o.toolDirs || [];
        this.ffmpeg = o.ffmpeg === undefined ? executable(process.env.MGU_FFMPEG || 'ffmpeg', dirs) : o.ffmpeg;
        this.aplay = o.aplay === undefined ? executable('aplay', dirs) : o.aplay;
        this.resolver = o.resolver === undefined ? executable(process.env.MGU_YTDLP || 'yt-dlp', dirs) : o.resolver;
        return {ffmpeg:this.ffmpeg, aplay:this.aplay, resolver:this.resolver};
    }
    event(level, code, detail) {
        try { this.onEvent(level, code, detail || ''); } catch (_) {}
    }
    compatible() { return !!this.ffmpeg; }
    /** A decoder is running, paused, or still being prepared. */
    get active() { return !!(this.playing || this.resolving); }
    _open(w, h) {
        this._closeFile();
        this.width = w; this.height = h;
        if (this.frameSize !== w * h * 3 / 2) this.pool = [];
        this.frameSize = w * h * 3 / 2;
        this.fd = fs.openSync(this.path, 'w+', 0o600);
        fs.ftruncateSync(this.fd, HEADER + this.frameSize * SLOTS);
        fs.writeSync(this.fd, frameHeader(w, h, 0, 0), 0, HEADER, 0);
    }
    _closeFile() {
        if (this.fd !== null) { try { fs.closeSync(this.fd); } catch (_) {} this.fd = null; }
        try { fs.unlinkSync(this.path); } catch (_) {}
    }
    _writeFrame(frame) {
        if (this.fd === null) return;
        if (this.picture) this.picture.apply(frame, this.width * this.height);
        const next = (this.frames + 1) % SLOTS;
        fs.writeSync(this.fd, frame, 0, this.frameSize, HEADER + next * this.frameSize);
        // Commit order: slot first, then sequence. The renderer samples newest sequence.
        const b = Buffer.allocUnsafe(8);
        b.writeUInt32LE(next, 0); b.writeUInt32LE(this.frames + 1, 4);
        fs.writeSync(this.fd, b.slice(0, 4), 0, 4, 20);
        fs.writeSync(this.fd, b.slice(4), 0, 4, 16);
        this.frames++;
        this.frameAt = Date.now();
        this.position = this.startedAt + (this.frames + this.skipped) / this.fps;
        if (this.onFrame) { try { this.onFrame(frame, this.width, this.height, this.fps); } catch (_) {} }
        if (this.frames === 1) this.event('INFO', 'decoder.first_frame', this.width + 'x' + this.height);
    }
    _onData(data) {
        if (!this.playing) return;
        // one copy per byte into a reused frame buffer (_tick gives it back once shown)
        let off = 0;
        while (off < data.length) {
            if (!this.filling) { this.filling = this.pool.pop() || Buffer.allocUnsafe(this.frameSize); this.fillAt = 0; }
            const n = Math.min(this.frameSize - this.fillAt, data.length - off);
            data.copy(this.filling, this.fillAt, off, off + n);
            this.fillAt += n; off += n;
            if (this.fillAt === this.frameSize) { this.queue.push(this.filling); this.filling = null; }
        }
        // A full queue stops reading; the pipe then holds the decoder at the playback rate.
        if (this.queue.length >= this.queueMax() && this.child && this.child.stdout) this.child.stdout.pause();
        if (this.status === 'Buffering...' && this.queue.length) this.status = 'Playing';
        this._schedule();
    }
    /** How many decoded frames may wait: about BUFFER_S at the video's rate (QUEUE_FRAMES while it is unknown). */
    queueMax() {
        return this.fps ? Math.max(QUEUE_FRAMES, Math.min(MAX_QUEUE_FRAMES, Math.ceil(this.fps * BUFFER_S))) : QUEUE_FRAMES;
    }
    /**
     * At the start and after a stall: true while the picture still waits for PREROLL_S of frames (at most
     * REFILL_MS, or until the decoder is done). The decoder is kept reading meanwhile.
     */
    _filling() {
        if (!this.refillAt) return false;
        const waited = Date.now() - this.refillAt;
        if (waited > CATCH_UP_MS) this.toSkip = 0;               // a slow decoder: the sound waits for the picture
        while (this.toSkip > 0 && this.queue.length) { this._leaveOut(); this.toSkip--; }
        const need = Math.min(this.queueMax(), Math.max(1, Math.ceil(this.fps * PREROLL_S)));
        if (this.queue.length >= need || this.decoderDone || waited >= REFILL_MS) {
            this.refillAt = 0; this.toSkip = 0;
            if (this.refillTimer) { clearTimeout(this.refillTimer); this.refillTimer = null; }
            return false;
        }
        if (this.child && this.child.stdout && this.child.stdout.isPaused()) this.child.stdout.resume();
        if (!this.refillTimer) {
            this.refillTimer = setTimeout(() => { this.refillTimer = null; this._schedule(); }, REFILL_MS - waited + 5);
            if (this.refillTimer.unref) this.refillTimer.unref();
        }
        return true;
    }
    _schedule() {
        if (this.timer !== null || !this.playing || this.paused) return;
        if (!this.fps) return this._awaitRate();
        if (this._filling()) return;
        if (this.coastTimer && !this.queue.length) return;      // late, and only part of a frame is there
        this._endCoast();
        const now = Date.now(), sounding = this._sounding();
        // After a pause, a stall or the very first frame the clock starts again from now.
        if (!this.due || (now - this.due > 4 * this.frameMs && !sounding)) this.due = now;
        // Late with sound: the frames whose time has passed make way, the newest one there is shown.
        while (sounding && this.queue.length > 1 && now - this.due > this.frameMs) { this._leaveOut(); this.due += this.frameMs; }
        this.timer = setTimeout(() => this._tick(), Math.max(0, this.due - now));
    }
    _tick() {
        this.timer = null;
        if (!this.playing || this.paused) return;
        const frame = this.queue.shift();
        if (frame) {
            try { this._writeFrame(frame); }
            catch (e) { return this._fail('Frame buffer failed', e.message, 'decoder.framebuffer'); }
            if (frame.length === this.frameSize && this.pool.length < this.queueMax() + POOL_SPARE) this.pool.push(frame);
            this.due += this.frameMs;
            this._holdAudio(false);
            if (this.queue.length < this.queueMax() && this.child && this.child.stdout) this.child.stdout.resume();
        }
        if (!this.queue.length && this.decoderDone) return this._finish();
        // A frame was shown: the next one is due a frame time later, queued already or not.
        // With sound a decoder that stays behind ends in _late too.
        if (frame && (this.queue.length || Date.now() - this.due < COAST_MS || !this._sounding())) return this._schedule();
        this._late();
    }
    /** Nothing decoded in time (slow USB stick, network, a busy MGU). */
    _late() {
        const late = this.due ? Date.now() - this.due : 0, again = Date.now() - this.stalledAt < COAST_AGAIN_MS;
        // The sound goes on meanwhile (_audioTarget); a frame that comes ends this (_schedule).
        if (this.frames && this.due && late < COAST_MS && !again && this._sounding()) {
            if (this.coastTimer) return;
            this.lates++;
            this.coastTimer = setTimeout(() => {
                this.coastTimer = null;
                if (this.timer === null) this._tick();
            }, COAST_MS - late + 5);
            return;
        }
        // Too late, or no sound: the picture and the sound wait, and the next frame restarts the clock. The
        // sound is ahead by what it went on: that many frames are left out once they are there (_filling).
        const p = this.pcm;
        const ahead = p && !p.done && !again ? Math.max(0, Math.min(Math.floor((p.clock - this.position) * this.fps), Math.ceil(2 * this.fps))) : 0;
        this.due = 0;
        if (this.frames && this.status !== 'Buffering...') {
            this.status = 'Buffering...'; this._holdAudio(true);
            this.hitches++; this.refillAt = this.stalledAt = Date.now(); this.toSkip = ahead;
            if (this._tooSlow()) return;
        } else if (this.frames) this._holdAudio(true);
    }
    _endCoast() { if (this.coastTimer) { clearTimeout(this.coastTimer); this.coastTimer = null; } }
    /** Sound is being handed on that a late picture need not stop (not its silence before the first frame). */
    _sounding() {
        const p = this.pcm;
        return !!(p && this.audioOut && !this.audioHeld && this.frames && p.clock > this.position && !(p.done && p.bytes < 4));
    }
    /** The oldest waiting frame is not shown (its time has passed); the position counts it. */
    _leaveOut() {
        const frame = this.queue.shift();
        if (frame.length === this.frameSize && this.pool.length < this.queueMax() + POOL_SPARE) this.pool.push(frame);
        this.skipped++; this.leftOut++;
        if (this.queue.length < this.queueMax() && this.child && this.child.stdout && this.child.stdout.isPaused()) this.child.stdout.resume();
    }
    /** ffmpeg's rate is not known yet: frames wait for it (it comes with the first one), at most RATE_WAIT_MS. */
    _awaitRate() {
        if (this.rateTimer) return;
        const gen = this.generation;
        this.rateTimer = setTimeout(() => {
            this.rateTimer = null;
            if (gen !== this.generation || this.fps || !this.playing) return;
            this.event('WARN', 'decoder.rate_unknown', 'ffmpeg named no frame rate; ' + FALLBACK_FPS + ' fps');
            this._setRate(FALLBACK_FPS);
        }, RATE_WAIT_MS);
    }
    _setRate(fps) {
        this.fps = fps; this.frameMs = 1000 / fps;
        if (this.rateTimer) { clearTimeout(this.rateTimer); this.rateTimer = null; }
        this.event('INFO', 'decoder.rate', 'fps=' + (Math.round(fps * 100) / 100));
        this._schedule();
    }
    /** "Output #0 ... Stream #0:0 ... Video: rawvideo ... 23.98 fps": the rate ffmpeg delivers. */
    _readRate() {
        const m = /Output #0[\s\S]*?Stream #\d+:\d+[^\n]*Video:[^\n]*?(\d+(?:\.\d+)?) fps/.exec(this.stderrText);
        if (!m) return;
        const r = Number(m[1]);
        this._setRate(r >= 1 ? Math.min(r, MAX_FPS) : FALLBACK_FPS);
    }
    /**
     * A local video the MGU does not decode in time (the picture keeps waiting for frames): on at ECONOMY_FPS
     * from where it is. A network stream that stalls waits for the network instead.
     */
    _tooSlow() {
        const now = Date.now();
        this.stalls = this.stalls.filter(t => now - t < SLOW_WINDOW_MS);
        this.stalls.push(now);
        if (this.stalls.length < SLOW_STALLS || this.fps <= ECONOMY_FPS || !this.source || this.source.type === 'youtube') return false;
        const req = this.request || {}, source = this.source, at = this.position;
        this.slowInput = this.input;
        this.event('WARN', 'decoder.too_slow', this.stalls.length + ' stalls in ' + SLOW_WINDOW_MS / 1000 + ' s at ' +
            Math.round(this.fps) + ' fps; going on at ' + ECONOMY_FPS + ' fps');
        this.start(source, at, req.width, req.audio, true);
        this.warning = 'The MGU is busy: this video goes on at ' + ECONOMY_FPS + ' fps.';
        return true;
    }
    _fail(status, error, code) {
        this.event('ERROR', code, error);
        this._halt();
        this.status = status; this.error = error;
    }
    /** Stop decoding but keep the last picture and the position (end of file, decoder error). */
    _halt() {
        if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
        if (this.clock) { clearInterval(this.clock); this.clock = null; }
        if (this.carRetry) { clearTimeout(this.carRetry); this.carRetry = null; }
        if (this.memTimer) { clearInterval(this.memTimer); this.memTimer = null; }
        if (this.rateTimer) { clearTimeout(this.rateTimer); this.rateTimer = null; }
        if (this.refillTimer) { clearTimeout(this.refillTimer); this.refillTimer = null; }
        if (this.lagTimer) { clearInterval(this.lagTimer); this.lagTimer = null; }
        this._endCoast();
        this.refillAt = 0; this.toSkip = 0;
        this.carRetries = 0;
        this.audioOnly = false;
        if (this.child) { try { this.child.kill('SIGKILL'); } catch (_) {} this.child = null; }
        this._stopAudio();
        this.queue.forEach(f => { if (f.length === this.frameSize && this.pool.length < this.queueMax() + POOL_SPARE) this.pool.push(f); });
        this.queue = []; this.filling = null; this.fillAt = 0;
        this.playing = false; this.paused = false;
    }
    _finish() {
        const code = this.exitCode, ok = code === 0 && this.frames > 0;
        this._halt();
        this.ended = ok;
        this.status = ok ? 'Finished' : code === 0 ? 'Nothing to play' : 'Decoder stopped';
        if (!ok && !this.error)
            this.error = code === 0 ? 'No video frames at this position' : errorText(this.stderrText).slice(0, 180) || 'ffmpeg exited ' + code;
        // A stream URL that produced nothing is not asked for again (expired or refused).
        if (!ok && this.source && this.source.type === 'youtube') this.resolved = null;
        this.event(ok ? 'INFO' : 'ERROR', 'decoder.exited',
            'code=' + code + ' frames=' + this.frames + (this.error ? ' error=' + this.error : ''));
        if (!ok && code !== 0 && this.source && this.source.type === 'youtube') this._retryStream();
    }
    /**
     * A YouTube stream that broke off (a server error after a seek, a dropped connection ffmpeg could not
     * restore): look the video up again and go on where it stopped, a few times per video.
     */
    _retryStream() {
        const source = this.source, req = this.request || {}, now = Date.now();
        const r = this.streamRetry && this.streamRetry.id === source.id && now - this.streamRetry.at < STREAM_RETRY_WINDOW_MS ?
            this.streamRetry : (this.streamRetry = {id: source.id, at: now, count: 0});
        if (r.count >= STREAM_RETRIES) return;
        r.count++;
        const at = this.frames ? this.position : this.startedAt, gen = this.generation;
        this.status = 'Reconnecting...'; this.error = '';
        this.event('WARN', 'youtube.stream_retry', 'attempt=' + r.count + ' at=' + Math.round(at) + 's');
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (gen !== this.generation || this.playing || this.resolving) return;
            this.start(source, at, req.width, req.audio, true);
        }, this.opts.streamRetryMs || 800);
    }
    start(source, seconds, width, audio, retry) {
        this.stop();
        this.source = source;
        this.request = {width, audio};
        if (!retry) { this.streamRetry = null; this.slowInput = null; this.stalledAt = 0; }
        this.stalls = [];
        const gen = this.generation;
        this.position = Math.max(0, Number(seconds) || 0);
        this.duration = null;
        this.error = ''; this.warning = ''; this.ended = false;
        this.status = 'Preparing video...';
        this.event('INFO', 'playback.start', 'source=' + source.type + ' seek=' + this.position + 's');
        if (!this.ffmpeg) {
            this.status = 'Decoder unavailable'; this.error = 'ffmpeg is not installed';
            this.event('ERROR', 'decoder.missing', this.error);
            return;
        }
        if (source.type !== 'youtube') {
            this._localDuration(source.path, gen);
            return this._decode(source.path, this.position, width, audio, gen);
        }
        if (!this.resolver) {
            this.status = 'YouTube unavailable'; this.error = 'yt-dlp is not installed on the MGU';
            this.event('ERROR', 'youtube.resolver_missing', this.error);
            return;
        }
        const proxyUrl = this.proxyProvider();
        if (!proxyUrl) {
            this.status = 'Internet unavailable';
            this.error = 'MGU Store uplink proxy not ready; see Connection';
            this.event('WARN', 'uplink.unavailable', this.error);
            return;
        }
        const cached = this.resolved;
        if (cached && cached.id === source.id && Date.now() - cached.at < RESOLVE_CACHE_MS) {
            this.duration = cached.duration;
            return this._decode(cached.url, this.position, width, audio, gen);
        }
        this.status = 'Resolving YouTube stream...';
        this.event('INFO', 'youtube.resolve', 'Starting yt-dlp for video ID ' + source.id);
        this.resolving = resolveYoutube(source.id, this.resolver, (err, found) => {
            if (gen !== this.generation) return;
            this.resolving = null;
            if (err) {
                this.status = 'YouTube unavailable'; this.error = youtubeError(err.message);
                this.event('ERROR', 'youtube.resolve_failed', err.message);
                return;
            }
            this.resolved = {id:source.id, url:found.url, title:found.title, duration:found.duration, at:Date.now()};
            this.duration = found.duration;
            this.event('INFO', 'youtube.resolved', 'HTTPS video stream URL resolved (URL not logged)');
            try { this.onMeta({id:source.id, title:found.title, duration:found.duration}); } catch (_) {}
            this._decode(found.url, this.position, width, audio, gen);
        }, proxyUrl);
    }
    _localDuration(file, gen) {
        if (this.durations.has(file)) { this.duration = this.durations.get(file); return; }
        probeDuration(this.ffmpeg, file, seconds => {
            if (this.durations.size >= 64) this.durations.clear();
            this.durations.set(file, seconds);
            if (gen === this.generation) this.duration = seconds;
        });
    }
    _decode(input, seconds, width, audio, gen) {
        if (gen !== this.generation) return;
        const online = /^https:\/\//i.test(input), mediaProxy = online ? this.mediaProxyProvider() : null;
        if (online && !mediaProxy) {
            this.status = 'Internet unavailable';
            this.error = 'MGU Store video-stream proxy not ready';
            this.event('ERROR', 'uplink.stream_unavailable', this.error);
            return;
        }
        const w = width === 960 ? 960 : 640, h = w * 9 / 16;
        try { this._open(w, h); } catch (e) {
            this.status = 'Frame buffer failed'; this.error = e.message;
            this.event('ERROR', 'decoder.framebuffer', this.error);
            return;
        }
        this.frames = 0; this.startedAt = seconds; this.filling = null; this.fillAt = 0;
        this.queue = []; this.due = 0; this.decoderDone = false; this.exitCode = null; this.stderrText = '';
        this.refillAt = Date.now();          // the first frame waits for PREROLL_S of frames
        this.skipped = 0; this.toSkip = 0;
        // Settings > Frame rate 15, or a video found too slow for the MGU: 0.4's fixed 15 fps (known at once).
        // Otherwise the video's own rate up to 30, as ffmpeg names it in its output line (loglevel info).
        const economy = this.frameRate === '15' || this.slowInput === input;
        this.fps = economy ? ECONOMY_FPS : 0;
        this.frameMs = economy ? 1000 / ECONOMY_FPS : 0;
        // Two decoder threads: about 12 MB less than one per core (measured on the MGU with a 720p H.264 file)
        const args = ['-nostdin', '-hide_banner', '-loglevel', economy ? 'error' : 'level+info', '-nostats', '-threads', '2'];
        if (seconds) args.push('-ss', String(seconds));
        if (mediaProxy) args.push('-http_proxy', mediaProxy);
        if (online) args.push.apply(args, HTTP_RETRY);
        args.push('-i', input, '-an', '-filter_threads', '1');
        if (!economy) args.push('-fps_mode', 'cfr', '-fpsmax', String(MAX_FPS));
        args.push('-vf', (economy ? 'fps=' + ECONOMY_FPS + ',' : '') + 'scale=' + w + ':' + h + ',format=yuv420p',
            '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1');
        let child;
        try { child = this.child = cp.spawn(this.ffmpeg, args, {stdio: ['ignore', 'pipe', 'pipe']}); }
        catch (e) {
            this.status = 'Decoder failed'; this.error = e.message; this._closeFile();
            this.event('ERROR', 'decoder.spawn_failed', this.error);
            return;
        }
        this.playing = true; this.paused = false; this.status = 'Playing';
        this.event('INFO', 'decoder.started', 'output=' + w + 'x' + h + ' fps=' + (economy ? ECONOMY_FPS : 'video, max ' + MAX_FPS) + ' audio=' + audio);
        this._watchMemory();
        child.stdout.on('data', b => { if (gen === this.generation) this._onData(b); });
        child.stderr.on('data', b => {
            if (gen !== this.generation) return;
            this.stderrText += b.toString('utf8');
            if (this.stderrText.length > 16384) this.stderrText = this.stderrText.slice(-8192);
            if (!this.fps) this._readRate();
        });
        child.on('error', e => {
            if (gen !== this.generation) return;
            this.child = null;
            this._fail('Decoder error', e.message, 'decoder.error');
        });
        child.on('close', code => {
            if (gen !== this.generation || this.child !== child) return;
            this.child = null; this.decoderDone = true; this.exitCode = code;
            // The frames still queued are shown first; a paused player finishes after it resumes.
            if (!this.queue.length && !this.paused) this._finish();
        });
        this.input = input;
        if (audio === 'car') this._startCarAudio(input, gen);
        else if (audio === 'alsa') this._startAudio(input, seconds);
    }
    /**
     * Car speakers: opts.carSink() connects the BMW route (car_route.js) and resolves to the SmartX endpoint;
     * the PCM goes there through the mgu-gamestation-audio service (car_socket.js). Connecting takes a moment
     * while the picture already runs, so the sound starts where the picture is by then.
     */
    _startCarAudio(input, gen) {
        if (!this.opts.carSink) { this.warning = 'Car audio route unavailable; playback is silent'; this.event('WARN', 'audio.missing', this.warning); return; }
        this.warning = '';
        Promise.resolve().then(() => this.opts.carSink()).then(device => {
            if (gen !== this.generation || !this.playing || !device) return;
            // Paused meanwhile: the sound starts with Resume, not into the pause.
            if (this.paused) { this.carResume = { input, gen }; return; }
            const spawnCar = this.opts.spawnCar || require('./car_socket').spawnService;
            this._startAudio(input, this.position, {rate:CAR_RATE, output:() => {
                const c = spawnCar('play', device, undefined, {targetMs:CAR_TARGET_MS});
                c.service = true; return c;
            }});
            if (this.audioOut) { this.carRetries = 0; this.warning = ''; }
            this.event('INFO', 'audio.car_connected', 'device=' + device);
        }).catch(e => {
            if (gen !== this.generation) return;
            this.warning = 'Car audio: ' + (e && e.message || e) + ' - trying again';
            this.event('ERROR', 'audio.car_failed', this.warning);
            this._retryCarAudio(input, gen);
        });
    }
    /**
     * The sound must not stay off: a car route that failed, or a service connection that broke, is tried
     * again while the video plays (2, 4, 8, then every 15 s), from where the video is by then.
     */
    _retryCarAudio(input, gen) {
        if (gen !== this.generation || !this.playing || this.carRetry) return;
        const n = this.carRetries = (this.carRetries || 0) + 1;
        const delay = (this.opts.retryMs || 2000) * Math.pow(2, Math.min(n - 1, 3));
        this.carRetry = setTimeout(() => {
            this.carRetry = null;
            if (gen !== this.generation || !this.playing || this.audioOut) return;
            if (this.paused) { this.carResume = { input, gen }; return; }   // again with Resume, not into the pause
            this.event('INFO', 'audio.car_retry', 'attempt=' + n);
            this._startCarAudio(input, gen);
        }, Math.min(delay, 15000));
    }
    _startAudio(input, seconds, sink) {
        const rate = sink ? sink.rate : 44100;
        if (!sink && !this.aplay) {
            this.warning = 'aplay missing; playback is silent. Choose Car speakers in Settings > Audio output.';
            this.event('WARN', 'audio.missing', this.warning);
            return;
        }
        // No "-re": the PCM is paced here, by the picture (_pace).
        const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
        if (seconds) args.push('-ss', String(seconds));
        if (/^https:\/\//i.test(input)) {
            if (this.mediaProxyProvider()) args.push('-http_proxy', this.mediaProxyProvider());
            args.push.apply(args, HTTP_RETRY);
        }
        args.push('-i', input, '-vn', '-ac', '2', '-ar', String(rate), '-f', 's16le', 'pipe:1');
        try {
            this.audioDec = cp.spawn(this.ffmpeg, args, {stdio: ['ignore', 'pipe', 'ignore']});
            // aplay starts once its 200 ms buffer is full: it gets a larger lead than the car's output
            this.audioOut = sink ? sink.output() : cp.spawn(this.aplay, ['-q', '-B', '200000', '-f', 'S16_LE', '-c', '2', '-r', String(rate)], {stdio: ['pipe', 'ignore', 'ignore']});
            if (this.audioOut.service) {
                const out = this.audioOut;
                let why = '';
                this._watchOutput(out);
                out.stderr.on('data', d => { why = String(d).trim().slice(-200); });
                const gen = this.generation;
                out.on('close', code => {
                    if (this.audioOut !== out) return;
                    if (!code && this.ended) return;
                    this.warning = 'Car audio stopped: ' + (why || 'exit ' + code) + ' - trying again';
                    this.event('ERROR', 'audio.output_error', this.warning);
                    this._stopAudio();
                    this._retryCarAudio(input, gen);
                });
            }
            const Dsp = this.dspClient || require('./kit/dsp-client');
            this.audioFilter = new Dsp.PcmFilter({ sampleRate: rate, channels: 2, source: 'mgu_video_hub', runtime: this.dspRuntime,
                onFallback: (why) => {
                    this.log.warn('Video Hub: DSP bypass: ' + why);
                    this.event('WARN', 'audio.dsp_bypass', why);
                } });
            this.audioFilter.pipe(this.audioOut.stdin);
            this._pace(this.audioDec, this.audioFilter, seconds || 0, rate, sink ? AUDIO_LEAD_S : APLAY_LEAD_S);
            this.audioOut.stdin.on('error', e => {
                this.warning = 'Audio output: ' + e.message; this.event('ERROR', 'audio.output_error', this.warning);
            });
            this.audioFilter.on('error', e => {
                this.warning = 'Audio EQ: ' + e.message;
                this.event('ERROR', 'audio.filter_error', this.warning); this._stopAudio();
            });
            this.audioDec.on('error', e => {
                this.warning = 'Audio decoder: ' + e.message; this.event('ERROR', 'audio.decoder_error', this.warning);
            });
            this.audioOut.on('error', e => {
                this.warning = 'Audio output: ' + e.message; this.event('ERROR', 'audio.output_error', this.warning);
            });
            // Silent until the first picture: the decoder needs a moment that the audio pair does not.
            if (!this.frames && !this.audioOnly) this._holdAudio(true);
            const dec = this.audioDec, pcm = this.pcm;
            // sound only: finished once the decoder ended and the PCM it left was played (_pump)
            dec.on('close', code => {
                pcm.done = true; pcm.code = code;
                if (code && this.pcm === pcm) this.event('WARN', 'audio.decoder_exited', 'code=' + code);
            });
        } catch (e) {
            this.warning = 'Audio unavailable: ' + e.message;
            this.event('ERROR', 'audio.start_failed', this.warning); this._stopAudio();
        }
    }
    /**
     * The sound follows the picture: decoded PCM waits here (up to AUDIO_AHEAD_S, then the decoder waits on its
     * pipe) and is handed on every AUDIO_PUMP_MS up to where the picture is plus a lead for the output's queue.
     * While the picture waits (start, stall, pause) nothing is handed on and the output plays silence; sound
     * that comes late (its own stream stalled, a route that connected late) is skipped up to the picture.
     * Sound only: the position follows the sound (startAudioOnly), so nothing is skipped.
     */
    _pace(dec, filter, seconds, rate, lead) {
        const p = this.pcm = {chunks: [], bytes: 0, clock: seconds, rate, lead, done: false, starved: true, fresh: true, skipped: 0, timer: null};
        dec.stdout.on('data', b => {
            if (this.pcm !== p) return;
            p.chunks.push(b); p.bytes += b.length;
            if (p.bytes >= rate * 4 * AUDIO_AHEAD_S) dec.stdout.pause();
        });
        p.timer = setInterval(() => this._pump(p, dec, filter), AUDIO_PUMP_MS);
    }
    /**
     * PCM Output's status lines: how much sound it keeps queued (the lead follows it, so that the sound heard is
     * the picture's) and how often it ran dry (soundGaps, for the memory line; the end of a pause or a stall counts
     * as one too).
     */
    _watchOutput(out) {
        let rest = '', dry = 0;
        out.stdout.on('data', d => {
            const lines = (rest + String(d)).split('\n');
            rest = lines.pop().slice(-4096);
            lines.forEach(line => {
                let v = null;
                try { v = JSON.parse(line); } catch (_) { return; }
                if (!v || this.audioOut !== out) return;
                if (this.pcm && v.targetFrames > 0 && v.targetFrames <= CAR_RATE)
                    this.pcm.lead = Math.max(AUDIO_LEAD_S, v.targetFrames / CAR_RATE + 0.004);
                if (v.starved > dry) { this.soundGaps += v.starved - dry; dry = v.starved; }
            });
        });
    }
    /** Up to where the sound should have been handed on now (seconds), or null: hand on nothing. */
    _audioTarget(lead) {
        if (!this.playing || this.paused || this.audioHeld) return null;
        if (this.audioOnly) return this.position + Math.min(Date.now() - (this.clockAt || Date.now()), 300) / 1000 + lead;
        if (!this.frames) return null;
        // the frame shown was due a frame time before the next one: the clock goes on when that one is late (_late)
        if (this.due) return this.position + Math.max(0, Math.min(Date.now() - this.due + this.frameMs, COAST_MS + this.frameMs)) / 1000 + lead;
        return this.position + Math.min(Date.now() - (this.frameAt || Date.now()), (this.frameMs || 40) * 1.5) / 1000 + lead;
    }
    /** Take n bytes (whole stereo frames) off the front of the PCM queue. */
    _takePcm(p, n) {
        n -= n % 4;
        const parts = [];
        while (n > 0 && p.chunks.length) {
            const c = p.chunks[0];
            if (c.length <= n) { parts.push(c); p.chunks.shift(); n -= c.length; }
            else { parts.push(c.slice(0, n)); p.chunks[0] = c.slice(n); n = 0; }
        }
        const got = parts.reduce((a, b) => a + b.length, 0);
        p.bytes -= got;
        p.clock += got / (p.rate * 4);
        return parts;
    }
    _pump(p, dec, filter) {
        if (this.pcm !== p) return;
        const target = this._audioTarget(p.lead);
        if (target !== null) {
            const behind = target - p.lead - p.clock;
            // (before the first sound: exactly; a burst here was cut by the output a moment later)
            if (!this.audioOnly && behind > (p.fresh ? 0 : AUDIO_SKIP_S)) {
                const before = p.clock;
                this._takePcm(p, Math.min(p.bytes - p.bytes % 4, Math.floor(behind * p.rate) * 4));
                p.skipped += p.clock - before;
                if (p.skipped >= 0.5) { this.event('INFO', 'audio.resync', 'skipped=' + p.skipped.toFixed(1) + 's to the picture'); p.skipped = 0; }
            }
            const want = Math.floor((target - p.clock) * p.rate) * 4;
            if (want > 0) {
                const avail = p.bytes - p.bytes % 4;
                const parts = this._takePcm(p, Math.min(want, avail));
                p.starved = !p.done && avail < want;
                if (parts.length) p.fresh = false;
                if (parts.length) filter.write(parts.length === 1 ? parts[0] : Buffer.concat(parts));
            }
        }
        if (p.bytes < p.rate * 4 * AUDIO_AHEAD_S && dec.stdout && dec.stdout.isPaused()) dec.stdout.resume();
        if (p.done && p.bytes < 4 && this.audioOnly && this.audioDec === dec && this.playing) this._audioOnlyEnded(p.code);
    }
    /**
     * Memory: the platform stops the app above app.json's memoryKB. While a video plays the app collects when
     * Node holds many freed pipe buffers (Node 8 frees them late), and logs its memory now and then.
     */
    _watchMemory() {
        if (!this.lagTimer) {
            let last = Date.now();
            this.lagTimer = setInterval(() => {
                const now = Date.now(), late = now - last - LAG_MS;
                last = now;
                if (late > this.lag.max) this.lag.max = late;
                if (late >= LAG_LOG_MS) this.lag.over++;
            }, LAG_MS);
            if (this.lagTimer.unref) this.lagTimer.unref();
        }
        if (this.memTimer) return;
        let logged = 0;
        this.memTimer = setInterval(() => {
            const m = process.memoryUsage(), gc = collector(), now = Date.now();
            if (gc && m.rss > GC_RSS_BYTES) { try { gc(); } catch (_) { /* none */ } }
            if (now - logged >= MEMORY_LOG_MS) {
                logged = now;
                const after = process.memoryUsage();
                this.event('INFO', 'memory', 'rss=' + Math.round(after.rss / 1048576) + 'MB external=' +
                    Math.round(after.external / 1048576) + 'MB heap=' + Math.round(after.heapUsed / 1048576) + 'MB' +
                    (this.playing && !this.audioOnly ? ' fps=' + Math.round((this.fps || 0) * 100) / 100 + ' ' + this.width + 'x' + this.height +
                        ' queue=' + this.queue.length + '/' + this.queueMax() + ' stalls=' + this.hitches +
                        ' late=' + this.lates + ' skipped=' + this.leftOut : '') +
                    (this.pcm ? ' soundgaps=' + this.soundGaps + ' lead=' + Math.round(this.pcm.lead * 1000) + 'ms' : '') +
                    ' lag=' + Math.max(0, Math.round(this.lag.max)) + 'ms/' + this.lag.over);
                this.hitches = this.lates = this.leftOut = this.soundGaps = 0; this.lag = {max:0, over:0};
            }
        }, 1000);
    }
    /**
     * Sound only (driving): the picture's decoder and frame buffer are gone, the sound of the same input goes
     * on from `seconds` (as decided by the app: 'car' or 'alsa'), and the position follows the wall clock.
     * start() again (parked) brings the picture back where the sound is. Returns false without sound.
     */
    startAudioOnly(seconds, audio) {
        const input = this.input, source = this.source, duration = this.duration;
        if (!input || !source || (audio !== 'car' && audio !== 'alsa')) return false;
        this.stop();
        this.source = source; this.input = input; this.duration = duration;
        this.audioOnly = true;
        this.position = Math.max(0, Number(seconds) || 0);
        this.playing = true; this.paused = false; this.ended = false; this.error = ''; this.warning = '';
        this.frames = 0; this.decoderDone = false; this.queue = [];
        this.status = 'Sound only';
        const gen = this.generation;
        if (audio === 'car') this._startCarAudio(input, gen); else this._startAudio(input, this.position);
        let last = Date.now();
        this.clock = setInterval(() => {
            const now = Date.now();
            // the position follows the sound: it waits while the sound has nothing to play (stream stalled)
            if (gen === this.generation && this.playing && !this.paused && !this.audioHeld && !(this.pcm && this.pcm.starved))
                this.position += (now - last) / 1000;
            last = now; this.clockAt = now;
            if (this.duration && this.position >= this.duration) this.position = this.duration;
        }, 250);
        this._watchMemory();
        this.event('INFO', 'playback.sound_only', 'audio=' + audio + ' at=' + Math.round(this.position) + 's');
        return true;
    }
    /**
     * Sound only from the start, for a local file (the next video while driving or in the background):
     * no picture decoder first. A YouTube link must be looked up: start() it instead.
     */
    playSoundOnly(source, seconds, audio) {
        if (!source || source.type === 'youtube' || !source.path) return false;
        this.stop();
        this.source = source; this.input = source.path; this.duration = null;
        if (!this.startAudioOnly(seconds, audio)) return false;
        if (this.ffmpeg) this._localDuration(source.path, this.generation);
        return true;
    }
    /** Sound only came to an end: the file's end, or a stream that broke off (Play goes on from the position). */
    _audioOnlyEnded(code) {
        this._halt();
        if (code) {
            this.status = 'Sound stopped';
            this.warning = 'The stream broke off. Press Play to continue.';
        } else { this.ended = true; this.status = 'Finished'; }
        this.event('INFO', 'playback.sound_only_ended', 'at=' + Math.round(this.position) + 's' + (code ? ' code=' + code : ''));
    }
    /** Pause or resume. The decoder is never signalled: it waits on its full output pipe. */
    pause() {
        if (!this.playing) return;
        this.paused = !this.paused;
        // The audio sink plays whatever it is given, so the audio pair is stopped and continued.
        const signal = this.paused ? 'SIGSTOP' : 'SIGCONT';
        this._audioProcs().forEach(p => { try { p.kill(signal); } catch (_) {} });
        this.audioHeld = false;
        if (this.paused) {
            if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
            this._endCoast();
            this.status = 'Paused';
        } else {
            this.status = this.audioOnly ? 'Sound only' : 'Playing'; this.due = 0;
            const resume = this.carResume;
            this.carResume = null;
            if (resume && resume.gen === this.generation && this.playing && !this.audioOut) this._startCarAudio(resume.input, resume.gen);
            if (this.queue.length) this._schedule();
            else if (this.decoderDone) this._finish();
        }
        this.event('INFO', this.paused ? 'playback.paused' : 'playback.resumed', '');
    }
    seek(delta, width, audio) {
        if (!this.source) return;
        this.start(this.source, Math.max(0, this.position + delta), width, audio);
    }
    /**
     * Keep the sound with the picture: while no frame can be shown (start, a stalled USB stick or
     * stream) the audio pair is stopped, and continued with the next frame. Without this, sound ran
     * on through every stall and stayed ahead of the picture for the rest of the video.
     */
    _holdAudio(on) {
        if (!!on === this.audioHeld || this.paused || !(this.audioDec || this.audioOut)) return;
        this.audioHeld = !!on;
        this._audioProcs().forEach(p => { try { p.kill(on ? 'SIGSTOP' : 'SIGCONT'); } catch (_) {} });
    }
    /** The audio processes that take signals: the car's service socket does not (kill() closes it). */
    _audioProcs() { return [this.audioDec, this.audioOut].filter(p => p && !p.service); }
    _stopAudio() {
        this.audioHeld = false;
        if (this.pcm) { clearInterval(this.pcm.timer); this.pcm = null; }
        if (this.audioFilter) { try { this.audioFilter.destroy(); } catch (_) {} this.audioFilter = null; }
        if (this.audioDec) { try { this.audioDec.kill('SIGCONT'); this.audioDec.kill('SIGKILL'); } catch (_) {} this.audioDec = null; }
        if (this.audioOut) { const out = this.audioOut; this.audioOut = null; try { if (!out.service) out.kill('SIGCONT'); out.kill('SIGKILL'); } catch (_) {} }
    }
    stop() {
        const wasActive = !!(this.playing || this.resolving || this.child);
        this.generation++;
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
        if (this.resolving) { try { this.resolving.kill('SIGKILL'); } catch (_) {} this.resolving = null; }
        this._halt();
        this._closeFile();
        this.ended = false;
        this.status = 'Stopped';
        if (wasActive) this.event('INFO', 'playback.stopped', 'frames=' + this.frames);
    }
    dispose() { this.stop(); }
}
module.exports = { VideoBridge, youtubeError, executable, frameHeader, rendererRegister, videoOp, resolveYoutube,
    parseResolver, parseClock, probeDuration, sweepStale, collector, errorText, HTTP_RETRY, FPS, ECONOMY_FPS, MAX_FPS,
    HEADER, SLOTS, ID, MAGIC, QUEUE_FRAMES, MAX_QUEUE_FRAMES, BUFFER_S, PREROLL_S, COAST_MS, CAR_TARGET_MS };
