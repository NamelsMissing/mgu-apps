'use strict';

// GameStation 0.11.0: the running game on the instrument cluster / HUD (cluster-render video layers).
const assert = require('assert');
const fs = require('fs');
const {EventEmitter} = require('events');
const frames = require('../apps/mgu_gamestation/mirror_frames');
const {ScreenMirror, fit} = require('../apps/mgu_gamestation/screen_mirror');

// Sizes: whole-number reductions to at most 640 x 480, width % 4, height even.
assert.deepStrictEqual(frames.plan(256, 224), {step: 1, w: 256, h: 224});
assert.deepStrictEqual(frames.plan(1536, 576), {step: 3, w: 512, h: 192}, 'DS side by side');
assert.deepStrictEqual(frames.plan(960, 712), {step: 2, w: 480, h: 356}, 'N64 enlarged three times');
assert.deepStrictEqual(frames.plan(160, 144), {step: 1, w: 160, h: 144});
// 4:3 game on the 800 x 480 HUD keeps its aspect.
assert.deepStrictEqual(fit(800, 480, 320, 240), {x: 80, y: 0, w: 640, h: 480});
assert.deepStrictEqual(fit(1088, 480), {x: 118, y: 0, w: 852, h: 480}, 'without a size: 16:9 as in Video Hub');

// RGBA (JS cores): red picture -> full-range BT.601 I420.
const rgba = Buffer.alloc(256 * 224 * 4);
for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 255; rgba[i + 3] = 255; }
const pic = frames.fromRgba(rgba, 256, 224);
assert.deepStrictEqual([pic.w, pic.h, pic.frame.length], [256, 224, 256 * 224 * 3 / 2]);
assert.deepStrictEqual([pic.frame[0], pic.frame[256 * 224], pic.frame[256 * 224 + 128 * 112]], [76, 85, 255]);

// /dev/shm frame file (native cores): newest slot, decimated, read once per sequence number.
const file = '/tmp/mgu-video-mirrortest-' + process.pid;
const W = 960, H = 712, size = W * H * 3 / 2, head = Buffer.alloc(64);
[0x4656474d, 1, W, H, 7, 2, 3, 0, 1, 0].forEach((v, i) => head.writeUInt32LE(v, i * 4));
const body = Buffer.alloc(3 * size, 16);
body.fill(200, 2 * size, 2 * size + W * H);   // slot 2: bright luma
fs.writeFileSync(file, Buffer.concat([head, body]));
const state = {};
const small = frames.fromVideoFile(file, state);
assert.deepStrictEqual([small.w, small.h, small.seq], [480, 356, 7]);
assert.strictEqual(small.frame[0], 200, 'slot from the header');
assert.strictEqual(small.frame[480 * 356], 16, 'chroma');
assert.strictEqual(frames.fromVideoFile(file, state), null, 'same frame not sent twice');
frames.close(state);
fs.unlinkSync(file);

// The mirror makes a layer per output with the game's size and forwards frames (fake cluster-render).
class Fake extends EventEmitter {
    constructor(app) { super(); this.app = app; this.targets = 'map:1088x480,hud:800x480'; this.backend = 'id7'; this.layers = []; this.frames = 0; }
    connect() { setImmediate(() => this.emit('ready')); }
    video(o) { this.layers.push(o); return this.layers.length; }
    frame() { this.frames++; return true; }
    drop() {} close() {}
}
let now = 1000, client = null;
const m = new ScreenMirror({client: app => (client = new Fake(app)), now: () => now});
m.configure('hud');
m.setActive(true);
setImmediate(() => {
    assert.strictEqual(client.app, 'mgu_gamestation');
    m.frame(pic.frame, pic.w, pic.h);
    assert.strictEqual(client.layers.length, 1);
    const l = client.layers[0];
    assert.deepStrictEqual([l.target, l.vw, l.vh, l.w, l.h], ['hud', 256, 224, 548, 480], 'HUD layer keeps 8:7');
    now += 100; m.frame(pic.frame, pic.w, pic.h);
    assert.strictEqual(client.frames, 2);
    assert.ok(/Shown|Waiting/.test(m.rows()[1].value));
    m.setActive(false);
    assert.strictEqual(m.rows()[1].value, 'Shows while a game runs (parked)');
    m.configure('off');
    assert.strictEqual(m.rows()[1].value, 'Off (Settings > Also show game on)');
    m.close();
    console.log('ok: cluster / HUD mirror: RGBA and /dev/shm frames to small I420, aspect-kept layers, settings text');
});
