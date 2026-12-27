'use strict';
// Video Hub 0.4.10: the sound follows the picture (no "-re" burst after a stall or a pause, late sound is
// skipped), network inputs reconnect and a broken YouTube stream is looked up again, the decoders stay within
// the app's memory limit.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const cp = require('child_process');
const { VideoBridge, collector, HTTP_RETRY, COAST_MS, CAR_TARGET_MS } = require('../apps/mgu_video_hub/video_bridge');

const BPS = 48000 * 4;              // bytes per second of 48 kHz stereo S16_LE
const log = { warn() {}, info() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const spawned = [];
const original = cp.spawn;
function fakeSpawn() {
    cp.spawn = (cmd, args) => {
        const p = new EventEmitter(); p.args = args; p.signals = [];
        p.stdout = new PassThrough(); p.stderr = new PassThrough();
        p.kill = sig => p.signals.push(sig);
        spawned.push(p); return p;
    };
}
function contains(list, part) {
    for (let i = 0; i + part.length <= list.length; i++) if (part.every((x, j) => list[i + j] === x)) return i;
    return -1;
}

async function pacer() {
    let written = 0;
    const spawnCar = () => {
        const c = new EventEmitter();
        c.stdin = new Writable({ write(b, enc, cb) { written += b.length; cb(); } });
        c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {};
        return c;
    };
    const events = [];
    const b = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, spawnCar,
        carSink: () => Promise.resolve('plug:smartx:CarLifeMedia_CF_48_STEREO'),
        onEvent: (l, e, d) => events.push(e + ' ' + d), dspClient: { PcmFilter: PassThrough } });
    let picture = null;
    try {
        b.playing = true; b.frames = 1; b.position = 10; b.frameAt = Date.now(); b.generation = 1;
        b._startCarAudio('/test/v.mp4', 1);
        await sleep(20);
        const dec = spawned[spawned.length - 1];
        assert.ok(dec.args.indexOf('-re') < 0, 'the audio decoder does not follow the wall clock');
        assert.ok(b.pcm, 'the PCM is paced');
        // the picture: one frame every 1/15 s, unless it waits
        picture = setInterval(() => {
            if (b.audioHeld || b.paused) return;
            b.frames++; b.position += 1 / 15; b.frameAt = Date.now();
        }, 1000 / 15);
        dec.stdout.write(Buffer.alloc(BPS * 2));        // the decoder delivers 2 s at once
        await sleep(400);
        const ahead = () => b.pcm.clock - b.position;
        assert.ok(written < BPS * 0.8, 'no burst: ' + (written / BPS).toFixed(2) + ' s handed on after 0.4 s');
        assert.ok(ahead() > 0 && ahead() < 0.25, 'the sound is a short lead ahead of the picture: ' + ahead().toFixed(3));

        // a stall: the picture waits, so does the sound; afterwards it goes on where the picture is
        b._holdAudio(true);
        let before = written;
        await sleep(300);
        assert.strictEqual(written, before, 'nothing handed on while the picture waits');
        b._holdAudio(false);
        await sleep(200);
        assert.ok(written - before < BPS * 0.45, 'no burst after the stall: ' + ((written - before) / BPS).toFixed(2) + ' s');
        assert.ok(ahead() > 0 && ahead() < 0.25, 'still in step after the stall: ' + ahead().toFixed(3));
        assert.deepStrictEqual(events.filter(e => /^audio\.resync/.test(e)), [], 'nothing skipped while in step');

        // a pause: nothing handed on
        b.pause();
        before = written;
        await sleep(150);
        assert.strictEqual(written, before, 'nothing handed on while paused');
        b.pause();
        await sleep(100);
        assert.ok(written > before, 'the sound goes on with Resume');

        // the sound's own stream stalled: the picture is 3 s ahead, the late sound is skipped up to it
        b.position += 3; b.frameAt = Date.now();
        before = written;
        await sleep(60);
        dec.stdout.write(Buffer.alloc(BPS * 4));
        await sleep(250);
        assert.ok(events.some(e => /^audio\.resync skipped=/.test(e)), 'the skip is logged: ' + events.join('; '));
        assert.ok(Math.abs(ahead()) < 0.3, 'in step again after the skip: ' + ahead().toFixed(3));
        assert.ok(written - before < BPS * 0.6, 'the late sound is skipped, not played: ' + ((written - before) / BPS).toFixed(2) + ' s');
    } finally {
        clearInterval(picture);
        b.stop();
    }
    assert.strictEqual(b.pcm, null, 'stopping ends the pacing');
}

