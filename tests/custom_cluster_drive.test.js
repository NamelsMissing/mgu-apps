'use strict';
// 0.8.0: Live Cockpit layout, colour from the ambient light slot, and the
// automatic display also while driving (kombiAuto 'always') with its guards.
const assert = require('assert');
const Module = require('module');
const resolve0 = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
    if (req === './kit/canvas' && parent && /custom_cluster/.test(parent.filename))
        return require.resolve('../kit/runtime/canvas.js');
    return resolve0.call(this, req, parent, ...rest);
};
const EventEmitter = require('events');
const { ClusterLayers } = require('../apps/custom_cluster/cluster_layers');
const L = require('../apps/custom_cluster/layout_panels');
const C = require('../apps/custom_cluster/cluster_colors');
const { Canvas } = require('../kit/runtime/canvas.js');

let nextRef = 1;
class FakeRenderer extends EventEmitter {
    constructor() { super(); this.backend = 'id7'; this.targets = 'map:1088x480,panel:1920x720'; this.ready = false; this.layers = new Map(); }
    connect() { this.ready = true; this.emit('ready'); } close() {}
    _add(kind, o) { const r = nextRef++; this.layers.set(r, Object.assign({ kind, uniforms: {}, history: [] }, o)); return r; }
    effect(o) { return this._add('effect', o); }
    image(o) { return this._add('image', o); }
    pixels(r) { const l = this.layers.get(r); if (!l) return false; l.uploads = (l.uploads || 0) + 1; return true; }
    uniform(r, n, v) { const l = this.layers.get(r); if (l) { l.uniforms[n] = v.slice(); l.history.push([n, v[0]]); } }
    set(r, o) { const l = this.layers.get(r); if (l) Object.assign(l, o); }
    drop(r) { this.layers.delete(r); }
    status() {}
}
const real = Date.now;
let clock = real();
Date.now = () => clock;
const log = { info() {}, warn() {} };
const settings = (more) => Object.assign({ layout: 'cockpit', panelTestMode: 'selected_layout', panelTarget: 'panel',
    accent: 'm', colorMode: 'palette', colorBrightness: 100, sixwbTheme: 'comfort', sixwbColorSource: 'original',
    enablePanelTests: true, kombiAuto: 'always', coverOriginal: true, intro: 'off', needleSweep: true }, more || {});
const idle = (c) => c.cr.emit('status', 'target panel: slot 0x203 scene 0x1 1920x720: idle; scene published\nslot 0x203 status 1: 0x1 class 0 map 0');
function feed(c, speed, stage, rpm) {
    c.sample({ speed, rpm: rpm == null ? 1800 : rpm, stage, gear: stage === 'D' ? 4 : 0, receivedAt: { speed: clock, rpm: clock } });
}
function drive(c, ms, speed, stage, opts) {
    const end = clock + ms; let n = 0;
    while (clock < end) {
        clock += 50; n++;
        if (!(opts && opts.silent) && n % 4 === 0) feed(c, speed, stage);
        if (n % 5 === 0) { c.autoTick(); c.apply(); }
        c.tickAnimation(clock);
    }
}
const shown = (c) => c.status().panelActive;

