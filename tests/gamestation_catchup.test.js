'use strict';
// GameStation 0.19.3 (issue #25): the app held up for 0.16 s must not cost sound. The clock is kept, the missed
// frames follow without a picture and every sample of the time played arrives. Also: the reserve GameStation asks
// PCM Output for. Runs on any Linux (the emulator is a stand-in).
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const {RetroGame, CATCH_UP} = require('../apps/mgu_gamestation/retro_core');
const {spawnService} = require('../apps/mgu_gamestation/audio_socket');
const {CAR_TARGET_MS} = require('../apps/mgu_gamestation/audio');

const CHILD = `#!${process.execPath}
'use strict';
let buf = Buffer.alloc(0), started = false;
const header = w => { const b = Buffer.alloc(24); w.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4)); return b; };
process.stdin.on('data', part => {
    buf = Buffer.concat([buf, part]);
    if (!started) {
        if (buf.length < 8 || buf.length < 8 + buf.readUInt32LE(0)) return;
        buf = buf.slice(8 + buf.readUInt32LE(0));
        started = true;
        process.stdout.write(header([1, 60000, 48000, 0, 0, 0]));
    }
    while (buf.length >= 8) {
        const skip = buf.readUInt32LE(0) >= 0x80000000;
        buf = buf.slice(8);
        process.stdout.write(Buffer.concat([header([2, skip ? 0 : 2, skip ? 0 : 2, 800, 0, 0]), Buffer.alloc(skip ? 0 : 16, 255), Buffer.alloc(3200)]));
    }
});
`;
const block = ms => { const end = Date.now() + ms; while (Date.now() < end); };

/** Plays for `ms` with the app held up `held` ms every 500 ms: how far the sound is behind the clock at the end. */
function play(helper, ms, held) {
    return new Promise((resolve, reject) => {
        let first = 0, samples = 0, holds = 0;
        const game = new RetroGame('snes', Buffer.alloc(64), () => {}, {name: 't.sfc', helper, canSkip: true, canRun: () => true,
            pads: () => [{}, {}], onError: message => reject(new Error(message)),
            onFrame: audio => { if (!first) first = Date.now(); samples += audio.left.length; }});
        const timer = setInterval(() => { holds++; block(held); }, 500);
        setTimeout(() => {
            clearInterval(timer);
            const pacing = game.pacing(), missing = Date.now() - first - samples / 48;
            game.stop();
            resolve({holds, missing, pacing});
        }, ms);
        game.tick();
    });
}

function requested() {
    const socket = path.join(os.tmpdir(), 'gs-catchup-' + process.pid + '.sock');
    return new Promise((resolve, reject) => {
        const server = net.createServer(client => client.once('data', d => { client.destroy(); server.close(); resolve(JSON.parse(String(d).split('\n')[0])); }));
        server.on('error', reject);
        server.listen(socket, () => spawnService('play', 'x', socket, {targetMs: CAR_TARGET_MS}).on('error', () => {}));
    });
}

async function test() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-catchup-')), helper = path.join(dir, 'helper');
    fs.writeFileSync(helper, CHILD, {mode: 0o755});
    try {
        const r = await play(helper, 2700, 160);
        assert.ok(r.holds >= 4, 'held up ' + r.holds + ' times');
        assert.strictEqual(r.pacing.resyncs, 0, 'the clock is kept');
        assert.ok(r.pacing.skipped > 0, 'the missed frames run without a picture');
        assert.ok(Math.abs(r.missing) < 120, 'no sound is lost: ' + Math.round(r.missing) + ' ms behind after ' + r.holds + ' hold-ups');
        assert.ok(CATCH_UP * 1000 / 60 < 250, 'a stall of a quarter of a second still restarts the clock');
        assert.deepStrictEqual(await requested(), {cmd: 'play', device: 'x', targetMs: CAR_TARGET_MS});
        assert.ok(CAR_TARGET_MS >= 96 && CAR_TARGET_MS <= 400, 'within what PCM Output takes');
        console.log('ok: GameStation makes up for a held-up app without losing sound, and asks for ' + CAR_TARGET_MS + ' ms in reserve');
    } finally {
        fs.unlinkSync(helper);
        fs.rmdirSync(dir);
    }
}

if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {test};