function soundOnly() {
    const b = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, onEvent() {} });
    b.playing = true; b.audioOnly = true; b.position = 5; b.clockAt = Date.now();
    const target = b._audioTarget(0.1);
    assert.ok(target >= 5.1 && target < 5.2, 'sound only: up to the position plus the lead');
    b.paused = true;
    assert.strictEqual(b._audioTarget(0.1), null, 'paused: nothing');
    b.paused = false;
    // the position follows the sound in this mode: sound that seems late is played, not skipped
    const out = [], dec = { stdout: { isPaused() { return false; } }, kill() {} };
    const p = b.pcm = { chunks: [Buffer.alloc(4000)], bytes: 4000, clock: 0, rate: 48000, lead: 0.1, done: false, starved: true, skipped: 0 };
    b._pump(p, dec, { write: x => out.push(x) });
    assert.strictEqual(Buffer.concat(out).length, 4000, 'sound only skips nothing');
    assert.strictEqual(p.starved, true, 'less than wanted: the position waits for the sound');
    // a stream that breaks off is not the end of the video
    b.audioDec = dec; p.done = true; p.code = 8;
    b._pump(p, dec, { write() {} });
    assert.strictEqual(b.playing, false);
    assert.strictEqual(b.ended, false, 'a broken stream is not "Finished"');
    assert.strictEqual(b.status, 'Sound stopped');
    assert.ok(/Press Play/.test(b.warning), b.warning);
    // the video mode skips the same late sound
    const v = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, onEvent() {} });
    v.playing = true; v.frames = 30; v.position = 5; v.frameAt = Date.now();
    const q = v.pcm = { chunks: [Buffer.alloc(BPS)], bytes: BPS, clock: 0, rate: 48000, lead: 0.1, done: false, starved: true, skipped: 0 };
    const vout = [];
    v._pump(q, dec, { write: x => vout.push(x) });
    assert.strictEqual(Buffer.concat(vout).length, 0, 'video: 1 s of sound 5 s behind the picture is skipped');
    assert.ok(Math.abs(q.clock - 1) < 1e-9 && q.bytes === 0);
}

/** 0.6.3: a late picture does not stop the sound; the frames whose time has passed are left out. */
async function latePicture() {
    const make = () => {
        const signals = [];
        const b = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, shmDir: os.tmpdir(), onEvent() {} });
        b.fd = fs.openSync(b.path, 'w+');
        b.playing = true; b.fps = 25; b.frameMs = 40; b.frameSize = 10; b.startedAt = 10; b.frames = 50; b.position = 12;
        b.frameAt = Date.now(); b.due = Date.now(); b.status = 'Playing';
        b.source = { type: 'local', path: '/v.mp4' };
        b.audioDec = { kill: sig => signals.push(sig) }; b.audioOut = { service: true, kill() {} };
        b.pcm = { chunks: [], bytes: 4000, clock: 12.3, rate: 48000, lead: 0.3, done: false, starved: false, skipped: 0, timer: null };
        return { b, signals };
    };
    let { b, signals } = make();
    b._tick();                                              // nothing decoded in time
    assert.strictEqual(b.status, 'Playing', 'the video is not stopped');
    const t0 = b._audioTarget(0.3);
    await sleep(300);
    const went = b._audioTarget(0.3) - t0;
    assert.ok(went > 0.25 && went < 0.45, 'the sound goes on meanwhile: ' + went.toFixed(3));
    assert.deepStrictEqual(signals, [], 'its decoder is not held');
    b._onData(Buffer.alloc(4));                             // part of a frame changes nothing
    assert.ok(b.coastTimer && b.timer === null && b.lates === 1);
    b._onData(Buffer.alloc(156));                           // 16 frames at once
    await sleep(15);
    assert.ok(b.skipped >= 6 && b.skipped <= 11, 'about 0.3 s of frames left out: ' + b.skipped);
    assert.ok(Math.abs(b.position - (12 + (b.frames - 50 + b.skipped) / 25)) < 1e-9, 'the position counts them');
    const clock = b._audioTarget(0) - b.position;
    assert.ok(clock >= 0 && clock < 0.09, 'the picture is back where the sound is: ' + clock.toFixed(3));
    assert.strictEqual(b.hitches, 0);
    b.pcm = null; b.dispose();

    // longer than COAST_MS: both wait, and the picture goes on where the sound stopped
    ({ b, signals } = make());
    b.due = Date.now() - COAST_MS - 50; b.pcm.clock = 13.34;
    b._tick();
    assert.strictEqual(b.status, 'Buffering...');
    assert.deepStrictEqual(signals, ['SIGSTOP']);
    assert.strictEqual(b.toSkip, 33, '1.34 s at 25 fps');
    b._onData(Buffer.alloc(10 * 40));                       // 33 left out, 7 wait: not yet 0.3 s
    assert.strictEqual(b.queue.length, 7); assert.strictEqual(b.timer, null);
    b._onData(Buffer.alloc(10));
    assert.ok(b.timer !== null, '0.3 s there: the picture goes on');
    b._tick();
    assert.ok(Math.abs(b.position - (12 + 34 / 25)) < 1e-9, 'where the sound stopped: ' + b.position);
    // and for a while after it every empty queue holds the sound at once: a slow decoder is not made up for
    signals.length = 0; b.queue = [];
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    b._tick();
    assert.strictEqual(b.status, 'Buffering...'); assert.strictEqual(b.toSkip, 0);
    assert.deepStrictEqual(signals, ['SIGSTOP']);
    b.pcm = null; b.dispose();

    // a decoder that stays behind ends there too, although its frames still come one by one
    ({ b, signals } = make());
    b.due = Date.now() - COAST_MS - 100; b.queue = [Buffer.alloc(10)];
    b._tick();
    assert.strictEqual(b.status, 'Buffering...', 'not late for ever');
    b.pcm = null; b.dispose();

    // without sound nothing goes on and nothing is left out
    ({ b } = make());
    b.pcm = null; b.audioOut = b.audioDec = null;
    b._tick();
    assert.strictEqual(b.status, 'Buffering...'); assert.strictEqual(b.toSkip, 0);
    b.dispose();
}

