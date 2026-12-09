'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {RetroGame, mask} = require('../apps/mgu_gamestation/retro_core');
const {validRom, maxRom, byId, validNdsHeader} = require('../apps/mgu_gamestation/core_registry');
const worker = path.join(__dirname, '../native/gamestation-retro/mgu-gamestation-retro');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixtures() {
    const gba = Buffer.alloc(32768);
    gba.writeUInt32LE(0xea00002e, 0); // Branch past the header.
    gba[0xb2] = 0x96;
    // Clear forced blank, write red to the BG palette and loop.
    [0xe59f0018, 0xe3a01000, 0xe1c010b0, 0xe59f0010, 0xe3a0101f,
        0xe1c010b0, 0xeafffffe, 0, 0x04000000, 0x05000000]
        .forEach((word, i) => gba.writeUInt32LE(word, 0xc0 + 4 * i));

    const a26 = Buffer.alloc(4096, 0xea);
    // Set TIA audio, write a background colour, then generate a scanline loop.
    Buffer.from('78a2ff9aa9048515a9078517a9058519a9428509a9028500850285028502a9008500' +
        'a2ff8502cad0fba2048502cad0fb4c14f0', 'hex').copy(a26);
    Buffer.from('00f000f0', 'hex').copy(a26, a26.length - 4);

    const a78 = Buffer.alloc(128 + 32768);
    a78.write('ATARI7800', 1);
    a78.writeUInt32BE(32768, 49);
    a78.write('ACTUAL CART DATA STARTS HERE', 100);
    Buffer.from('4c0080', 'hex').copy(a78, 128);
    Buffer.from('00800080', 'hex').copy(a78, a78.length - 4);

    const pce = Buffer.alloc(8192, 0xea);
    Buffer.from('4c00e0', 'hex').copy(pce);
    Buffer.from('00e000e000e000e000e0', 'hex').copy(pce, pce.length - 10);

    const vb = Buffer.alloc(65536);
    const ws = Buffer.alloc(65536);
    Buffer.from('ebfe', 'hex').copy(ws, ws.length - 16);
    const ngp = Buffer.alloc(32768);
    ngp.write('COPYRIGHT BY SNK CORPORATION');
    ngp.writeUInt32LE(0x200100, 0x1c);
    Buffer.from('68fe', 'hex').copy(ngp, 0x100);
    return {gba, a26, a78, pce, vb, ws, ngp};
}

// tests/fixtures/gamestation_nds_test.c: a scrolling gradient on the top screen (original program).
const NDS_ARM9 = '04d09fe5010000ebfeffffea00003f02090da0e30310a0e30690a0e3ff80a0e300c0a0e300e0a0e3010380e3021981e3' +
    '019389e37f8c88e3c41080e58010a0e30010c0e50103a0e30218a0e3001080e5ffa00ce2b020d9e1c00052e3fcffff1a0030a0e3' +
    '1a25a0e30e50a0e10560a0e10070a0e30240a0e11f1006e21f0b07e2807087e2016086e2810280e1020957e3010080e13e0e20e2' +
    'b200c4e0f5ffff1a013083e2015085e2022c82e2c00053e3edffff1aff001ee30300000a1a25a0e3b280c2e001a05ae2fcffff1a' +
    'b000d9e1c00050e3fcffff0a01c08ce201e08ee2daffffea';
function ndsFixture() {
    const arm9 = Buffer.from(NDS_ARM9, 'hex'), o9 = 0x200, o7 = 0x400, rom = Buffer.alloc(0x20000);
    rom.write('GSTEST', 0, 'ascii');
    rom.write('GSTS00', 12, 'ascii');
    [o9, 0x02000000, 0x02000000, arm9.length, o7, 0x037f8000, 0x037f8000, 4].forEach((v, i) => rom.writeUInt32LE(v, 0x20 + i * 4));
    rom.writeUInt32LE(o7 + 0x200, 0x80);
    rom.writeUInt32LE(0x4000, 0x84);
    rom.writeUInt16LE(require('../apps/mgu_gamestation/core_registry').ndsHeaderCrc(rom), 0x15e);
    arm9.copy(rom, o9);
    rom.writeUInt32LE(0xeafffffe, o7);                       // ARM7: b .
    return rom;
}

