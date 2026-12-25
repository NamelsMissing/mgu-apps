'use strict';
// 0.9.0 centre animation: GIF decoder, sprite atlas, frame timing, KOMBI layer, GIF sources.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const APP = path.join(__dirname, '..', 'apps', 'custom_cluster');
const { decode } = require(path.join(APP, 'gif_decode.js'));
const M = require(path.join(APP, 'centre_media.js'));
const { CentreLayer, fitRect, FS } = require(path.join(APP, 'centre_layer.js'));
const GifHome = require(path.join(__dirname, '..', 'apps', 'gif_home', 'gif.js'));

const builtin = (file) => Buffer.from(JSON.parse(fs.readFileSync(path.join(APP, 'resources', file), 'utf8')).base64, 'base64');
const figure = fs.readFileSync(path.join(__dirname, 'fixtures', 'custom_cluster_figure.gif'));

// Decoder: byte-identical to GIF Home's on the bundled animations (no disposal 2 there).
for (const b of M.BUILTINS) {
    const buf = builtin(b[2]), ref = GifHome.decode(buf);
    let n = 0;
    const info = decode(buf, (rgba, delay, i) => {
        assert.ok(Buffer.from(rgba).equals(Buffer.from(ref.frames[i].data)), b[0] + ' frame ' + i);
        assert.strictEqual(delay, ref.frames[i].delay);
        n++;
    });
    assert.strictEqual(n, ref.frames.length);
    assert.strictEqual(info.duration, ref.duration);
    // The bundled resources are the same files GIF Home ships.
    assert.ok(fs.readFileSync(path.join(APP, 'resources', b[2])).equals(fs.readFileSync(path.join(__dirname, '..', 'apps', 'gif_home', 'resources', b[2]))), b[2] + ' copy');
}
// Portrait figure with transparency and disposal 2 (GIF Home refuses 300x420; disposal clears to transparent).
{
    let frames = 0, clearCorner = true, opaque = 0;
    const info = decode(figure, (rgba) => {
        frames++;
        if (rgba[3] !== 0) clearCorner = false;
        for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) opaque++;
    });
    assert.deepStrictEqual([info.width, info.height, info.frames], [300, 420, 12]);
    assert.ok(clearCorner, 'transparent background stays transparent');
    assert.ok(opaque > 12 * 10000, 'figure drawn');
    assert.throws(() => GifHome.decode(figure), /640x360/, 'GIF Home would refuse a portrait GIF');
}
assert.throws(() => decode(Buffer.from('not a gif at all')), /Not a GIF/);
assert.throws(() => decode(Buffer.from('GIF89a\x00\x00\x00\x00\x00\x00\x00', 'binary')), /at most/);

// Atlas: cropped to the figure, one palette, index 0 transparent, every frame in its cell.
{
    const a = M.prepareGif(figure);
    assert.strictEqual(a.frames, 12);
    assert.strictEqual(a.step, 1);
    assert.ok(a.width < 300 && a.height < 420, 'cropped to what is not transparent: ' + a.width + 'x' + a.height);
    assert.ok(a.exact && a.colours <= 255);
    assert.strictEqual(a.atlasW % 4, 0, 'atlas width multiple of 4');
    assert.ok(a.atlasW <= M.ATLAS_MAX_W && a.atlasH <= M.ATLAS_MAX_H);
    assert.strictEqual(a.indices.length, a.atlasW * a.atlasH);
    assert.strictEqual(a.palette.length, 1024);
    assert.deepStrictEqual(Array.from(a.palette.slice(0, 4)), [0, 0, 0, 0], 'entry 0 transparent');
    assert.ok(a.cols * a.rows >= a.frames && a.cols * a.width <= a.atlasW);
    let max = 0; for (const v of a.indices) if (v > max) max = v;
    assert.ok(max >= 1 && max <= a.colours, 'indices point into the palette');
    assert.ok(a.delays.every((d) => d === 90));
    // Frames differ (the arm waves) and are not empty.
    const cell = (f) => { const out = []; const ox = (f % a.cols) * a.width, oy = Math.floor(f / a.cols) * a.height;
        for (let y = 0; y < a.height; y++) out.push(a.indices.slice((oy + y) * a.atlasW + ox, (oy + y) * a.atlasW + ox + a.width).toString('hex'));
        return out.join(''); };
    assert.notStrictEqual(cell(0), cell(3));
    assert.ok(/[^0]/.test(cell(11)));
}
// Many big frames: shrinks first, then merges frames (keeps the timing).
{
    const a = M.prepareGif(figure, { atlasW: 400, atlasH: 400 });
    assert.ok(a.step > 1 && a.frames * a.step >= 12, 'frames merged when the atlas is small');
    assert.strictEqual(a.duration, 12 * 90, 'total duration kept');
    assert.ok(a.cols * a.width <= 400 && a.rows * a.height <= 400);
}
// Built-in landscape: more than 255 colours after scaling are reduced, still valid.
{
    const a = M.prepareGif(builtin('drift_city.json'));
    assert.strictEqual(a.frames, 18);
    assert.ok(a.colours <= 255);
}
// Frame timing loops.
assert.strictEqual(M.frameAt([100, 100, 100], 0), 0);
assert.strictEqual(M.frameAt([100, 100, 100], 150), 1);
assert.strictEqual(M.frameAt([100, 100, 100], 299), 2);
assert.strictEqual(M.frameAt([100, 100, 100], 300), 0);
assert.strictEqual(M.frameAt([100], 5000), 0);