/** 0.6.3: the car's PCM Output is asked for more sound in reserve, and the lead follows what it says. */
async function reserve() {
    let request = null, out = null;
    const b = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, onEvent() {}, dspClient: { PcmFilter: PassThrough },
        carSink: () => Promise.resolve('plug:smartx:CarLifeMedia_CF_48_STEREO'),
        spawnCar: (cmd, device, socket, extra) => {
            request = extra; out = new EventEmitter();
            out.stdin = new PassThrough(); out.stdout = new PassThrough(); out.stderr = new PassThrough(); out.kill = () => {};
            return out;
        } });
    b.playing = true; b.frames = 1; b.position = 5; b.frameAt = Date.now(); b.generation = 1;
    b._startCarAudio('/test/v.mp4', 1);
    await sleep(20);
    assert.deepStrictEqual(request, { targetMs: CAR_TARGET_MS });
    assert.strictEqual(b.pcm.lead, 0.1, 'until it answers: as before');
    out.stdout.write('{"targetFrames":4608,"starved":0}\n');
    await sleep(5);
    assert.ok(Math.abs(b.pcm.lead - 0.1) < 1e-9, 'PCM Output 0.4: its 96 ms');
    out.stdout.write('{"targetFrames":144'); out.stdout.write('00,"starved":2}\n');
    await sleep(5);
    assert.ok(Math.abs(b.pcm.lead - 0.304) < 1e-9, 'PCM Output 0.5: 300 ms (a line in two parts): ' + b.pcm.lead);
    assert.strictEqual(b.soundGaps, 2, 'counted for the log');
    b.stop();
}