/** Run a native core with direct video: frames go to /dev/shm, none through the pipe. */
function playDirect(id, source, options) {
    const file = '/dev/shm/mgu-video-gstest-' + process.pid + '-' + id;
    try { fs.unlinkSync(file); } catch (_) { /* none */ }
    let game, frames = 0, painted = 0, video = null;
    return new Promise((resolve, reject) => {
        game = new RetroGame(id, source, () => { painted++; }, Object.assign({
            name: 'test.' + id, helper: worker, videoFile: file, canRun: () => true, pads: () => [{a: true}, {}],
            onError: message => reject(new Error(id + ': ' + message)),
            onVideo: (f, w, h) => { video = {file: f, w, h}; },
            onFrame: () => {
                if (++frames < 30) return;
                try {
                    const head = Buffer.alloc(64), fd = fs.openSync(file, 'r');
                    fs.readSync(fd, head, 0, 64, 0);
                    const w = head.readUInt32LE(8), h = head.readUInt32LE(12), slot = head.readUInt32LE(20);
                    const y = Buffer.alloc(w * h);
                    fs.readSync(fd, y, 0, y.length, 64 + slot * (w * h * 3 / 2));
                    fs.closeSync(fd);
                    resolve({painted, video, head: Array.from({length: 10}, (_, i) => head.readUInt32LE(i * 4)), y, file});
                } catch (err) { reject(err); }
            },
        }, options));
        game.tick();
    }).then(result => {
        game.stop();
        return wait(game.id === 'nds' ? 2500 : 100).then(() => Object.assign(result, {removed: !fs.existsSync(file)}));
    }, error => { game.stop(); throw error; });
}

function nesBattery(mapper) {
    const rom = Buffer.alloc(16 + 0x8000 + 0x2000);
    rom.write('NES\x1a', 0, 'binary');
    rom[4] = 2; rom[5] = 1;
    rom[6] = (mapper << 4) | 2; rom[8] = 1;
    // Write one SRAM byte, then repeatedly store P1's A bit in the next byte.
    Buffer.from('a9428d0060a9018d1640a9008d1640ad164029018d01604c05e0', 'hex').copy(rom, 16 + 0x6000);
    rom.writeUInt16LE(0xe000, 16 + 0x7ffc);
    return rom;
}

function play(id, bytes, save) {
    let game, run = true, frames = 0, image, sound;
    return new Promise((resolve, reject) => {
        const paint = (pixels, w, h) => { image = {pixels, w, h}; };
        const options = {
            name: 'test.' + id, helper: worker, save, canRun: () => run, pads: () => [{a: true}, {left: true}],
            onError: message => reject(new Error(id + ': ' + message)),
            onFrame: pcm => {
                try {
                    assert.ok(image && image.pixels.length === image.w * image.h * 4);
                    assert.strictEqual(image.pixels[3], 255);
                    assert.ok(pcm && pcm.left.length === pcm.right.length && pcm.left.length > 100);
                    if (pcm.left.some(value => value !== 0)) sound = true;
                    if (++frames === 8) {
                        run = false;
                        game.releaseInput();
                        const last = frames;
                        wait(55).then(() => {
                            assert.strictEqual(frames, last, 'no frames while held');
                            run = true;
                            game.tick();
                        }).catch(reject);
                    }
                    if (frames === 14) resolve({image, sound, battery: game.sram()});
                } catch (err) { reject(err); }
            },
        };
        game = id === 'nes' ? byId.nes.create(bytes, paint, options) : new RetroGame(id, bytes, paint, options);
        assert.ok(game.asynchronous, 'test runs the native backend');
        game.tick();
    }).then(result => { game.stop(); return result; }, error => { game.stop(); throw error; });
}

