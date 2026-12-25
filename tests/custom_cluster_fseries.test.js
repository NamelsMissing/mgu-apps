'use strict';
// 0.9.0: round-dial layout with centre animation, rev-counter scale, switch-off guard,
// cluster-render quarantine, release order and the status fixes.
const assert = require('assert');
const Module = require('module');
const resolve0 = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
    if (req === './kit/canvas' && parent && /custom_cluster/.test(parent.filename))
        return require.resolve('../kit/runtime/canvas.js');
    return resolve0.call(this, req, parent, ...rest);
};
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const APP = path.join(__dirname, '..', 'apps', 'custom_cluster');
const F = require(path.join(APP, 'fseries_dials.js'));
const L = require(path.join(APP, 'layout_panels.js'));
const D = require(path.join(APP, 'sixwb_dials.js'));
const R = require(path.join(APP, 'rpm_scale.js'));
const { VehicleState, conditionOf } = require(path.join(APP, 'vehicle_state.js'));
const { ClusterLayers, centreModeOf, MODES } = require(path.join(APP, 'cluster_layers.js'));
const { CentreMedia } = require(path.join(APP, 'centre_media.js'));
const { Canvas } = require('../kit/runtime/canvas.js');
const { Recorder, play } = require('../kit/runtime/record.js');
const P = require(path.join(APP, 'main_page.js'));
const T = require('../kit/runtime/themes.js');
const G = require('../kit/runtime/gauges.js');

