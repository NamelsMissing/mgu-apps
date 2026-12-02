'use strict';
// 0.7.1 centre-screen main page: live KOMBI miniature + status cards render for
// every layout and state, stay inside the page, and reuse cached faces.
const assert = require('assert');
const Module = require('module');
const resolve0 = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
    const map = { './kit/canvas': 'canvas', './kit/gauges': 'gauges' }[req];
    if (map && parent && /custom_cluster/.test(parent.filename)) return require.resolve('../kit/runtime/' + map + '.js');
    return resolve0.call(this, req, parent, ...rest);
};
const { Canvas } = require('../kit/runtime/canvas.js');
// On the car ctx.canvas() is the Recorder (kit/runtime/record.js), not a pixel
// Canvas: 0.7.1 crashed there with "Recorder.blit: not a layer". Draw on the
// real Recorder and play the recording back to check pixels.
const { Recorder, play } = require('../kit/runtime/record.js');
const G = require('../kit/runtime/gauges.js');
const T = require('../kit/runtime/themes.js');
const P = require('../apps/custom_cluster/main_page.js');

const base = { ready: true, parked: true, live: true, gearLabel: 'P', speedKmh: 0, engineRpm: 790, sampleAgeSeconds: 1,
    testGuard: 'Ready: real speed/RPM, stopped, selector P', autoMode: 'off', secondsLeft: 0, panelTargetState: 'idle' };
const states = {
    idle: {}, test: { panelActive: true, secondsLeft: 7 }, auto: { panelActive: true, autoRun: true },
    intro: { panelActive: true, introPlaying: true },
    driving: { parked: false, gearLabel: 'D', speedKmh: 52, engineRpm: 1900, testGuard: 'Selector D - P required' },
    offline: { ready: false, live: false, sampleAgeSeconds: null, speedKmh: null, engineRpm: null, gearLabel: null },
};
const sum = (cv, x, y, w, h) => { let s = 0; for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) s += cv.d[(j * cv.w + i) * 4]; return s; };
for (const layout of ['stock', 'cockpit', 'sixwb', 'oem', 'g80', 'sport', 'classic', 'minimal']) {
    for (const [name, extra] of Object.entries(states)) {
        const st = Object.assign({}, base, extra);
        const t = T.theme('m_tricolour'), rec = new Recorder(1600, 520).clear(t.bg);
        P.renderMainPage(rec, t, G, { st, layout, accentHex: '#4db8ff', data: { speed: st.speedKmh, rpm: st.engineRpm, stage: st.gearLabel, oil: 90, coolant: 88 },
            waze: 'Waze: unchanged', driveMode: 'Comfort', intro: 'once per start · sweep', testNotice: 'Select a layout', sixwbTheme: 'comfort' });
        const cv = new Canvas(1600, 520);
        play(rec.words(), cv);
        assert.ok(sum(cv, P.MINI.x, P.MINI.y, P.MINI.w, P.MINI.h) > 0, layout + '/' + name + ': miniature drawn');
        assert.ok(sum(cv, 1100, 52, 476, 400) > 0, layout + '/' + name + ': status cards drawn');
    }
}
// Recording a full page is cheap (no pixel work in JavaScript).
const t = T.theme(), st = Object.assign({}, base), m = { st, layout: 'classic', accentHex: '#ff3344', data: { speed: 0, rpm: 800 },
    waze: '', driveMode: 'Sport', intro: 'off', testNotice: '', sixwbTheme: 'sport' };
P.renderMainPage(new Recorder(1600, 520), t, G, m);
const t0 = Date.now();
for (let i = 0; i < 10; i++) P.renderMainPage(new Recorder(1600, 520), t, G, m);
assert.ok((Date.now() - t0) / 10 < 40, 'recording a page frame stays cheap');
// No pixel images or canvas blits anywhere in the page code.
const src = require('fs').readFileSync(require.resolve('../apps/custom_cluster/main_page.js'), 'utf8');
assert.ok(!/\.blit\(|drawImage|\.image\(|new Canvas/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), 'vector calls only');
console.log('Custom Cluster main page tests passed');