async function test() {
    assert.strictEqual(maxRom('gba'), 32 * 1024 * 1024);
    assert.strictEqual(maxRom('nes'), 8 * 1024 * 1024);
    assert.ok(mask({a: true}, 'a26') & 1, 'one Atari fire button');
    assert.strictEqual(mask({rRight: true}, 'vb'), 1 << 15);
    assert.strictEqual(mask({rDown: true}, 'ws'), 1 << 12);
    assert.strictEqual(mask({a: true, start: true}, 'ngp'), 9);
    if (process.platform === 'linux' && process.arch === 'x64') {
        for (const mapper of [0, 1, 4]) {
            const bytes = nesBattery(mapper), save = Buffer.alloc(8192);
            save[2] = 0x6a;
            const result = await play('nes', bytes, save);
            assert.deepStrictEqual([result.image.w, result.image.h], [256, 240]);
            assert.strictEqual(result.battery.length, 8192);
            assert.deepStrictEqual(Array.from(result.battery.slice(0, 3)), [0x42, 1, 0x6a],
                'native NES mapper ' + mapper + ' writes battery RAM, receives pad A and reloads untouched legacy bytes');
        }
        const rom = nesBattery(1), init = Buffer.alloc(8);
        init.writeUInt32LE(rom.length, 0);
        init.writeUInt32LE(16, 4);
        const failure = spawnSync(worker, ['nes', 'invalid-save.nes'], {input: Buffer.concat([init, rom, Buffer.alloc(16)])});
        assert.strictEqual(failure.status, 2);
        assert.strictEqual(failure.stdout.length, 0, 'incompatible save is rejected before starting the native game');
        assert.ok(/incompatible battery RAM layout/.test(failure.stderr.toString()));
        console.log('ok: native NES NROM, MMC1 and MMC3, battery RAM, pad input, RGBA, PCM and pause/resume');
    }
    if (process.env.MGU_PS1_TEST_ISO && process.platform === 'linux' && process.arch === 'x64') {
        const ps1 = await play('ps1', process.env.MGU_PS1_TEST_ISO);
        assert.deepStrictEqual([ps1.image.w, ps1.image.h], [320, 240]);
        assert.ok(ps1.image.pixels.some((v, i, p) => i % 4 === 0 && v >= 240 && !p[i + 1] && !p[i + 2]));
        assert.strictEqual(ps1.battery.length, 131072);
        console.log('ok: PlayStation original test ISO, red GPU fill, PCM, memory card and pause/resume');
    }
    const roms = fixtures();
    for (const id of Object.keys(roms)) {
        const bytes = roms[id];
        assert.ok(validRom(id, 'test.' + id, bytes), id);
        assert.ok(!validRom(id, 'test.bin', bytes), id);
        if (process.platform !== 'linux' || process.arch !== 'x64') continue;
        const result = await play(id, bytes);
        if (id === 'gba') {
            assert.strictEqual(result.image.w, 240);
            assert.ok(result.image.pixels.some((v, i) => i % 4 === 0 && v === 255), 'GBA program wrote palette');
            assert.ok(result.battery && result.battery.length === 131072);
        }
        if (id === 'a26') assert.ok(result.sound, 'Atari program wrote TIA sound registers');
        console.log('ok: experimental core ' + id + ', RGBA, PCM, pause/resume');
    }
    if (process.platform !== 'linux' || process.arch !== 'x64') return;
    // Direct video: GBA 240 x 160 enlarged 4x into an I420 ring the renderer reads itself.
    const gba = await playDirect('gba', roms.gba);
    assert.strictEqual(gba.painted, 0, 'no RGBA through Node');
    assert.deepStrictEqual([gba.video.w, gba.video.h], [960, 640]);
    assert.deepStrictEqual(gba.head.slice(0, 4), [0x4656474d, 1, 960, 640]);
    assert.ok(gba.head[4] >= 30 && gba.head[6] === 3 && gba.head[8] === 1, 'sequence, 3 slots, full range');
    assert.ok(gba.removed, 'frame file removed on quit');
    console.log('ok: direct video GBA 960x640 I420 ring, no pixels through the app');
    // Nintendo DS: melonDS (JIT, FreeBIOS, direct boot) with the touch request and both layouts.
    const nds = ndsFixture();
    assert.ok(validNdsHeader(nds.slice(0, 0x200), nds.length));
    const broken = Buffer.from(nds); broken[0x20] ^= 1;
    assert.ok(!validNdsHeader(broken.slice(0, 0x200), broken.length), 'header CRC checked');
    if (!fs.existsSync(path.join(path.dirname(worker), 'nds.so'))) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-nds-'));
    const rom = path.join(dir, 'GS_Test.nds');
    fs.writeFileSync(rom, nds);
    try {
        for (const [layout, size] of [['Left/Right', [1536, 576]], ['Top/Bottom', [512, 768]]]) {
            let touched = 0;
            const ds = await playDirect('nds', rom, {name: 'GS_Test.nds', pointer: () => { touched++; return {x: 0.75, y: 0.5, down: true}; },
                env: {GS_SAVE_DIR: dir, GS_SYSTEM_DIR: dir, GS_NDS_LAYOUT: layout}});
            assert.deepStrictEqual([ds.video.w, ds.video.h], size, layout);
            assert.ok(touched >= 30, 'touch state sent with every frame');
            const top = ds.y.slice(0, size[0] / (layout === 'Left/Right' ? 2 : 1));
            assert.ok(new Set(top).size > 8, 'top screen shows the gradient');
            assert.ok(ds.removed, 'DS helper exits on its own and removes its frame file');
        }
        console.log('ok: Nintendo DS melonDS, side-by-side 1536x576 and stacked 512x768 direct video, touch input');
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
}

if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {fixtures, nesBattery, play, ndsFixture, playDirect};