// --- rev-counter scale ---
assert.deepStrictEqual([R.resolveRpm('auto', 0, 5000).max, R.resolveRpm('auto', 4800, 6000).max], [5000, 6000], 'diesel default per layout');
assert.strictEqual(R.resolveRpm('auto', 6200, 5000).max, 7000, 'petrol learned');
assert.strictEqual(R.resolveRpm('auto', 7400, 5000).max, 8000, 'high-revving learned');
assert.strictEqual(R.resolveRpm('petrol', 0, 5000).red, 6500);
assert.strictEqual(R.resolveRpm('diesel', 9000, 6000).max, 5000, 'explicit setting wins');
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rpm-'));
    const l = new R.RpmLearner(dir);
    assert.strictEqual(l.feed(4200), false);
    assert.strictEqual(l.feed(99999), false, 'implausible value ignored');
    assert.strictEqual(l.feed(5600), true, 'class changes once');
    assert.strictEqual(l.feed(5800), false);
    assert.strictEqual(new R.RpmLearner(dir).max, 5600, 'kept across app starts');
}
// Scales reach every layout: shared sides, 6WB and the round dials.
assert.strictEqual(L.sidesFor({ max: 7000, red: 6500 })[1].max, 7000);
assert.strictEqual(L.sidesFor(null)[1].max, 6000, 'unchanged without a scale');
assert.deepStrictEqual(L.ticks('oem', L.sidesFor({ max: 7000 })[1]), [0, 1000, 2000, 3000, 4000, 5000, 6000, 7000]);
assert.strictEqual(D.positionsFor({ max: 7000 })[1].max, 7000);
assert.strictEqual(F.dialsFor({ max: 7000, red: 6500 })[1].max, 7000);
assert.ok(/step\(0\.92857/.test(F.needleShader(F.dialsFor({ max: 7000, red: 6500 })[1])), 'red zone from 6500 of 7000');

// --- vehicle state ---
assert.strictEqual(conditionOf('FAHREN'), 10);
assert.strictEqual(conditionOf(12), 12);
assert.strictEqual(conditionOf('SOMETHING_NEW'), undefined);
{
    const v = new VehicleState();
    assert.ok(!v.hold() && !v.drop(), 'nothing reported: not held back');
    assert.strictEqual(v.feed({ statusConditionVehicle: 'FAHREN' }), false);
    assert.strictEqual(v.feed({ statusConditionVehicle: 'FAHRBEREITSCHAFT_BEENDEN' }), true);
    assert.ok(v.hold() && v.drop());
    v.feed({ statusConditionVehicle: 8 });
    assert.ok(v.hold() && !v.drop(), 'starting: keep, but nothing new');
    v.feed({ statusConditionVehicle: 'UNKNOWN_X' });
    assert.ok(v.hold(), 'unknown value ignored, last state kept');
}

// --- round-dial layout layers ---
const ops = []; let next = 0;
const cr = {
    image(o) { ops.push(['image', ++next, o]); return next; },
    effect(o) { ops.push(['effect', ++next, o]); return next; },
    pixels(r, rects, px) { ops.push(['pixels', r, px.length]); return true; },
    uniform(r, n, v) { ops.push(['uniform', r, n, v]); },
};
const data = { speed: 0, rpm: 780, stage: 'P', gear: 0, oil: 80, coolant: 85, driveMode: 'comfort' };
const refs = [];
const parts = F.buildFSeries(cr, 'panel', data, { coverOriginal: true, centreView: 'auto', tankLitres: 59 }, [1, 0.1, 0.1, 1], '#ff1a1a',
    (r) => refs.push(r), Canvas, null, { max: 5000, red: 4500 });
const layers = ops.filter((o) => o[0] === 'image' || o[0] === 'effect');
assert.strictEqual(refs.length, 9, 'backdrop + 3 per dial + 2 small gauges');
assert.ok(layers.every((o) => o[2].visible === false && o[2].contend === false && o[2].klass === 'overlay'), 'hidden, never contending');
assert.ok(layers.every((o) => o[2].y >= 0 && o[2].y + o[2].h <= 600), 'bottom strip stays BMW\'s');
assert.ok(layers.every((o) => o[2].x >= 0 && o[2].x + o[2].w <= 1920));
const backdrop = ops.find((o) => o[0] === 'uniform' && o[2] === 'u_window');
assert.deepStrictEqual(backdrop[3], [0], 'centre closed under the animation');
assert.ok(F.CENTRE.x + (F.CENTRE.w - F.CENTRE.picW) / 2 >= F.DIALS[0].cx + 200 - 20, 'picture between the dials');
// Live updates: needles only when the value moves, readouts only when the text changes.
let before = ops.length;
F.updateFSeries(cr, parts, data, [1, 0.1, 0.1, 1], '#ff1a1a');
assert.strictEqual(ops.length, before, 'nothing changed, nothing sent');
F.updateFSeries(cr, parts, Object.assign({}, data, { rpm: 2500 }), [1, 0.1, 0.1, 1], '#ff1a1a');
assert.deepStrictEqual(ops.slice(before).map((o) => o[0] + ':' + (o[2] || '')), ['uniform:u_fraction'], 'rpm: one uniform');
before = ops.length;
F.updateFSeries(cr, parts, Object.assign({}, data, { rpm: 2500, stage: 'D', gear: 2, gearMode: 'gear', driveMode: 'sport' }), [1, 0.1, 0.1, 1], '#ff1a1a');
assert.deepStrictEqual(ops.slice(before).map((o) => o[0]), ['pixels'], 'gear/mode: one readout upload');
before = ops.length;
F.updateFSeries(cr, parts, Object.assign({}, data, { rpm: 2500, stage: 'D', gear: 2, gearMode: 'gear', driveMode: 'sport' }), [0, 0.5, 1, 1], '#0080ff');
assert.ok(ops.slice(before).some((o) => o[2] === 'u_accent'), 'recolour reaches the backdrop edge');
assert.ok(ops.slice(before).filter((o) => o[0] === 'pixels').length >= 4, 'faces and readouts repainted');
// Small gauges: fuel when known, coolant otherwise; repainted only on visible change.
assert.strictEqual(F.smallValue(F.SMALL[0], { fuelL: 30 }, { tankLitres: 60 }).f, 0.5);
assert.strictEqual(F.smallValue(F.SMALL[0], { coolant: 90 }, {}).label, 'H2O');
assert.strictEqual(F.smallValue(F.SMALL[1], {}, {}).text, '--');
assert.ok(F.smallValue(F.SMALL[0], { fuelL: 5 }, { tankLitres: 59 }).low, 'reserve');
assert.throws(() => F.updateFSeries(cr, parts, { speed: NaN, rpm: 1 }, [1, 1, 1, 1], '#0080ff'), /Invalid live speed/);

// --- centre mode ---
assert.strictEqual(centreModeOf({ layout: 'fseries', centreView: 'auto' }), 'animation');
assert.strictEqual(centreModeOf({ layout: 'cockpit', centreView: 'auto' }), 'map');
assert.strictEqual(centreModeOf({ layout: 'fseries', centreView: 'map' }), 'map');
assert.strictEqual(centreModeOf({ layout: 'g80', centreView: 'animation' }), 'animation');
assert.strictEqual(centreModeOf({ layout: 'g80' }), 'map', 'old saved settings: map window as before');
assert.strictEqual(MODES.fseries, 8);

// --- integration with ClusterLayers ---
class FakeRenderer extends EventEmitter {
    constructor() { super(); this.backend = 'id7'; this.targets = 'map:1088x480,panel:1920x720';
        this.made = []; this.drops = []; this.sets = []; this.binds = []; this.uniforms = []; }
    connect() { this.emit('ready'); } close() {}
    add(kind, o) { this.made.push(Object.assign({ kind }, o)); return this.made.length; }
    effect(o) { return this.add('effect', o); } image(o) { return this.add('image', o); } asset(o) { return this.add('asset', o); }
    pixels() { return true; } uniform(r, n, v) { this.uniforms.push([r, n, v]); } bind(r, s, a) { this.binds.push([r, s, a]); }
    set(ref, o) { this.sets.push([ref, o]); } drop(ref) { this.drops.push(ref); } status() {}
}
const real = Date.now;
let clock = real();
Date.now = () => clock;
const log = { info() {}, warn() {} };
try {
    const fake = new FakeRenderer(), c = new ClusterLayers(log, null, fake);
    const media = new CentreMedia({ dataDir: '', resources: path.join(APP, 'resources') });
    const entry = media.load('drift');
    c.setCentreSource(() => entry);
    const opts = (more) => Object.assign({ layout: 'fseries', panelTestMode: 'selected_layout', panelTarget: 'panel', accent: 'm',
        colorMode: 'palette', colorBrightness: 100, wazeMap: 'auto', enablePanelTests: true, kombiAuto: 'always',
        coverOriginal: true, centreView: 'auto', centreMotion: 'parked', centreFollow: 'rpm', centreFullRpm: 'auto', centreAnim: 'drift', tankLitres: 59,
        rpm: { max: 5000, red: 4500 } }, more || {});
    c.settings(opts());
    assert.strictEqual(c.status().autoMode, 'always', '0.8.1 reported "always" as off');
    const parked = () => c.sample({ speed: 0, rpm: 790, stage: 'P', gear: 0, oil: 70, coolant: 80, receivedAt: { speed: clock, rpm: clock } });
    const step = (ms, s) => { clock += ms; (s || parked)(); c.autoTick(); c.apply(); };
    // Car switching on (state 8): nothing new, even though parked.
    c.setVehicleState({ statusConditionVehicle: 'FAHRBEREITSCHAFT_HERSTELLEN' });
    for (let i = 0; i < 24; i++) step(250);
    assert.strictEqual(c.status().panelActive, false, 'held while the car starts');
    assert.ok(/switching on\/off/.test(c.status().autoReason), c.status().autoReason);
    c.setVehicleState({ statusConditionVehicle: 'FAHREN' });
    for (let i = 0; i < 16; i++) step(250);
    const st = c.status();
    assert.strictEqual(st.panelActive, true, 'shown after 3 s parked: ' + st.autoReason + ' / ' + st.disarmReason + ' / ' + c.history().split('\n').slice(-4).join(' | '));
    assert.strictEqual(st.activeTestMode, 'fseries');
    assert.strictEqual(st.centreShown, true, 'centre animation added');
    assert.strictEqual(st.centreMode, 'animation');
    const assetRefs = st.assetRefs;
    assert.strictEqual(assetRefs.length, 2);
    assert.ok(assetRefs.every((r) => st.panelRefs.indexOf(r) < 0), 'assets are never set visible or treated as layers');
    assert.ok(fake.sets.every((s) => assetRefs.indexOf(s[0]) < 0), 'no set() on an asset');
    assert.strictEqual(fake.binds.length, 2);
    assert.ok(/automatic KOMBI display, also while driving/.test(st.disarmReason), st.disarmReason);
    // Animation plays parked (driven by the 33 ms timer) ...
    const frames = () => fake.uniforms.filter((u) => u[1] === 'u_frame').length;
    const f0 = frames();
    for (let i = 0; i < 20; i++) { clock += 33; c.tickAnimation(clock); }
    assert.strictEqual(frames(), f0, 'rpm mode (default): idle keeps the first frame');
    // Own timing (setting centreFollow 'time'): plays while parked.
    c.options.centreFollow = 'time';
    for (let i = 0; i < 20; i++) { clock += 33; c.tickAnimation(clock); }
    assert.ok(frames() > f0, 'time mode: frames advance while parked');
    c.options.centreFollow = 'rpm';
    // 0.9.1: frame follows the engine speed while standing, in any selector position (video: N).
    const lastFrame = () => { const u = fake.uniforms.filter((x) => x[1] === 'u_frame'); return u.length ? u[u.length - 1][2][0] : 0; };
    for (let i = 0; i < 8; i++) step(250, () => c.sample({ speed: 0, rpm: 4500, stage: 'N', gear: 0, oil: 70, coolant: 80, receivedAt: { speed: clock, rpm: clock } }));
    for (let i = 0; i < 40; i++) { clock += 33; c.tickAnimation(clock); }
    assert.strictEqual(c.status().centreFollow, 'rpm');
    assert.strictEqual(c.status().centrePlay, 'play', 'standing in N moves');
    assert.strictEqual(lastFrame(), entry.atlas.frames - 1, '4500 rpm (diesel red zone): last frame');
    for (let i = 0; i < 4; i++) step(250, () => c.sample({ speed: 0, rpm: 800, stage: 'N', gear: 0, oil: 70, coolant: 80, receivedAt: { speed: clock, rpm: clock } }));
    for (let i = 0; i < 40; i++) { clock += 33; c.tickAnimation(clock); }
    assert.strictEqual(lastFrame(), 0, 'idle: first frame');
    // 0.9.2: "100 % from 2000 rpm" applies to the shown layout at once, without a rebuild.
    const at2000 = () => { for (let i = 0; i < 4; i++) step(250, () => c.sample({ speed: 0, rpm: 2000, stage: 'N', gear: 0, oil: 70, coolant: 80, receivedAt: { speed: clock, rpm: clock } }));
        for (let i = 0; i < 40; i++) { clock += 33; c.tickAnimation(clock); } return lastFrame(); };
    const partly = at2000(), layersBefore = fake.made.length;
    assert.ok(partly > 0 && partly < entry.atlas.frames - 1, 'auto: 2000 rpm is only part of the way');
    assert.strictEqual(c.status().centreFullRpm, 3600);
    c.settings(opts({ centreFullRpm: '2000' }));
    assert.strictEqual(c.status().panelActive, true, 'layout stays up');
    assert.strictEqual(at2000(), entry.atlas.frames - 1, '2000 rpm: last frame');
    assert.strictEqual(fake.made.length, layersBefore, 'no layer rebuilt');
    c.settings(opts());
    assert.strictEqual(at2000(), partly, 'back to auto');
    // ... and freezes while driving (default).
    for (let i = 0; i < 3; i++) step(250, () => c.sample({ speed: 30, rpm: 1500, stage: 'D', gear: 2, oil: 70, coolant: 80, receivedAt: { speed: clock, rpm: clock } }));
    assert.strictEqual(c.status().panelActive, true, 'kept while driving (always)');
    assert.strictEqual(c.status().centrePlay, 'freeze');
    const f1 = frames();
    for (let i = 0; i < 30; i++) { clock += 33; c.tickAnimation(clock); }
    assert.strictEqual(frames(), f1, 'no frame changes while driving');
    // Switch-off: released at once, layers before assets.
    c.setVehicleState({ statusConditionVehicle: 'FAHRBEREITSCHAFT_BEENDEN' });
    assert.strictEqual(c.status().panelActive, false, 'released at switch-off');
    const firstAsset = Math.min.apply(null, assetRefs.map((r) => fake.drops.indexOf(r)));
    assert.ok(firstAsset > fake.drops.indexOf(st.panelRefs[st.panelRefs.length - 1]), 'assets dropped after every layer');
    assert.ok(/switching off/.test(c.status().disarmReason));
    // A manual test is refused while the state holds.
    assert.strictEqual(c.armPanel(false), false);
    assert.ok(/switching on or off/.test(c.status().disarmReason));
    // Quarantine from cluster-render: refused until it ends.
    c.setVehicleState({ statusConditionVehicle: 'FAHREN' });
    fake.emit('quarantine', 'two KOMBI restarts within 10 min');
    assert.ok(c.status().quarantine);
    assert.strictEqual(c.armPanel(false), false);
    assert.ok(/quarantine/.test(c.status().disarmReason));
    c.autoTick();
    assert.ok(/cluster-render/.test(c.status().autoReason));
    fake.emit('quarantine', '');
    assert.strictEqual(c.status().quarantine, '');
    // Centre animation failing (old renderer without assets) never takes the dials down.
    const fake2 = new FakeRenderer(); fake2.asset = () => 0;
    const c2 = new ClusterLayers(log, null, fake2);
    c2.setCentreSource(() => entry);
    c2.settings(opts({ kombiAuto: 'off' }));
    clock += 1000;
    c2.sample({ speed: 0, rpm: 790, stage: 'P', gear: 0, receivedAt: { speed: clock, rpm: clock } });
    c2.recoveryRequestedAt = 0;
    assert.strictEqual(c2.armPanel(false), true, 'manual test in P');
    assert.strictEqual(c2.status().panelActive, true);
    assert.strictEqual(c2.status().centreShown, false);
    assert.ok(/refused/.test(c2.status().centreError), c2.status().centreError);
    c2.apply();
    assert.strictEqual(fake2.made.filter((m) => m.kind === 'effect' && /u_atlas/.test(m.fs || '')).length, 0, 'not retried every tick');
    c2.restoreOriginal();
} finally { Date.now = real; }

// --- main page miniature: the new layout and the centre, recorded on the real HMI Recorder ---
{
    const theme = T.theme('dark');
    for (const centreView of ['auto', 'map', 'closed']) {
        const rec = new Recorder(1600, 520);
        P.renderMainPage(rec, theme, G, { st: { ready: true, live: true, parked: true, panelActive: false, gearPosition: 'P', speedKmh: 0, engineRpm: 800,
            sampleAgeSeconds: 0, autoMode: 'always', autoReason: 'waiting', drivingAllowed: true, allowed: true, vehicleState: '10 driving ready' },
            layout: 'fseries', accentHex: '#ff2a2a', data: { speed: 0, rpm: 800, stage: 'P', fuelL: 30, oil: 80 }, centreView,
            rpm: { max: 7000, red: 6500, name: 'petrol', source: 'learned' }, tankLitres: 59,
            centre: { status: 'girl.gif · 12 frames', error: '' }, testNotice: '-' });
        const cv = new Canvas(1600, 520);
        play(rec.words(), cv);
        let lit = 0; for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i]) lit++;
        assert.ok(lit > 100000, 'miniature drawn (' + centreView + ')');
    }
}
console.log('Custom Cluster round dials, rev scale, switch-off guard and quarantine tests passed');
