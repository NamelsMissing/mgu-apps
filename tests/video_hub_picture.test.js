'use strict';
// Video Hub 0.5.0: picture brightness, the video's own frame rate, frames put together without garbage,
// a slow MGU going on at 15 fps, and cluster frames written into reused buffers.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const v = require('../apps/mgu_video_hub/video_bridge');
const P = require('../apps/mgu_video_hub/picture');
const { ClusterRender } = require('../apps/mgu_video_hub/cluster_render_client');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(test, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (test()) return; await sleep(20); }
    assert.fail('Timed out waiting for ' + what);
}

function brightness() {
    const pic = new P.Picture();
    const frame = () => { const f = Buffer.alloc(64 * 36 * 3 / 2, 128); f.fill(70, 0, 64 * 36); f[0] = 16; f[1] = 235; return f; };
    let f = frame();
    pic.set('original', 3); pic.apply(f, 64 * 36);
    assert.deepStrictEqual(f, frame(), 'Original: the picture as decoded');
    pic.set('manual', 0); f = frame(); pic.apply(f, 64 * 36);
    assert.deepStrictEqual(f, frame(), 'manual 0: unchanged');
    pic.set('manual', 3); f = frame(); pic.apply(f, 64 * 36);
    assert.ok(f[2] > 70 + 15, 'manual +3 lifts the mid-tones: ' + f[2]);
    assert.strictEqual(f[0], 16, 'black stays black'); assert.strictEqual(f[1], 235, 'white stays white');
    assert.strictEqual(f[64 * 36], 128, 'colour (U, V) untouched');
    pic.set('manual', -3); f = frame(); pic.apply(f, 64 * 36);
    assert.ok(f[2] < 70 - 10 && f[1] < 235, 'manual -3 darkens, also the white a little: ' + f[2] + ' / ' + f[1]);
    pic.set('manual', 9);
    assert.strictEqual(pic.level, P.LEVEL_MAX, 'levels are kept within -5..+5');
    assert.strictEqual(pic.label(), '+5');
    // automatic: a dark scene is lifted over about half a second, a bright one stays as it is
    pic.set('auto', 0);
    const dark = () => Buffer.alloc(64 * 36 * 3 / 2, 40);
    let out = 40;
    for (let i = 0; i < 30; i++) { f = dark(); pic.apply(f, 64 * 36); if (i === 0) assert.ok(f[5] <= 42, 'no jump on the first frame: ' + f[5]); out = f[5]; }
    assert.ok(out > 50, 'a dark scene is lifted: ' + out);
    for (let i = 0; i < 80; i++) { f = Buffer.alloc(64 * 36 * 3 / 2, 180); pic.apply(f, 64 * 36); }
    assert.strictEqual(f[5], 180, 'a bright scene stays as it is');
    assert.strictEqual(pic.label(), 'Auto');
    assert.strictEqual(P.autoGamma(0.6), 1);
    assert.ok(P.autoGamma(0) >= 0.59 && P.autoGamma(0) < 0.61);
}

