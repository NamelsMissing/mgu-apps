'use strict';
// Engine mix ring (native/equalizer-dsp/mix.js): layout shared with mix_ring.h, wrap-around,
// inode kept across reopen, mix.sock handshake and framing, one writer at a time, and the
// CarPlay env file pointing the filter at the ring.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const Mix = require('../native/equalizer-dsp/mix');
const { CarPlay } = require('../native/equalizer-dsp/carplay');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-mix-'));
const rd64 = (b, at) => b.readUInt32LE(at) + b.readUInt32LE(at + 4) * 4294967296;

// ---- ring layout
let clock = 1000;
const ring = new Mix.MixRing(tmp, { capacity: 4096, clock: () => clock });
ring.open();
let file = fs.readFileSync(ring.file);
assert.strictEqual(file.length, Mix.HEADER + 4096 * 4);
assert.strictEqual((fs.statSync(ring.file).mode & 0o777), 0o644, 'CarPlay (other uid) must read it');
assert.strictEqual(file.toString('ascii', 0, 8), 'MGASDRG1');
assert.deepStrictEqual([8, 12, 16, 20, 24].map((o) => file.readUInt32LE(o)), [1, 48000, 2, 4096, 32768]);
const block = (frames, v) => { const b = Buffer.alloc(frames * 4); for (let i = 0; i < frames * 2; i++) b.writeInt16LE(v, i * 2); return b; };
ring.write(block(3000, 100)); clock = 1010; ring.write(block(3000, 200));   // wraps at 4096
file = fs.readFileSync(ring.file);
assert.strictEqual(rd64(file, 32), 6000); assert.strictEqual(rd64(file, 48), 6000); assert.strictEqual(rd64(file, 40), 1010);
assert.strictEqual(file.readInt16LE(Mix.HEADER + 2999 * 4), 100);
assert.strictEqual(file.readInt16LE(Mix.HEADER + 3000 * 4), 200);
assert.strictEqual(file.readInt16LE(Mix.HEADER + ((5999) % 4096) * 4), 200);
ring.setGain(0.5);
assert.strictEqual(fs.readFileSync(ring.file).readUInt32LE(24), 16384);
const ino = fs.statSync(ring.file).ino;
ring.close();
// a restarted service keeps the inode (CarPlay keeps its mapping) and continues the position
const again = new Mix.MixRing(tmp, { capacity: 4096, clock: () => clock });
again.open();
assert.strictEqual(fs.statSync(again.file).ino, ino);
assert.strictEqual(again.wp, 6000);
again.close();
// monotonic clock in ms, the clock the C filter compares against
const m0 = Mix.monoMs(); assert.ok(Number.isInteger(m0) && m0 > 0);

// ---- CarPlay env names the ring
const cp = new CarPlay({ dataDir: tmp, runtimeDir: path.join(tmp, 'run'), libPath: '/x/libmgu_cp_live.so', mixRing: '/run/mgu-equalizer-pub/engine-mix.ring', wazeEnv: path.join(tmp, 'none') });
cp.writeEnv({ environment: '' });
const env = fs.readFileSync(path.join(tmp, 'run', 'carplay.env'), 'utf8');
assert.ok(/^MGU_CP_LIVE_MIX=\/run\/mgu-equalizer-pub\/engine-mix\.ring$/m.test(env), env);

// ---- mix.sock
(async () => {
    const server = new Mix.MixServer(new Mix.MixRing(path.join(tmp), { capacity: 4096 }));
    const sock = path.join(tmp, 'mix.sock');
    const srv = net.createServer((s) => server.handle(s));
    await new Promise((r) => srv.listen(sock, r));
    const connect = (hello) => new Promise((resolve, reject) => {
        const c = net.connect(sock); let got = '';
        c.on('error', reject);
        c.on('data', (d) => { got += d; if (got.indexOf('\n') >= 0) resolve({ c, reply: JSON.parse(got) }); });
        c.on('close', () => resolve({ c, reply: null }));
        c.write(JSON.stringify(hello) + '\n');
    });
    const frame = (pcm) => { const h = Buffer.alloc(4); h.writeUInt32LE(pcm.length, 0); return Buffer.concat([h, pcm]); };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    // wrong format is refused
    let r = await connect({ protocol: 1, format: 's16le', sampleRate: 44100, channels: 2, source: 'x' });
    assert.strictEqual(r.reply, null);
    assert.ok(/48000/.test(server.status().error));

    r = await connect({ protocol: 1, format: 's16le', sampleRate: 48000, channels: 2, source: 'active_sound', gain: 0.25 });
    assert.deepStrictEqual([r.reply.ok, r.reply.capacity, r.reply.rate], [true, 4096, 48000]);
    const before = server.ring.wp;
    r.c.write(Buffer.concat([frame(block(480, 300)), frame(block(480, 300))]));
    await wait(100);
    assert.strictEqual(server.ring.wp - before, 960);
    let st = server.status();
    assert.ok(st.active && st.source === 'active_sound' && st.frames === 960 && st.gain === 0.25, JSON.stringify(st));

    // a second writer replaces the first
    const second = await connect({ protocol: 1, format: 's16le', sampleRate: 48000, channels: 2, source: 'other' });
    await wait(50);
    assert.ok(r.c.destroyed || r.c.readyState !== 'open');
    second.c.write(frame(block(100, 1)));
    await wait(50);
    assert.strictEqual(server.status().source, 'other');
    // bad block size closes the writer
    const bad = Buffer.alloc(4); bad.writeUInt32LE(6, 0);
    second.c.write(Buffer.concat([bad, Buffer.alloc(6)]));
    await wait(50);
    assert.strictEqual(server.status().active, false);
    srv.close(); server.ring.close();
    fs.rmSync ? fs.rmSync(tmp, { recursive: true, force: true }) : null;
    console.log('equalizer mix ring tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
