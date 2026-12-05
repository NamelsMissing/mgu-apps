'use strict';
// Native snapshot bridge, Node side: layout, checksum, atomic publish by the service.
// `node tests/equalizer_snapshot.test.js --fixture DIR` additionally writes
// cross-language fixtures that experiments/carplay_alsa/test_eq_snapshot.c reads.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Core = require('../native/equalizer-dsp/core');
const Snapshot = require('../native/equalizer-dsp/snapshot');
const { Service } = require('../native/equalizer-dsp/server');
let tests = 0;
function test(name, fn) { fn(); console.log('PASS ' + name); tests++; }
function remove(p) {
    if (!fs.existsSync(p)) return;
    if (fs.statSync(p).isDirectory()) { fs.readdirSync(p).forEach((n) => remove(path.join(p, n))); fs.rmdirSync(p); }
    else fs.unlinkSync(p);
}
function boosted() {
    const c = Core.defaults(); c.enabled = true; c.autoHeadroom = false; c.preampDb = -1.5;
    c.bands[0] = { frequencyHz: 32, gainDb: 6, q: 0.7, type: 'lowshelf' };
    c.bands[7].gainDb = -3.5;
    c.bands[14] = { frequencyHz: 12000, gainDb: 2, q: 2, type: 'highshelf' };
    return c;
}
function legacy() {
    return { enabled: true, autoHeadroom: true, preampDb: 0,
        bands: Core.LEGACY_FREQUENCIES.map((frequencyHz) => ({ frequencyHz, gainDb: frequencyHz === 100 ? 6.5 : 0, q: 1, type: 'peak' })) };
}
const reseal = (b) => { b.writeUInt32LE(Snapshot.crc32(b, 0, 552), 552); return b; };

