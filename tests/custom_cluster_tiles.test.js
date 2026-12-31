'use strict';
// 0.10.0 full-resolution centre animation: ETC2, APNG, tiles, memory, engine speed, fallbacks.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), EventEmitter = require('events'), Module = require('module');
const resolve0 = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
    if (req === './kit/canvas' && parent && /custom_cluster/.test(parent.filename)) return require.resolve('../kit/runtime/canvas.js');
    return resolve0.call(this, req, parent, ...rest);
};
const APP = path.join(__dirname, '..', 'apps', 'custom_cluster'), load = (f) => require(path.join(APP, f));
const H = require('./helpers_animation.js'), E = load('etc2_encode.js'), A = load('anim_build.js'), Gif = load('gif_decode.js'), Png = load('apng_decode.js');
const { TileLayer, shader, place, BLEND_MAX_MOVE } = load('centre_tiles.js'), { RpmFollower, HOLD_RPM } = load('centre_motion.js'), { rpmFraction } = load('centre_layer.js');
const { CentreMedia, PROFILES, profileFor } = load('centre_media.js'), { ClusterLayers } = load('cluster_layers.js'), F = load('fseries_dials.js');
const run = (g) => { let r = g.next(), n = 0; while (!r.done) { r = g.next(); n++; } r.value.pauses = n; return r.value; };
const BOX = { boxW: 520, boxH: 540, maxFrames: 240 }, build = (buf, o) => run(A.build(buf, Object.assign({ budget: 9.5e6, soft: 7.5e6, exactShare: 0.3 }, BOX, o)));