async function frameRate(dir) {
    // ffmpeg names the rate it delivers; the player paces at that rate
    const b = new v.VideoBridge({ warn() {} }, { ffmpeg: '/x/ffmpeg', aplay: null, resolver: null, onEvent() {} });
    b.fps = 0;
    b.stderrText = '[info] Input #0, mov\n[info]   Stream #0:0: Video: h264, 1280x720, 59.94 fps, 59.94 tbr\n' +
        '[info] Output #0, rawvideo, to \'pipe:1\':\n[info]   Stream #0:0(und): Video: rawvideo (I420 / 0x30323449), yuv420p, 640x360, q=2-31, 66288 kb/s, 23.98 fps, 23.98 tbn (default)\n';
    b._readRate();
    assert.strictEqual(b.fps, 23.98, 'the output\'s rate, not the input\'s');
    assert.strictEqual(v.errorText('[in#0 @ 0x1] [error] Error opening input: Server returned 5XX\n[info] other\n[fatal] Error opening input files\n'),
        '[in#0 @ 0x1] Error opening input: Server returned 5XX Error opening input files');
    assert.strictEqual(v.errorText('[info] Stream mapping\n'), '', 'no error lines: no error text');
    assert.strictEqual(v.errorText('/x.mkv: Invalid data found\n'), '/x.mkv: Invalid data found', 'loglevel error: as it is');

    // a real decoder: a 23.98 fps film plays at 23.98, Settings > Frame rate 15 at 15
    const encoder = v.executable('ffmpeg');
    if (!encoder) { console.log('Skipping frame rate playback: ffmpeg missing'); return; }
    const ffmpeg = process.env.VIDEO_HUB_TEST_DECODER || encoder;
    const movie = path.join(dir, 'film.mp4');
    cp.execFileSync(encoder, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24000/1001', '-t', '6', '-c:v', 'mpeg4', '-y', movie]);
    for (const [mode, want] of [['auto', 23.98], ['15', 15]]) {
        const events = [], buffers = new Set();
        const p = new v.VideoBridge({ warn() {} }, { ffmpeg, resolver: null, aplay: null, shmDir: dir, frameRate: mode,
            onEvent: (l, e, d) => events.push(e + ' ' + d), onFrame: f => buffers.add(f) });
        p.start({ type: 'local', path: movie }, 1, 640, 'off');
        await until(() => p.frames >= 5, 5000, 'frames at ' + mode);
        assert.ok(Math.abs(p.fps - want) < 0.01, mode + ': ' + p.fps);
        const f0 = p.frames, t0 = Date.now();
        await sleep(1000);
        const rate = (p.frames - f0) / ((Date.now() - t0) / 1000);
        assert.ok(Math.abs(rate - want) < 3, mode + ': about ' + want + ' frames a second, got ' + rate.toFixed(1));
        assert.ok(Math.abs(p.position - (1 + p.frames / p.fps)) < 0.01, 'the position follows the rate');
        assert.ok(p.frames >= 15 && buffers.size <= p.queueMax() + 4, p.frames + ' frames in ' + buffers.size + ' reused buffers');
        const queued = new Set(p.queue);
        p.pool.forEach(b2 => assert.ok(!queued.has(b2), 'a pooled buffer is never also queued'));
        if (mode === 'auto') assert.ok(events.some(e => /^decoder\.rate fps=23\.98/.test(e)), events.join('; '));
        p.dispose();
    }
}

function framesWithoutGarbage() {
    const b = new v.VideoBridge({ warn() {} }, { ffmpeg: '/x/ffmpeg', aplay: null, resolver: null, onEvent() {} });
    b.playing = true; b.frameSize = 100; b.child = null; b.fps = 0;
    b._awaitRate = () => {};
    const chunk = n => Buffer.alloc(n, n % 251);
    b._onData(chunk(64)); b._onData(chunk(64)); b._onData(chunk(250));
    assert.strictEqual(b.queue.length, 3, '378 bytes: three whole frames, 78 waiting');
    assert.strictEqual(b.fillAt, 78);
    assert.ok(b.queue.every(f => f.length === 100));
    assert.deepStrictEqual(Array.from(b.queue[0].slice(60, 68)), [64, 64, 64, 64, 64, 64, 64, 64].map((x, i) => i < 4 ? 64 : 64));
    const reused = b.queue[0];
    b.pool.push(b.queue.shift());
    b.queue = [];
    b._onData(chunk(22));                     // completes the frame being filled
    b._onData(chunk(100));                    // a new frame: from the pool
    assert.strictEqual(b.queue[1], reused, 'the next frame is put together in a shown frame\'s buffer');
    b._halt();
}

/** 0.6.2: about 0.8 s of frames may wait; at the start and after a stall the picture waits for 0.3 s of them. */
function buffered() {
    const b = new v.VideoBridge({ warn() {} }, { ffmpeg: '/x/ffmpeg', aplay: null, resolver: null, onEvent() {} });
    b.fps = 0; assert.strictEqual(b.queueMax(), v.QUEUE_FRAMES, 'rate unknown: the old 3 frames');
    b.fps = 25; assert.strictEqual(b.queueMax(), 20, '25 fps: 0.8 s');
    b.fps = 30; assert.strictEqual(b.queueMax(), v.MAX_QUEUE_FRAMES, '30 fps: at most 24 frames');
    b.fps = 15; assert.strictEqual(b.queueMax(), 12);
    b.fps = 25; b.frameMs = 40; b.playing = true; b.frameSize = 10; b.child = null;
    b.refillAt = Date.now();
    for (let i = 0; i < 7; i++) b._onData(Buffer.alloc(10));
    assert.strictEqual(b.timer, null, '7 of 8 frames (0.3 s at 25 fps): the picture still waits');
    assert.ok(b.refillTimer, 'but not longer than REFILL_MS');
    b._onData(Buffer.alloc(10));
    assert.ok(b.timer !== null && !b.refillAt, '0.3 s there: the picture goes on');
    // a stall: the queue ran dry while frames were shown
    clearTimeout(b.timer); b.timer = null; b.queue = []; b.frames = 50;
    b._tick();
    assert.strictEqual(b.status, 'Buffering...');
    assert.ok(b.refillAt > 0 && b.hitches === 1, 'counted, and waits for 0.3 s of frames again');
    b._onData(Buffer.alloc(10));
    assert.strictEqual(b.timer, null, 'one frame after a stall is not enough (it would stall again at once)');
    b.refillAt = Date.now() - 2000;
    b._schedule();
    assert.ok(b.timer !== null, 'after REFILL_MS it goes on with what is there');
    b._halt();
}

function tooSlow() {
    const events = [];
    const b = new v.VideoBridge({ warn() {} }, { ffmpeg: '/x/ffmpeg', aplay: null, resolver: null, onEvent: (l, e) => events.push(e) });
    const starts = [];
    b.start = (source, at, width, audio, retry) => { starts.push([at, retry]); };
    b.source = { type: 'local', path: '/media/usb/film.mp4' }; b.input = '/media/usb/film.mp4';
    b.request = { width: 960, audio: 'car' }; b.fps = 23.98; b.position = 601;
    assert.strictEqual(b._tooSlow(), false); assert.strictEqual(b._tooSlow(), false); assert.strictEqual(b._tooSlow(), false);
    assert.strictEqual(b._tooSlow(), true, 'the fourth stall within 20 s');
    assert.deepStrictEqual(starts, [[601, true]], 'on from where it is');
    assert.strictEqual(b.slowInput, '/media/usb/film.mp4', 'that video goes on at 15 fps');
    assert.ok(/15 fps/.test(b.warning) && events.includes('decoder.too_slow'));
    // a YouTube stream waits for the network instead
    const y = new v.VideoBridge({ warn() {} }, { ffmpeg: '/x/ffmpeg', aplay: null, resolver: null, onEvent() {} });
    y.start = () => assert.fail('a stream is not restarted for stalls');
    y.source = { type: 'youtube', id: 'abcdefghijk' }; y.fps = 30;
    for (let i = 0; i < 6; i++) assert.strictEqual(y._tooSlow(), false);
}

async function clusterFrames() {
    const cr = new ClusterRender('test');
    const written = [];
    cr.sock = { write(m, cb) { written.push(m); if (cb) setImmediate(cb); return true; } };
    cr.connected = true; cr.ready = true;
    const ref = cr.video({ target: 'map', x: 0, y: 0, w: 852, h: 480, vw: 64, vh: 36, fps: 25 });
    written.length = 0;
    const atlas = Buffer.alloc(64 * 36 * 3 / 2, 9);
    assert.strictEqual(cr.frame(ref, atlas, 7), true);
    const m = written[0];
    assert.strictEqual(m.length, 5 + 14 + atlas.length);
    assert.strictEqual(m.readUInt32LE(0), m.length - 4, 'length: type byte and body');
    assert.strictEqual(m[4], 0x46); assert.strictEqual(m.readUInt32LE(5), ref); assert.strictEqual(m.readUInt32LE(9), 7);
    assert.strictEqual(m.readUInt16LE(17), 0, 'no rects: the whole atlas');
    assert.ok(m.slice(19).equals(atlas));
    await sleep(5);                           // the socket took it: its buffer carries the next frame
    cr.frame(ref, Buffer.alloc(atlas.length, 3), 8);
    assert.strictEqual(written[1], m, 'the buffer is reused once written');
    assert.strictEqual(m.readUInt32LE(9), 8); assert.strictEqual(m[19], 3);
    // a busy socket: the newest frame waits, an older waiting one is replaced (and its buffer reused)
    cr.blocked = true;
    cr.frame(ref, Buffer.alloc(atlas.length, 4), 9);
    cr.frame(ref, Buffer.alloc(atlas.length, 5), 10);
    assert.strictEqual(written.length, 2);
    cr.blocked = false; cr._pump();
    assert.strictEqual(written.length, 3);
    assert.strictEqual(written[2].readUInt32LE(9), 10, 'only the newest frame goes');
    assert.strictEqual(written[2][19], 5);
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vhub-pic-'));
    try {
        brightness();
        await frameRate(dir);
        framesWithoutGarbage();
        buffered();
        tooSlow();
        await clusterFrames();
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
    console.log('Video Hub picture tests passed: brightness (original, manual, auto), the video\'s frame rate, ' +
        'pooled frames, 15 fps for a slow MGU, reused cluster frame buffers');
}
main().catch(e => { console.error(e); process.exit(1); });