test('CRC-32 matches the IEEE check value', () => {
    assert.strictEqual(Snapshot.crc32(Buffer.from('123456789'), 0, 9), 0xCBF43926);
});
test('layout v2 is 556 bytes with magic, size, flags, band count and types', () => {
    const b = Snapshot.encode(boosted(), 42);
    assert.strictEqual(b.length, 556);
    assert.strictEqual(b.toString('latin1', 0, 8), 'MGEQSNP1');
    assert.strictEqual(b.readUInt32LE(8), 2);
    assert.strictEqual(b.readUInt32LE(12), 556);
    assert.strictEqual(b.readUInt32LE(16), 42);
    assert.strictEqual(b.readUInt32LE(20), 1);
    assert.strictEqual(b.readDoubleLE(24), -1.5);
    assert.strictEqual(b.readUInt32LE(32), 15);
    assert.strictEqual(b.readDoubleLE(40), 32);
    assert.strictEqual(b.readDoubleLE(40 + 8), 6);
    assert.strictEqual(b.readUInt32LE(40 + 24), 1);
    assert.strictEqual(b.readDoubleLE(40 + 14 * 32), 12000);
    assert.strictEqual(b.readUInt32LE(40 + 14 * 32 + 24), 2);
    assert(b.slice(40 + 15 * 32, 552).every((x) => x === 0), 'unused slot is zero');
});
test('decode round-trips the validated configuration', () => {
    const d = Snapshot.decode(Snapshot.encode(boosted(), 7));
    assert.strictEqual(d.revision, 7); assert.strictEqual(d.layout, 2);
    assert.deepStrictEqual(d.config, Core.validate(boosted()));
    assert.deepStrictEqual(Snapshot.decode(Snapshot.encode(Core.defaults(), 0)).config, Core.defaults());
    const three = Core.defaults(); three.bands = three.bands.slice(4, 7);
    assert.deepStrictEqual(Snapshot.decode(Snapshot.encode(three, 1)).config.bands, three.bands);
});
test('layout v1 (service 0.2.x) is still decoded as seven peaking bands', () => {
    const b = Snapshot.encodeV1(legacy(), 4);
    assert.strictEqual(b.length, 204);
    const d = Snapshot.decode(b);
    assert.strictEqual(d.layout, 1); assert.strictEqual(d.revision, 4);
    assert.deepStrictEqual(d.config, Core.validate(legacy()));
    assert.throws(() => Snapshot.encodeV1(Core.defaults(), 1), /7 peaking/);
});
test('corrupt, truncated, unknown-flag, unknown-type and out-of-range snapshots are rejected', () => {
    const good = Snapshot.encode(boosted(), 3);
    const flip = Buffer.from(good); flip[44] ^= 1;
    assert.throws(() => Snapshot.decode(flip), /checksum/);
    assert.throws(() => Snapshot.decode(good.slice(0, 552)), /size/);
    const magic = reseal(Buffer.from(good)); magic[0] = 0x4E; reseal(magic);
    assert.throws(() => Snapshot.decode(magic), /layout/);
    const layout = Buffer.from(good); layout.writeUInt32LE(1, 8); reseal(layout);
    assert.throws(() => Snapshot.decode(layout), /layout/);
    const flags = Buffer.from(good); flags.writeUInt32LE(5, 20); reseal(flags);
    assert.throws(() => Snapshot.decode(flags), /flags/);
    const range = Buffer.from(good); range.writeDoubleLE(13, 48); reseal(range);
    assert.throws(() => Snapshot.decode(range), /band/);
    const count = Buffer.from(good); count.writeUInt32LE(17, 32); reseal(count);
    assert.throws(() => Snapshot.decode(count), /count/);
    const type = Buffer.from(good); type.writeUInt32LE(3, 40 + 24); reseal(type);
    assert.throws(() => Snapshot.decode(type), /type/);
    const slot = Buffer.from(good); slot.writeUInt32LE(14, 32); reseal(slot);
    assert.throws(() => Snapshot.decode(slot), /slot/);
    assert.throws(() => Snapshot.encode(boosted(), -1), /revision/);
});
test('service publishes the snapshot on start and after every set', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-snap-')), runtime = path.join(root, 'run');
    try {
        const service = new Service({ runtime, stateFile: path.join(root, 'data', 'settings.json'), carplay: false });
        service.publishSnapshot();
        const file = path.join(runtime, Snapshot.FILE_NAME);
        let d = Snapshot.decode(fs.readFileSync(file));
        assert.strictEqual(d.revision, 0); assert.strictEqual(d.config.enabled, false);
        const status = service.set(boosted(), 0);
        d = Snapshot.decode(fs.readFileSync(file));
        assert.strictEqual(d.revision, 1);
        assert.deepStrictEqual(d.config, Core.validate(boosted()));
        assert.strictEqual(status.nativeSnapshot.revision, 1);
        assert.strictEqual(status.nativeSnapshot.error, '');
        assert.strictEqual(status.stockCarPlayRouted, false);
        assert.ok(!fs.existsSync(file + '.tmp'));
        assert.strictEqual(fs.statSync(file).mode & 0o777, 0o640);
    } finally { remove(root); }
});
test('a world-readable public copy is published for the CarPlay process', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-snap-')), runtime = path.join(root, 'run'), pub = path.join(root, 'pub');
    const umask = process.umask(0o007);
    try {
        const service = new Service({ runtime, publicRuntime: pub, stateFile: path.join(root, 'data', 'settings.json'), carplay: false });
        const status = service.set(boosted(), 0);
        const file = path.join(pub, Snapshot.FILE_NAME);
        assert.deepStrictEqual(fs.readFileSync(file), fs.readFileSync(path.join(runtime, Snapshot.FILE_NAME)));
        assert.strictEqual(Snapshot.decode(fs.readFileSync(file)).revision, 1);
        assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644);
        assert.strictEqual(fs.statSync(pub).mode & 0o777, 0o755);
        assert.strictEqual(fs.statSync(path.join(runtime, Snapshot.FILE_NAME)).mode & 0o777, 0o640);
        assert.strictEqual(status.nativeSnapshot.publicFile, file);
        assert.strictEqual(status.nativeSnapshot.publicError, '');
    } finally { process.umask(umask); remove(root); }
});
test('an unwritable runtime directory is reported, not fatal', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-snap-')), blocker = path.join(root, 'run');
    try {
        fs.writeFileSync(blocker, 'not a directory');
        const service = new Service({ runtime: blocker, stateFile: path.join(root, 'settings.json'), carplay: false });
        const status = service.set(boosted(), 0);
        assert.strictEqual(status.revision, 1);
        assert.ok(status.nativeSnapshot.error.length > 0);
        assert.strictEqual(status.nativeSnapshot.revision, null);
    } finally { remove(root); }
});

const at = process.argv.indexOf('--fixture');
if (at > 0) {
    const dir = process.argv[at + 1];
    fs.writeFileSync(path.join(dir, 'boost.snapshot'), Snapshot.encode(boosted(), 42));
    fs.writeFileSync(path.join(dir, 'neutral.snapshot'), Snapshot.encode(Core.defaults(), 0));
    fs.writeFileSync(path.join(dir, 'legacy-v1.snapshot'), Snapshot.encodeV1(legacy(), 4));
    const three = Core.defaults(); three.bands = three.bands.slice(4, 7);
    fs.writeFileSync(path.join(dir, 'three.snapshot'), Snapshot.encode(three, 9));
    // Auto headroom must be identical in C (eq_dsp.c) and JS (core.js).
    const curve = boosted(); curve.autoHeadroom = true; curve.bands[2].gainDb = 4.5; curve.bands[3].gainDb = 5; curve.bands[9].gainDb = 3;
    fs.writeFileSync(path.join(dir, 'curve.snapshot'), Snapshot.encode(curve, 11));
    fs.writeFileSync(path.join(dir, 'curve.headroom'), String(Core.headroom(curve)) + '\n');
    console.log('Fixtures written to ' + dir);
}
console.log(tests + ' snapshot tests passed');