// --- ETC2: every mode survives a round trip, contours and alpha
{
    const px = Buffer.alloc(64), out = Buffer.alloc(16), back = Buffer.alloc(64);
    const trip = (f) => { for (let i = 0; i < 16; i++) { const c = f(i & 3, i >> 2); for (let k = 0; k < 4; k++) px[i * 4 + k] = c[k]; } E.encodeBlock(px, 4, 0, 0, out, 0, 0); E.decodeBlock(out, 0, back, 4, 0, 0); let m = 0, a = 0; for (let i = 0; i < 16; i++) { a = Math.max(a, Math.abs(px[i * 4 + 3] - back[i * 4 + 3])); if (px[i * 4 + 3]) for (let k = 0; k < 3; k++) m = Math.max(m, Math.abs(px[i * 4 + k] - back[i * 4 + k])); } return [m, a]; };
    assert.ok(trip(() => [200, 120, 40, 255])[0] <= 2, 'flat colour');
    assert.ok(trip((x, y) => [40 + x * 30, 60 + y * 30, 90 + x * 10 + y * 10, 255])[0] <= 6, 'gradient (planar)');
    assert.ok(trip((x) => (x < 2 ? [240, 200, 150, 255] : [30, 20, 60, 255]))[0] <= 12, 'contour of two colours');
    assert.ok(trip((x, y) => (x === y ? [240, 60, 40, 255] : [30, 90, 200, 255]))[0] <= 12, 'thin diagonal line');
    assert.deepStrictEqual(trip((x, y) => (x + y < 3 ? [255, 0, 0, 255] : [9, 9, 9, 0]))[1], 0, 'hard transparency exact');
    assert.ok(trip((x) => [100, 100, 100, x * 85])[1] <= 6, 'soft transparency');
    for (let s = 1; s < 400; s++) { const r = trip((x, y) => [0, 1, 2, 3].map((k) => (Math.imul(s * 7919 + x * 31 + y * 17 + k * 101, 2654435761) >>> 24))); assert.ok(r[0] <= 255 && r[1] <= 90, 'noise decodes'); }
}
// --- files: disposal methods, local palettes, interlace, APNG with 8 bit alpha, broken files
{
    const dot = (c) => new Uint8Array(4).fill(c), base = { px: new Uint8Array(64).fill(1) };
    for (const [disposal, want] of [[1, 5], [2, 0], [3, 1]]) {
        const seen = []; Gif.decode(H.gif(8, 8, H.PAL, [base, { px: dot(5), x: 2, y: 2, w: 2, h: 2, disposal }, { px: dot(6), x: 6, y: 6, w: 2, h: 2 }]), (p) => seen.push(Buffer.from(p)));
        const at = seen[2].slice((2 * 8 + 2) * 4, (2 * 8 + 2) * 4 + 4); assert.deepStrictEqual(Array.from(at), want ? H.PAL[want].concat(255) : [0, 0, 0, 0], 'disposal ' + disposal);
    }
    const loc = []; Gif.decode(H.gif(8, 8, H.PAL, [base, { px: new Uint8Array(64).fill(1), palette: [[0, 0, 0], [1, 2, 3]] }]), (p) => loc.push(Array.from(p.slice(0, 3))));
    assert.deepStrictEqual(loc, [H.PAL[1], [1, 2, 3]], 'local palette');
    const soft = Buffer.alloc(16 * 16 * 4); for (let i = 0; i < 256; i++) { soft[i * 4] = 200; soft[i * 4 + 3] = i; }
    let got; const info = Png.decode(H.apng(16, 16, [soft, soft], 50), (p) => { got = Buffer.from(p); });
    assert.deepStrictEqual([info.frames, info.duration], [2, 100]); assert.strictEqual(got[200 * 4 + 3], 200, 'APNG keeps 8 bit alpha');
    assert.throws(() => Gif.probe(Buffer.from('GIF89a broken')), /./); assert.throws(() => Png.probe(Buffer.concat([H.apng(4, 4, [soft.slice(0, 64)]).slice(0, 60)])), /./);
    assert.throws(() => run(A.build(H.gif(8, 8, H.PAL, [{ px: new Uint8Array(64), transparent: 0 }]), { budget: 3e6, boxW: 520, boxH: 540 })), /transparent/);
}
/** Frame k put together like the shader does. */
function compose(r, k) {
    const m = r.meta, b = r.buffers, out = Buffer.alloc(m.width * m.height * 4), blocks = new Map();
    for (let ty = 0; ty < m.rows; ty++) for (let tx = 0; tx < m.cols; tx++) {
        const e = ((Math.floor(k / m.per) * m.rows + ty) * m.indexW + (k % m.per) * m.cols + tx) * 4, pg = b.index[e + 2]; if (!pg) continue;
        const X = b.index[e] * m.size, Y = b.index[e + 1] * m.size, lossless = pg > m.pages.length;
        for (let y = 0; y < m.tile && ty * m.tile + y < m.height; y++) for (let x = 0; x < m.tile && tx * m.tile + x < m.width; x++) {
            const sx = X + m.gutter + x, sy = Y + m.gutter + y, o = ((ty * m.tile + y) * m.width + tx * m.tile + x) * 4;
            if (lossless) b.exact.copy(out, o, (sy * m.exact[0] + sx) * 4, (sy * m.exact[0] + sx) * 4 + 4);
            else { const at = (Math.floor(sy / 4) * (m.pages[pg - 1][0] / 4) + Math.floor(sx / 4)) * 16, id = pg * 1e8 + at; let bl = blocks.get(id); if (!bl) { bl = Buffer.alloc(64); E.decodeBlock(b.pages[pg - 1], at, bl, 4, 0, 0); blocks.set(id, bl); } bl.copy(out, o, ((sy & 3) * 4 + (sx & 3)) * 4, ((sy & 3) * 4 + (sx & 3)) * 4 + 4); }
        }
    }
    return out;
}
// --- 12 to 240 frames at 396 x 518: full size, all frames, still parts stored once
const sizes = {};
for (const n of [12, 48, 96, 120, 180, 240]) {
    const t0 = Date.now(), file = H.figureGif(396, 518, n), r = build(file), m = r.meta;
    sizes[n] = m.memory;
    assert.deepStrictEqual([m.frames, m.sourceFrames], [n, n], n + ' frames kept');
    assert.ok(m.height >= 480 && m.showH === m.height && m.showW === m.width, n + ': drawn 1:1, ' + m.height + ' px high');
    assert.ok(m.memory <= 9.5e6 && m.pages.length <= A.MAX_PAGES && m.pages.every((p) => p[0] <= 2048 && p[1] <= 1024), n + ': memory ' + m.memory);
    assert.ok(m.tiles < m.tilesTotal * 0.5, 'tiles shared between frames');
    for (const k of [0, n >> 1, n - 1]) {
        const c = compose(r, k), want = H.rgba(H.figure(396, 518, k / (n - 1))); let e = 0, cnt = 0, wrong = 0;
        const x0 = Math.round((396 - m.width) / 2);
        for (let y = 2; y < m.height - 2; y++) for (let x = 2; x < m.width - 2; x++) {
            const a = (y * m.width + x) * 4, w = ((y + 518 - m.height) * 396 + x + x0) * 4;
            if (want[w + 3] && c[a + 3] === 255) { for (let q = 0; q < 3; q++) { const d = c[a + q] - want[w + q]; e += d * d; } cnt += 3; }
            if (!want[w + 3] && c[a + 3] > 160 || want[w + 3] && c[a + 3] < 100) wrong++;
        }
        assert.ok(10 * Math.log10(65025 / (e / cnt)) > 30, n + '/' + k + ': colours ' + (10 * Math.log10(65025 / (e / cnt))).toFixed(1) + ' dB');
        assert.strictEqual(wrong, 0, n + '/' + k + ': contour in place');
    }
    console.log('  ' + n + ' frames 396x518: ' + m.width + 'x' + m.height + ', ' + (m.memory / 1e6).toFixed(2) + ' MB, ' + m.pages.length + ' atlases, ' + (Date.now() - t0) + ' ms');
}
assert.ok(sizes[240] < sizes[12] * 20 * 0.7, 'memory grows with what moves, not with the frame count');
// --- soft contour made from hard GIF transparency; APNG alpha kept; too small a budget
{
    const r = build(H.figureGif(396, 518, 3)), c = compose(r, 0); let half = 0; for (let i = 3; i < c.length; i += 4) if (c[i] > 20 && c[i] < 235) half++;
    assert.ok(half > 200, 'contour pixels with partial alpha: ' + half);
    // Worst case: every pixel of every frame is new.
    const noise = []; let s = 1; for (let k = 0; k < 110; k++) { const p = new Uint8Array(120 * 160); for (let i = 0; i < p.length; i++) { s = Math.imul(s, 48271) & 0x7fffffff; p[i] = 1 + s % 7; } noise.push({ px: p }); }
    const file = H.gif(120, 160, H.PAL, noise), low = build(file, { budget: 2.5e6, soft: 2.5e6 }).meta;
    assert.ok(low.memory <= 2.6e6 && low.frames >= 96 && low.frames < 110 && low.height === 160 && low.notes.length, 'frames above 96 go first: ' + low.frames + ' ' + low.memory);
    const least = build(file, { budget: 1.2e6, soft: 1.2e6 }).meta;
    assert.ok(least.memory <= 1.3e6 && least.height < 160 && least.height >= 80 && least.gutter === 1, 'then size, with a border against bleeding: ' + least.width + 'x' + least.height + ' ' + least.frames);
    assert.ok(least.showH > least.height);
    const big = build(H.figureGif(800, 800, 6)).meta;
    assert.ok(big.height === 540 || big.width === 520, '800 x 800 resampled once to the picture area: ' + big.width + 'x' + big.height);
    assert.ok(Math.abs(big.width / big.height - big.source.cropW / big.source.cropH) < 0.01, 'aspect ratio');
    const back = A.parse(A.serialize(r)); assert.deepStrictEqual(back.meta, r.meta); assert.ok(back.buffers.index.equals(r.buffers.index) && back.buffers.pages[0].equals(r.buffers.pages[0]));
    assert.throws(() => A.parse(A.serialize(r).slice(0, 5000)), /cut off/);
}
// --- shader: no loops, within the 8 textures GLSL ES 1.00 guarantees
{
    const m = build(H.figureGif(396, 518, 12)).meta, max = Object.assign({}, m, { pages: [1, 2, 3, 4, 5].map(() => [2048, 1024]), exact: [2048, 256] }), fs1 = shader(F.CENTRE, max);
    assert.strictEqual((fs1.match(/uniform sampler2D/g) || []).length, 7); assert.ok(!/for\s*\(/.test(fs1));
    const p = place(F.CENTRE, m); assert.ok(p.y + p.h === F.CENTRE.h && p.x >= 0 && Number.isInteger(p.x));
}
// --- engine speed -> position
{
    const N = 96, scale = { max: 5000, red: 4500 }, band = HOLD_RPM / 2700;
    const sim = (rpmAt, secs, tau) => { const f = new RpmFollower(N), l = []; for (let ms = 0; ms <= secs * 1000; ms += 16) l.push(f.step(ms, rpmFraction(rpmAt(ms / 1000), scale, 'auto'), tau || 30, band)); return l; };
    const steps = (l) => l.slice(1).map((v, i) => v - l[i]), turns = (l) => { const d = steps(l).filter((v) => v); return d.filter((v, i) => i && v * d[i - 1] < 0).length; };
    for (const top of [3600, 4500, 5000]) {
        const l = sim((t) => (t < 2 ? 900 + (top - 900) * t / 2 : t < 3 ? top : Math.max(900, top - (top - 900) * (t - 3) / 2)), 6);
        assert.strictEqual(Math.max.apply(null, l), N - 1, top + ': last frame'); assert.strictEqual(l[l.length - 1], 0, top + ': back to the first');
        assert.strictEqual(turns(l), 1, top + ': up once, down once'); assert.ok(Math.max.apply(null, steps(l).map(Math.abs)) < 2.5, 'no jumps');
    }
    const slow = sim((t) => 900 + 100 * t, 27); assert.strictEqual(turns(slow), 0); assert.ok(steps(slow).every((v) => v >= 0 && v < 0.8), 'slow rise is even');
    const still = sim((t) => 2200 + 20 * Math.sin(t * 9), 8).slice(100); assert.ok(still.every((v) => v === still[0] && Number.isInteger(v)), 'idle wander of 20 rpm: picture rests on a whole frame');
    const blip = sim((t) => (t % 1 < 0.4 ? 4000 : 1000), 5); assert.ok(blip.every((v) => v >= 0 && v <= N - 1)); assert.ok(Math.max.apply(null, blip) > 90, 'short throttle blips are followed');
    // time based: the same way with 60 and with 15 calls a second
    const at = (dt) => { const f = new RpmFollower(N); f.step(0, 0, 60, band); let v; for (let ms = dt; ms <= 240; ms += dt) v = f.step(ms, 1, 60, band); return v; };
    assert.ok(Math.abs(at(16) - at(60)) < 1.5, 'independent of the call rate');
}
// --- renderer: loads once, sends one vec4 while moving, nothing at rest; refusal, change, release
class Fake extends EventEmitter {
    constructor() { super(); this.backend = 'id7'; this.targets = 'panel:1920x720'; this.samplers = true; this.n = 0; this.kind = {}; this.live = new Set(); this.uni = []; this.bytes = 0; }
    connect() { this.emit('ready'); } close() {} status() {}
    add(k, o) { this.kind[++this.n] = Object.assign({ k }, o); this.live.add(this.n); return this.n; }
    image(o) { return this.add('image', o); } effect(o) { return this.add('effect', o); } asset(o) { return this.add('asset', o); }
    pixels(r, a, px) { const o = this.kind[r]; if (o.k === 'asset') { const need = o.format === 'etc2rgba' ? o.w * o.h : o.w * o.h * 4; assert.strictEqual(px.length, need, 'asset size'); this.bytes += need; } return true; }
    uniform(r, n, v) { this.uni.push([r, n, v]); } bind(r, s, a) { assert.ok(this.live.has(a), 'bind to a live asset'); } set(r) { assert.ok(this.live.has(r)); } drop(r) { this.live.delete(r); }
}
const real = Date.now, SI = global.setInterval; let clock = real(); Date.now = () => clock; global.setInterval = () => ({ unref() {} });
try {
    const entryOf = (n, key) => { const r = build(H.figureGif(396, 518, n)), m = r.meta; return { key, hq: true, profile: 'auto', meta: m, buffers: r.buffers, atlas: { frames: m.frames, width: m.width, height: m.height }, name: key }; };
    let entry = entryOf(48, 'a'); const fake = new Fake(), c = new ClusterLayers({ info() {}, warn() {} }, null, fake), faults = [];
    c.centreFault = (w) => faults.push(w); c.setCentreSource(() => entry);
    const opts = (o) => Object.assign({ layout: 'fseries', panelTestMode: 'selected_layout', panelTarget: 'panel', enablePanelTests: true, kombiAuto: 'always', colorMode: 'palette', accent: 'm', colorBrightness: 100, coverOriginal: true,
        centreView: 'auto', centreMotion: 'parked', centreFollow: 'rpm', centreFullRpm: 'auto', needleSweep: false, rpm: { max: 5000, red: 4500 }, tankLitres: 59 }, o);
    const drive = (ms, rpm, speed) => { for (let i = 0; i < ms; i += 16) { clock += 16; if (i % 96 === 0) { c.sample({ speed: speed || 0, rpm, stage: speed ? 'D' : 'P', gear: 0, oil: 80, coolant: 80, receivedAt: { speed: clock, rpm: clock } }); if (c.armedUntil) c.armedUntil = clock + 12000; } c.tickAnimation(clock); } };
    const count = (n) => fake.uni.filter((u) => u[1] === n).length;
    c.settings(opts()); drive(32, 900); c.recoveryRequestedAt = 0; assert.strictEqual(c.armPanel(true), true); c.autoRun = true;      // as the automatic display, also while driving
    let st = c.status(); assert.ok(st.centreShown && st.centreMeta.frames === 48 && st.assetRefs.length >= 2); assert.ok(c.centre instanceof TileLayer);
    const loaded = fake.bytes, dials = st.panelRefs.length; drive(500, 900); let before = count('u_sel'); drive(1000, 900); assert.strictEqual(count('u_sel'), before, 'nothing sent at a steady speed');
    drive(1500, 3700); assert.strictEqual(c.status().centreFrame, 47, 'red zone rule: last frame'); assert.ok(count('u_sel') > before); drive(2500, 850); assert.strictEqual(c.status().centreFrame, 0, 'and back');
    assert.strictEqual(fake.bytes, loaded, 'no picture data after loading');
    before = count('u_sel'); drive(1000, 3000, 40); assert.strictEqual(count('u_sel'), before, 'still picture while driving (default)'); assert.ok(c.status().centreShown); drive(500, 900);
    // needle and picture move together
    c.sample({ speed: 0, rpm: 3000, stage: 'P', gear: 0, oil: 80, coolant: 80, receivedAt: { speed: clock, rpm: clock } }); for (let i = 0; i < 20; i++) { clock += 16; c.tickAnimation(clock); }
    const want = Math.max(0, (c.needleRpm() - 900) / 2700) * 47; assert.ok(Math.abs(c.centre.pos - want) < 3, 'picture at ' + c.centre.pos.toFixed(1) + ', needle at ' + want.toFixed(1));
    // changing the animation again and again leaves nothing behind
    const other = entryOf(12, 'b'), first = entry, live = fake.live.size;
    for (let i = 0; i < 20; i++) { entry = i % 2 ? first : other; clock += 300; drive(320, 1500); c.apply(); }
    assert.strictEqual(c.status().centreName, 'a'); assert.strictEqual(fake.live.size, live, 'old textures and layers released');
    // refused for lack of memory: only the centre goes, the dials stay, one step down is asked for
    const asset = c.status().assetRefs[1]; fake.emit('refused', 'asset', asset, "the service's pixel memory is full");
    st = c.status(); assert.ok(st.panelActive && !st.centreShown && /memory is full/.test(st.centreError)); assert.deepStrictEqual(faults.length, 1); assert.strictEqual(st.panelRefs.length, dials - 1); assert.strictEqual(st.assetRefs.length, 0);
    clock += 300; drive(320, 1200); assert.strictEqual(c.status().centreShown, false, 'not tried again unchanged');
    drive(31000, 1200); assert.strictEqual(c.status().centreShown, true, 'memory may be free again later: one more try'); fake.emit('refused', 'asset', c.status().assetRefs[1], 'memory is full'); assert.ok(c.status().panelActive);
    entry = Object.assign({}, other, { key: 'a|high', profile: 'high' }); clock += 300; drive(320, 1200); assert.ok(c.status().centreShown, 'smaller one shown');
    fake.emit('layer', c.centre.layerRef(), 'error', 'shader refused'); assert.ok(c.status().panelActive && !c.status().centreShown, 'layer error: dials stay');
    entry = first; first.key = 'c'; clock += 300; drive(320, 1200); assert.ok(c.status().centreShown);
    c.restoreOriginal(); assert.strictEqual(fake.live.size, 0, 'everything released');
    // an old cluster-render without ETC2: not even tried
    const old = new Fake(); old.samplers = false; const d = new ClusterLayers({ info() {}, warn() {} }, null, old); d.setCentreSource(() => first); d.settings(opts());
    clock += 20; d.sample({ speed: 0, rpm: 900, stage: 'P', gear: 0, receivedAt: { speed: clock, rpm: clock } }); d.recoveryRequestedAt = 0; d.armPanel(false);
    assert.strictEqual(d.centreCaps(), false); assert.ok(d.status().panelActive && !d.status().centreShown);
    // own timing: plays its frames in order and loops, never mixed
    const t = new TileLayer(fake, 'panel', F.CENTRE, other, [1, 0, 0, 1], {}, null, 1), seen = []; for (let ms = 1; ms < 12 * 40 + 60; ms += 10) seen.push(t.tick(ms, 'play', null));
    assert.deepStrictEqual(Array.from(new Set(seen)), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]); assert.ok(seen.lastIndexOf(11) < seen.length - 1, "loops"); assert.ok(fake.uni.filter((u) => u[0] === t.ref && u[1] === 'u_sel').every((u) => u[2][2] === 0));
    assert.ok(first.meta.move > 0 && BLEND_MAX_MOVE < 4);
} finally { Date.now = real; global.setInterval = SI; }
// --- profiles, child process, cache, replaced and broken files
assert.deepStrictEqual([profileFor('auto', 0), profileFor('auto', 1), profileFor('auto', 2), profileFor('auto', 3), profileFor('auto', 4), profileFor('max', 1), profileFor('nonsense', 0)], ['auto', 'high', 'balanced', 'performance', null, 'high', 'auto']);
assert.ok(Object.keys(PROFILES).every((k) => PROFILES[k].budget <= 9.5e6));
(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tiles-')); fs.mkdirSync(path.join(dir, 'centre')); const put = (n, b, age) => { const p = path.join(dir, 'centre', n); fs.writeFileSync(p, b); const t = new Date(Date.now() - age * 1000); fs.utimesSync(p, t, t); };
    const warned = [], log = { info() {}, warn: (m) => warned.push(m) }, m = new CentreMedia({ dataDir: dir, usbRoots: [], log });
    put('one.gif', H.figureGif(120, 160, 5), 50);
    let e = await m.prepare('own', false, 'auto'); assert.deepStrictEqual([e.name, e.meta.frames, m.error, m.noWorker], ['one.gif', 5, '', false], 'made in the child process ' + warned);
    const files = () => fs.readdirSync(path.join(dir, 'centre-cache')); assert.strictEqual(files().length, 1);
    const again = new CentreMedia({ dataDir: dir, usbRoots: [], log }); again.produce = () => { throw new Error('must come from the cache'); };
    assert.ok((await again.prepare('own', false, 'auto')).buffers.index.equals(e.buffers.index), 'next start: from the cache');
    put('two.png', H.apng(40, 60, [0, 0.5, 1].map((t) => H.rgba(H.figure(40, 60, t)))), 40); e = await m.prepare('own', false, 'high'); assert.deepStrictEqual([e.name, e.meta.source.type, e.meta.frames], ['two.png', 'PNG', 3]);
    put('three.gif', Buffer.concat([H.figureGif(60, 60, 3).slice(0, 400)]), 10); e = await m.prepare('own', false, 'auto'); assert.ok(/three\.gif/.test(m.error) && /built-in/.test(e.source), 'broken file: built-in, reason kept (' + m.error + ')');
    fs.unlinkSync(path.join(dir, 'centre', 'three.gif'));
    const a = m.prepare('drift', false, 'balanced'), b = m.prepare('garage', false, 'balanced'); assert.strictEqual(await a, null, 'replaced call ends'); assert.strictEqual((await b).name, 'Pixel art: Neon Garage');
    const w = new CentreMedia({ dataDir: dir, usbRoots: [], log, noWorker: true }); let worst = 0, last = Date.now(); const beat = setInterval(() => { const n = Date.now(); worst = Math.max(worst, n - last); last = n; }, 5);
    e = await w.prepare('tunnel', false, 'high'); clearInterval(beat); assert.strictEqual(e.meta.frames, 18, 'without a child process'); console.log('  prepared inside the app: longest pause of the main thread ' + worst + ' ms');
    for (const p of ['sunset', 'garage', 'drift']) for (const q of ['high', 'max']) await m.prepare(p, false, q);
    await new Promise((r) => setTimeout(r, 300)); assert.ok(files().length <= 5, 'cache is limited: ' + files().length);
    console.log('Custom Cluster full-resolution animation tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