function decoderArgs() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vhub-sync-'));
    const b = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: '/test/aplay', resolver: null, shmDir: dir,
        mediaProxyProvider: () => 'http://127.0.0.1:9', onEvent() {} });
    try {
        b._decode('https://video.example.invalid/v', 30, 640, 'off', b.generation);
        let args = spawned[spawned.length - 1].args;
        const input = args.indexOf('-i');
        assert.ok(contains(args, ['-threads', '2']) >= 0 && contains(args, ['-threads', '2']) < input, 'two decoder threads: ' + args.join(' '));
        assert.ok(contains(args, ['-filter_threads', '1']) > input, 'one filter thread');
        const retry = contains(args, HTTP_RETRY);
        assert.ok(retry >= 0 && retry < input, 'online: ffmpeg reconnects (' + args.join(' ') + ')');
        assert.ok(HTTP_RETRY.indexOf('5xx') >= 0, 'also after a server error');
        assert.ok(b.memTimer, 'the memory watch runs while a video plays');
        b.stop();
        assert.strictEqual(b.memTimer, null, 'and stops with it');
        b._decode('/media/usb/v.mp4', 0, 640, 'off', b.generation);
        args = spawned[spawned.length - 1].args;
        assert.ok(args.indexOf('-reconnect') < 0, 'a local file: no reconnect options');
        assert.ok(contains(args, ['-threads', '2']) >= 0);
        b.stop();
        // the audio decoder: the same reconnect options online, none for a file; aplay gets its buffer
        b.playing = true; b.frames = 1;
        b._startAudio('https://video.example.invalid/v', 12);
        const audio = spawned[spawned.length - 2].args, aplay = spawned[spawned.length - 1].args;
        assert.ok(contains(audio, HTTP_RETRY) >= 0 && audio.indexOf('-re') < 0, audio.join(' '));
        assert.ok(contains(aplay, ['-B', '200000']) >= 0, aplay.join(' '));
        b._stopAudio();
        b._startAudio('/media/usb/v.mp4', 12);
        assert.ok(spawned[spawned.length - 2].args.indexOf('-reconnect') < 0);
        b.stop();
    } finally {
        b.stop();
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
}

async function streamRetry() {
    const events = [];
    const b = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, streamRetryMs: 5,
        onEvent: (l, e, d) => events.push(e + ' ' + d) });
    const starts = [];
    b.start = (source, at, width, audio, retry) => starts.push([source.id, Math.round(at), width, audio, retry]);
    const source = { type: 'youtube', id: 'abcdefghijk' };
    const broke = (at) => {
        b.source = source; b.request = { width: 640, audio: 'car' };
        b.playing = true; b.frames = 30; b.startedAt = at - 2; b.position = at;
        b.exitCode = 8; b.stderrText = 'Error opening input: Server returned 5XX Server Error reply'; b.error = '';
        b._finish();
    };
    broke(74);
    assert.strictEqual(b.status, 'Reconnecting...');
    assert.strictEqual(b.error, '', 'no error shown while it reconnects');
    await sleep(30);
    assert.deepStrictEqual(starts, [['abcdefghijk', 74, 640, 'car', true]], 'looked up again, on from where it stopped');
    broke(90);
    await sleep(30);
    assert.strictEqual(starts.length, 2);
    broke(95);
    await sleep(30);
    assert.strictEqual(starts.length, 2, 'not endlessly: twice per video');
    assert.strictEqual(b.status, 'Decoder stopped');
    assert.ok(/5XX/.test(b.error), b.error);
    assert.strictEqual(events.filter(e => /^youtube\.stream_retry/.test(e)).length, 2);

    // Stop while it waits: nothing starts
    const c = new VideoBridge(log, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, streamRetryMs: 5, onEvent() {} });
    const cs = [];
    c.start = () => cs.push(1);
    c.source = source; c.playing = true; c.frames = 10; c.position = 20; c.exitCode = 8;
    c._finish();
    c.stop();
    await sleep(30);
    assert.strictEqual(cs.length, 0, 'Stop cancels the reconnect');
    // a local file that fails is not retried
    c.source = { type: 'file', path: '/media/usb/v.mp4' }; c.playing = true; c.frames = 10; c.exitCode = 1;
    c._finish();
    await sleep(30);
    assert.strictEqual(cs.length, 0, 'local files are not retried');
}

function memory() {
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'apps', 'mgu_video_hub', 'app.json'), 'utf8'));
    assert.strictEqual(spec.memoryKB, 393216, 'Video Hub asks for 384 MB (the decoders add about 80 MB to Node)');
    const build = fs.readFileSync(path.join(__dirname, '..', 'kit', 'tools', 'build.py'), 'utf8');
    assert.ok(/'memoryThresholdKB': spec\.get\('memoryKB'/.test(build), 'memoryKB becomes the package memoryThresholdKB');
    const gc = collector();
    assert.strictEqual(typeof gc, 'function', 'the collector is available at run time');
    gc();
}

async function main() {
    fakeSpawn();
    try {
        await pacer();
        soundOnly();
        await latePicture();
        await reserve();
        decoderArgs();
        await streamRetry();
        memory();
    } finally { cp.spawn = original; }
    console.log('Video Hub sync tests passed: sound paced by the picture, no burst after stall or pause, late sound skipped, ' +
        'a late picture keeps the sound, reserve in the car\'s output, reconnect options, YouTube re-resolve on a broken stream, 384 MB limit');
}
main().catch(e => { console.error(e); process.exit(1); });
