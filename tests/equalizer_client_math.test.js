'use strict';
// The Equalizer app draws the curve and shows the headroom with kit/runtime/dsp-client.js;
// the DSP service and the CarPlay filter use native/equalizer-dsp/core.js and eq_dsp.c.
// All must agree, otherwise the screen shows a different curve than the car plays.
const assert = require('assert');
const Core = require('../native/equalizer-dsp/core');
const Client = require('../kit/runtime/dsp-client');
let tests = 0;
function test(name, fn) { fn(); console.log('PASS ' + name); tests++; }
function random(seed) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }

test('defaults, frequency grid and band types are identical', () => {
    assert.deepStrictEqual(Client.defaults(), Core.defaults());
    assert.deepStrictEqual(Client.FREQUENCIES, Core.FREQUENCIES);
    assert.deepStrictEqual(Client.TYPES, Core.TYPES);
    assert.strictEqual(Client.MAX_BANDS, Core.MAX_BANDS);
    assert(Core.FREQUENCIES.every((f) => Client.FREQ_STEPS.indexOf(f) >= 0), 'every default frequency is reachable with − / +');
    assert.strictEqual(Client.FREQ_STEPS[0], 20); assert.strictEqual(Client.FREQ_STEPS[Client.FREQ_STEPS.length - 1], 20000);
    for (let i = 1; i < Client.FREQ_STEPS.length; i++) {
        const ratio = Client.FREQ_STEPS[i] / Client.FREQ_STEPS[i - 1];
        assert(ratio > 1.03 && ratio < 1.09, 'about 1/12 octave per step: ' + Client.FREQ_STEPS[i]);
    }
});
test('response and auto headroom match the service for random curves', () => {
    const r = random(7);
    for (let n = 0; n < 200; n++) {
        const v = Core.defaults(); v.autoHeadroom = r() < 0.8; v.preampDb = -Math.round(r() * 12);
        v.bands.forEach((b) => {
            b.type = Core.TYPES[Math.floor(r() * 3)]; b.q = Math.round((0.3 + r() * (b.type === 'peak' ? 9.7 : 1.7)) * 10) / 10;
            b.gainDb = Math.round((r() * 24 - 12) * 2) / 2; b.frequencyHz = Client.FREQ_STEPS[Math.floor(r() * Client.FREQ_STEPS.length)];
        });
        Core.validate(v);
        assert.strictEqual(Client.headroom(v), Core.headroom(v));
        for (const hz of [20, 63, 440, 2500, 15000]) assert(Math.abs(Client.response(v, 48000, hz) - Core.response(v, 48000, hz)) < 1e-9);
    }
});
test('seven-band configurations migrate identically and keep the exact key order', () => {
    const old = { enabled: true, preampDb: -2, autoHeadroom: false,
        bands: Core.LEGACY_FREQUENCIES.map((frequencyHz, i) => ({ frequencyHz, gainDb: i - 3, q: 1 + i / 10 })) };
    assert.strictEqual(JSON.stringify(Client.migrate(old)), JSON.stringify(Core.migrate(old)));
    const current = Core.defaults(); current.bands[2].type = 'lowshelf'; current.bands[2].q = 0.7;
    assert.strictEqual(JSON.stringify(Client.migrate(current)), JSON.stringify(Core.validate(current)));
});
console.log(tests + ' client math tests passed');