// KOMBI layer: two assets uploaded once, then only u_frame when the frame changes.
{
    const ops = []; let next = 0;
    const cr = {
        asset(o) { ops.push(['asset', ++next, o]); return next; },
        effect(o) { ops.push(['effect', ++next, o]); return next; },
        pixels(r, rects, px) { ops.push(['pixels', r, px.length]); return true; },
        bind(r, s, a) { ops.push(['bind', r, s, a]); },
        uniform(r, n, v) { ops.push(['uniform', r, n, v]); },
    };
    const atlas = M.prepareGif(figure), tracked = [];
    const box = { x: 620, y: 52, w: 680, h: 544, picW: 520, picH: 540 };
    const c = new CentreLayer(cr, 'panel', box, { key: 'k', name: 'figure.gif', atlas }, [1, 0, 0, 1], {}, (r, what) => tracked.push([r, what]), 1);
    assert.deepStrictEqual(tracked.map((t) => t[1]), ['atlas', 'palette', 'layer']);
    const assets = ops.filter((o) => o[0] === 'asset');
    assert.deepStrictEqual(assets.map((o) => [o[2].format, o[2].w, o[2].h]), [['r8', atlas.atlasW, atlas.atlasH], ['rgba8', 256, 1]]);
    const layer = ops.find((o) => o[0] === 'effect')[2];
    assert.ok(layer.visible === false && layer.contend === false && layer.klass === 'overlay');
    assert.ok(layer.y + layer.h <= 600, 'BMW bottom strip stays free');
    assert.ok(/precision highp float/.test(layer.fs) && /texture2D\(u_atlas/.test(layer.fs) && !/for\s*\(/.test(layer.fs), 'atlas lookup, no loops');
    assert.deepStrictEqual(ops.filter((o) => o[0] === 'bind').map((o) => o[2]), ['u_atlas', 'u_pal']);
    const fit = fitRect(box, atlas);
    assert.ok(Math.abs(fit[1] + fit[3] - 1) < 1e-4, 'picture stands on the bottom edge');
    assert.ok(fit[2] * box.w <= box.picW + 0.5 && fit[3] * box.h <= box.picH + 0.5);
    const frames = () => ops.filter((o) => o[0] === 'uniform' && o[2] === 'u_frame').map((o) => o[3][0]);
    const before = ops.length;
    c.tick(1000, 'play'); c.tick(1010, 'play');
    assert.strictEqual(ops.length, before, 'nothing sent within one frame');
    c.tick(1100, 'play');
    assert.deepStrictEqual(frames().slice(-1), [1]);
    c.tick(1400, 'freeze'); c.tick(5000, 'freeze');
    assert.deepStrictEqual(frames().slice(-1), [1], 'frozen while driving');
    c.tick(5100, 'hide');
    assert.deepStrictEqual(ops.filter((o) => o[2] === 'u_alpha').map((o) => o[3][0]).slice(-1), [0], 'hidden');
    c.tick(5200, 'play');
    assert.deepStrictEqual(ops.filter((o) => o[2] === 'u_alpha').map((o) => o[3][0]).slice(-1), [1]);
    assert.ok(typeof FS === 'string');
    // 0.9.1: the frame follows the engine speed (idle = first frame, red zone = last), eased.
    const { rpmFraction, fullRpm } = require(path.join(APP, 'centre_layer.js'));
    // 0.9.2: 100 % speed: auto = 80 % of the red zone start, or a fixed value.
    const DIESEL = { max: 5000, red: 4500 };
    assert.deepStrictEqual([fullRpm('auto', DIESEL), fullRpm('auto', { max: 7000, red: 6500 }), fullRpm('auto', { max: 8000, red: 7200 })], [3600, 5200, 5760]);
    assert.strictEqual(fullRpm(undefined, DIESEL), 3600, 'missing setting: auto');
    assert.strictEqual(fullRpm('nonsense', DIESEL), 3600);
    assert.strictEqual(fullRpm('2000', DIESEL), 2000);
    assert.ok(rpmFraction(1999, DIESEL, '2000') < 1);
    assert.deepStrictEqual([2000, 3000, 5000].map((r) => rpmFraction(r, DIESEL, '2000')), [1, 1, 1], '2000 rpm and above: 100 %');
    assert.ok(Math.abs(rpmFraction(1450, DIESEL, '2000') - 0.5) < 1e-9, 'evenly spread from idle');
    assert.strictEqual(rpmFraction(900, DIESEL, '1500'), 0, 'idle stays at the first frame');
    const choice = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8')).settings.find((s) => s.key === 'centreFullRpm');
    assert.strictEqual(choice.default, 'auto');
    choice.options.slice(1).forEach((o) => assert.strictEqual(fullRpm(o[0], DIESEL), Number(o[0]), 'every offered value is used'));
    assert.strictEqual(rpmFraction(800, { max: 5000, red: 4500 }), 0, 'idle: first frame');
    assert.strictEqual(rpmFraction(3600, { max: 5000, red: 4500 }), 1, 'auto: last frame at 80 % of the red zone start');
    assert.ok(Math.abs(rpmFraction(2250, { max: 5000, red: 4500 }) - 0.5) < 1e-9);
    assert.ok(rpmFraction(3500, { max: 5000, red: 4500 }) < 1);
    assert.strictEqual(rpmFraction(5200, { max: 7000, red: 6500 }), 1, 'petrol scale');
    assert.strictEqual(rpmFraction(NaN, {}), null);
    const r = new CentreLayer(cr, 'panel', box, { key: 'r', name: 'figure.gif', atlas }, [1, 0, 0, 1], {}, null, 1);
    const shown = () => r.frame;
    r.tick(0, 'play', 0);
    assert.strictEqual(shown(), 0);
    for (let t = 33; t <= 1000; t += 33) r.tick(t, 'play', 1);
    assert.strictEqual(shown(), atlas.frames - 1, 'revving up: last frame');
    r.tick(1033, 'play', 0);
    assert.ok(shown() > 0, 'eased, not jumping back');
    for (let t = 1066; t <= 2000; t += 33) r.tick(t, 'freeze', 0);
    assert.ok(shown() > 0, 'frozen while moving');
    for (let t = 2033; t <= 3000; t += 33) r.tick(t, 'play', 0);
    assert.strictEqual(shown(), 0, 'back to idle');
}

// Sources: USB import (custom_cluster folder first, only valid GIFs), newest first, fallbacks.
{
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-centre-'));
    const usb = path.join(tmp, 'media'), data = path.join(tmp, 'oap', 'oap_cc', 'data');
    fs.mkdirSync(path.join(usb, 'stick', 'custom_cluster'), { recursive: true });
    fs.mkdirSync(path.join(usb, 'stick', 'holiday'), { recursive: true });
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(usb, 'stick', 'custom_cluster', 'girl.gif'), figure);
    fs.writeFileSync(path.join(usb, 'stick', 'custom_cluster', 'broken.gif'), 'GIF89a broken');
    fs.writeFileSync(path.join(usb, 'stick', 'holiday', 'other.gif'), builtin('drift_city.json'));
    const logs = [];
    const media = new M.CentreMedia({ dataDir: data, usbRoots: [usb], log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
    // Nothing imported yet: falls back to the first built-in, says why.
    const fb = media.load('own');
    assert.ok(/built-in/.test(fb.source) && /no GIF imported/.test(media.error));
    assert.strictEqual(M.scanUsb([usb]).map((f) => f.name).sort().join(','), 'broken.gif,girl.gif', 'custom_cluster folder preferred');
    assert.strictEqual(media.importUsb(), 1, 'only the valid GIF');
    assert.strictEqual(media.importUsb(), 0, 'not copied twice');
    assert.ok(fs.existsSync(path.join(data, 'centre', 'girl.gif')));
    const e = media.load('own');
    assert.strictEqual(e.name, 'girl.gif');
    assert.strictEqual(media.error, '');
    assert.ok(/girl\.gif · 12 frames/.test(media.status), media.status);
    assert.strictEqual(media.load('own'), e, 'decoded once, cached');
    // Built-ins by name.
    assert.strictEqual(media.load('tunnel').name, 'Pixel art: Midnight Run');
    // GIF Home's current GIF from a readable sibling app folder.
    const gh = path.join(tmp, 'oap', 'oap_gh', 'data');
    fs.mkdirSync(path.join(gh, 'gifs'), { recursive: true });
    const id = 'ab'.repeat(16);
    fs.writeFileSync(path.join(gh, 'gifs', id + '.gif'), figure);
    fs.writeFileSync(path.join(gh, 'library.json'), JSON.stringify({ version: 1, revision: 3, files: [{ id, name: 'wave.gif' }], groups: [],
        playback: { mode: 'single', single: id, selected: [], group: null, seconds: 0, paused: false } }));
    const g = media.load('gifhome');
    assert.strictEqual(g.name, 'wave.gif');
    assert.strictEqual(g.source, 'GIF Home');
    fs.writeFileSync(path.join(gh, 'library.json'), JSON.stringify({ version: 1, revision: 4, files: [], groups: [],
        playback: { mode: 'single', single: 'sunset', selected: [], group: null, seconds: 0, paused: false } }));
    assert.strictEqual(media.load('gifhome').name, 'Pixel drive: Sunset', "GIF Home's built-in -> our copy");
    fs.unlinkSync(path.join(gh, 'library.json'));
    media.load('gifhome');
    assert.ok(/not readable/.test(media.error), 'unreadable GIF Home: fallback with reason');
    // Rotation through own files.
    fs.writeFileSync(path.join(data, 'centre', 'second.gif'), builtin('garage_nights.json'));
    const names = new Set();
    for (let i = 0; i < 2; i++) { names.add(media.load('own', true).name); media.next(); }
    assert.strictEqual(names.size, 2, 'next GIF at every show');
}
// In the car the build packs resources/ into resources.pack (kit/tools/build.py): built-ins come from there.
{
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-pack-')), app = path.join(tmp, 'app');
    fs.mkdirSync(path.join(app, 'kit'), { recursive: true });
    fs.readdirSync(APP).filter((f) => /\.js$/.test(f)).forEach((f) => fs.copyFileSync(path.join(APP, f), path.join(app, f)));
    fs.copyFileSync(path.join(__dirname, '..', 'kit', 'runtime', 'pack.js'), path.join(app, 'kit', 'pack.js'));
    require('child_process').execFileSync('python3', ['-I', '-c',
        'import sys; sys.path.insert(0, sys.argv[1]); import pack_data; pack_data.pack(sys.argv[2], sys.argv[3])',
        path.join(__dirname, '..', 'kit', 'tools'), path.join(APP, 'resources'), path.join(app, 'resources.pack')]);
    assert.ok(!fs.existsSync(path.join(app, 'resources')), 'only the pack, as installed');
    const Packed = require(path.join(app, 'centre_media.js'));
    const m = new Packed.CentreMedia({ dataDir: '', resources: path.join(app, 'resources') });
    for (const b of Packed.BUILTINS) {
        const e = m.load(b[0]);
        assert.strictEqual(e.name, b[1]);
        assert.strictEqual(m.error, '', b[0] + ' from resources.pack');
    }
}
console.log('Custom Cluster centre animation tests passed');