try {
    // --- Live Cockpit geometry and artwork
    const ps = L.path('cockpit', L.SIDES[0]);
    assert.strictEqual(ps.length, 25, '24 equal segments');
    const seg = []; for (let i = 1; i < ps.length; i++) seg.push(Math.hypot(ps[i][0] - ps[i - 1][0], ps[i][1] - ps[i - 1][1]));
    assert.ok(Math.max(...seg) / Math.min(...seg) < 1.05, 'segment index follows the arc length');
    assert.ok(ps.every(p => p[0] >= 0 && p[0] <= 256 && p[1] >= 0 && p[1] <= 256));
    assert.ok(L.ticks('cockpit', L.SIDES[0]).length === 14 && L.ticks('cockpit', L.SIDES[1]).length === 7);
    const f = L.face('cockpit', L.SIDES[0], '#ff2a6a', Canvas);
    let lit = 0; for (let i = 3; i < f.d.length; i += 4) if (f.d[i] > 0) lit++;
    assert.ok(lit > 3000, 'outline, ticks and labels drawn');
    assert.deepStrictEqual(L.bandColor('oem', [0.1, 0.2, 0.3, 1]), [0.1, 0.2, 0.3, 1]);
    assert.ok(L.bandColor('cockpit', [1, 0, 0, 1])[1] > 0.5, 'lit band lighter than the outline');
    assert.ok(/^#[0-9a-f]{6}$/.test(L.bandHex('cockpit', '#ff2a6a')));

    // --- ambient colours
    assert.strictEqual(C.colorHex(C.resolveColor({ colorMode: 'ambient', ambientSlot: 5 })), C.colorHex(C.resolveColor({ colorMode: 'palette', accent: 'blue' })));
    assert.strictEqual(C.colorHex(C.resolveColor({ colorMode: 'ambient', ambientSlot: 5, ambient5: 'pink' })), C.colorHex(C.resolveColor({ accent: 'pink' })));
    assert.strictEqual(C.colorHex(C.resolveColor({ colorMode: 'ambient', ambientSlot: null, accent: 'cyan' })), C.colorHex(C.resolveColor({ accent: 'cyan' })), 'no slot yet: palette colour');
    assert.ok(C.AMBIENT_DEFAULT.every(k => C.PALETTE[k]), 'every default slot colour exists');

    // --- automatic display, parked and while driving
    const c = new ClusterLayers(log, null, new FakeRenderer());
    c.settings(settings({ colorMode: 'ambient' }));
    idle(c);
    feed(c, 0, 'P', 780);
    drive(c, 3600, 0, 'P');
    assert.ok(shown(c), 'shown parked after the 3 s settle');
    const layers = [...c.cr.layers.values()];
    assert.ok(layers.every(l => l.w === 1920 || l.x + l.w <= 416 || l.x >= 1504), 'only the backdrop crosses the centre');
    const back = layers.find(l => l.w === 1920);
    assert.ok(back && back.uniforms.u_color.slice(0, 3).join() === '0,0,0' && back.uniforms.u_window[0] === 1, 'black backdrop, Waze window open');
    // ambient slot arrives: recoloured in place
    const count = c.cr.layers.size;
    c.setAmbientSlot(5);
    assert.strictEqual(c.cr.layers.size, count, 'no layers rebuilt');
    const blue = C.colorHex(C.resolveColor({ accent: 'blue' }));
    assert.ok([...c.cr.layers.values()].some(l => l.uniforms.u_accent && C.colorHex(l.uniforms.u_accent) === blue), 'ambient colour on the plates');
    assert.strictEqual(c.status().ambientSlot, 5);
    // drive off: stays shown, the speed follows
    drive(c, 3000, 42, 'D');
    assert.ok(shown(c), 'stays on while driving');
    assert.strictEqual(c.status().autoReason, 'showing (driving)');
    drive(c, 20000, 88, 'D');
    assert.ok(shown(c), 'renewed while driving (beyond the 12 s test time)');
    const band = [...c.cr.layers.values()].find(l => l.kind === 'effect' && l.x < 416 && /u_fraction/.test(l.fs || ''));
    const last = band.history.filter(h => h[0] === 'u_fraction').pop()[1];
    assert.ok(Math.abs(last - L.fraction('cockpit', L.SIDES[0], 88)) < 0.01, 'speed band at 88 km/h');
    // speed data late: BMW's cluster comes back at once
    drive(c, 5000, 88, 'D', { silent: true });
    assert.ok(!shown(c), 'released when speed/RPM are older than 4.5 s');
    assert.strictEqual(c.cr.layers.size, 0);
    assert.ok(/not fresh enough/.test(c.status().autoReason));
    // fresh again: back after the settle time (once BMW's release is confirmed),
    // and no needle sweep while moving
    idle(c);
    drive(c, 3800, 90, 'D');
    assert.ok(shown(c), 'back once the data is fresh again');
    const band2 = [...c.cr.layers.values()].find(l => l.kind === 'effect' && l.x < 416 && /u_fraction/.test(l.fs || ''));
    assert.ok(band2.history.filter(h => h[0] === 'u_fraction').every(h => h[1] < 0.5), 'no sweep while driving');
    // KOMBI display lost while driving: released, not shown again in this run
    c.cr.emit('target', 'panel', 'unavailable', null, 'display service not available');
    assert.ok(!shown(c) && c.cr.layers.size === 0);
    idle(c);
    drive(c, 8000, 90, 'D');
    assert.ok(!shown(c), 'crash guard keeps it off');
    assert.strictEqual(c.status().drivingAllowed, false);
    c.close();

    // --- 'parked' mode still releases when moving; manual test needs P
    const p = new ClusterLayers(log, null, new FakeRenderer());
    p.settings(settings({ kombiAuto: 'parked' }));
    idle(p);
    feed(p, 0, 'P', 780);
    drive(p, 3600, 0, 'P');
    assert.ok(shown(p));
    drive(p, 400, 12, 'D');
    assert.ok(!shown(p), "'parked' releases when the car moves");
    feed(p, 30, 'D');
    assert.strictEqual(p.armPanel(), false, 'manual test only parked, whatever the automatic mode');
    p.close();
    console.log('Custom Cluster Live Cockpit, ambient colour and driving tests passed');
} finally {
    Date.now = real;
}
