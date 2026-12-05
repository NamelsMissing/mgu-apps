'use strict';
// End-to-end UI flow with the real app, persistence and a mock audio provider.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { headUnit } = require('./hu-stub');
const { provider } = require('./test_equalizer');
const { Storage } = require('../../apps/equalizer/storage');
const { Service } = require('../../native/equalizer-dsp/server');

async function main() {
    const root = path.resolve(__dirname, '../..'), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-ui-'));
    const out = path.resolve(root, '../qa/mapped'); fs.mkdirSync(out, { recursive: true });
    const p = provider(); let image, speed = null;
    const dsp = new Service({ runtime: path.join(dataDir, 'unused-run'), stateFile: path.join(dataDir, 'dsp-state.json'), carplay: false });
    // Simulated CarPlay switch of the DSP service (the real one is covered by tests/equalizer_carplay.test.js).
    const carplay = { enabled: false, phase: 'off', active: false, pid: 0, reason: '', error: '', filter: null, busy: false };
    const carplayCalls = [];
    const status = () => Object.assign(dsp.status(), { carplay: Object.assign({}, carplay) });
    const hu = headUnit(path.join(root, 'dist/equalizer'), {
        dataDir, sets: {}, log: { info() {}, warn() {}, error(e) { throw e; } },
        image: async (name, cv) => { image = cv; },
    });
    hu.ui.text = async () => {};
    p.sig.watch = async (iface, inst, handlers) => { if (handlers && handlers.statusCarSpeed2) speed = handlers.statusCarSpeed2; return {}; };
    hu.ctx.signals = p.sig;
    hu.ctx.onStatusText = (t) => { hu.lastStatus = t; };
    // UI checks use the real configuration service with direct transport. The
    // separate DSP suite exercises the native Unix sockets in GitHub CI.
    hu.ctx.dspRequest = async (q, opts) => {
        if (q.op === 'status') return status();
        if (q.op === 'carplay') {
            carplayCalls.push({ action: q.action, timeout: opts && opts.timeout });
            if (q.action === 'enable' || q.action === 'activate') Object.assign(carplay, { enabled: true, phase: 'active', active: true, pid: 4242,
                filter: { armed: 1, rate: 48000, processed_frames: 480000, bypassed_frames: 96000, dsp_blocks: 400, dsp_avg_us: 512.3, dsp_max_us: 990.1, applies: 2, rejects: 0 } });
            if (q.action === 'disable') Object.assign(carplay, { enabled: false, phase: 'off', active: false, pid: 0, filter: null });
            return status();
        }
        return Object.assign(dsp.set(q.config, q.expectedRevision), { carplay: Object.assign({}, carplay) });
    };
    const press = async (name) => { assert(hu.handlers[name], name); await hu.handlers[name]({ row: 0 }); };
    const target = (key) => { const q = hu.display.pageTargets.find((x) => x.key === key); assert(q, 'target ' + key); return q.run(); };
    const state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'equalizer-state.json'), 'utf8'));
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const shot = async (name) => {
        await hu.loopFn(); assert(image);
        assert(hu.lastStatus, 'status hook'); assert(!/nicht bestätigt|Ungültig|Cannot|undefined/.test(hu.lastStatus), name + ': ' + hu.lastStatus);
        fs.writeFileSync(path.join(out, name + '.png'), Buffer.isBuffer(image) ? image : image.png());
        (hu.display.pageTargets || []).forEach((q) => assert.equal(typeof q.run, 'function', 'controller target ' + q.key));
    };
    try {
        hu.start(); await wait(100);
        await press('BTN_REFRESH'); assert.equal(p.state.writes.length, 0);
        // ---- DSP: 15 bands, frequency on the 1/12-octave grid, Q, filter type, preamp ----
        assert.equal(dsp.config.bands.length, 15);
        await shot('dsp-15-bands');
        await press('BTN_INC'); assert.equal(dsp.config.bands[0].gainDb, 0, 'DSP changes remain staged');
        await press('BTN_APPLY'); assert.equal(dsp.config.bands[0].gainDb, 0.5);
        await press('BTN_DEC'); await press('BTN_APPLY'); assert.equal(dsp.config.bands[0].gainDb, 0);
        await press('BTN_NEXT'); await press('BTN_NEXT'); await press('BTN_NEXT');   // band 4 = 100 Hz
        await press('BTN_PARAM'); await press('BTN_DEC'); await press('BTN_DEC'); await press('BTN_APPLY');
        assert.equal(dsp.config.bands[3].frequencyHz, 90, '1/12-octave steps: 100 -> 95 -> 90 Hz');
        await press('BTN_INC'); await press('BTN_INC'); await press('BTN_INC'); await press('BTN_APPLY');
        assert.equal(dsp.config.bands[3].frequencyHz, 106);
        await press('BTN_PARAM'); await press('BTN_DEC'); await press('BTN_APPLY'); assert.equal(dsp.config.bands[3].q, 1.3);
        await press('BTN_PARAM'); await press('BTN_INC'); await press('BTN_APPLY'); assert.equal(dsp.config.bands[3].type, 'lowshelf');
        await press('BTN_PARAM'); await press('BTN_DEC'); await press('BTN_APPLY'); assert.equal(dsp.config.preampDb, -0.5);
        await target('band-3'); await press('BTN_PARAM');   // back to Gain
        for (let i = 0; i < 8; i++) await press('BTN_INC');
        await press('BTN_APPLY'); assert.equal(dsp.config.bands[3].gainDb, 4);
        await shot('dsp-lowshelf');
        // Q of a shelf is limited to 2; switching a wide peak to a shelf resets Q.
        const v = JSON.parse(JSON.stringify(dsp.config)); v.bands[5].q = 8; dsp.set(v, dsp.revision);
        await press('BTN_REFRESH'); await target('band-5');
        await press('BTN_PARAM'); await press('BTN_PARAM'); await press('BTN_PARAM');   // Typ
        await press('BTN_INC'); await press('BTN_APPLY');
        assert.equal(dsp.config.bands[5].type, 'lowshelf'); assert.equal(dsp.config.bands[5].q, 0.7);
        await press('BTN_PARAM'); await press('BTN_PARAM');   // back to Gain
        // Immediate enable/disable must persist without separately pressing Apply.
        await target('dsp-on'); assert.equal(dsp.config.enabled, true, 'DSP ON must commit immediately');
        await target('dsp-bypass'); assert.equal(dsp.config.enabled, false, 'BYPASS must commit immediately');
        // ---- BMW sound: automatic detection, read-only ----
        for (let i = 0; i < 3; i++) await press('BTN_PAGE'); // DSP -> tone -> profiles -> setup
        await shot('setup-idle');
        await press('BTN_APPLY');                            // Erkennung starten
        await shot('setup-recording');
        for (const [key, values] of [[30, [-12, 12, 0]], [31, [-10, 10, 0]]]) {
            for (const value of values) { p.state.system[key] = value; await wait(800); }
        }
        await press('BTN_APPLY');                            // Auswerten
        await shot('setup-result');
        await press('BTN_APPLY');                            // Speichern
        assert.equal(state().bindings.bass.key, 30); assert.equal(state().bindings.treble.key, 31);
        assert.equal(state().bindings.bass.low, -12); assert.equal(state().bindings.bass.center, 0);
        assert.equal(state().bindings.treble.high, 10);
        assert.equal(p.state.writes.length, 0, 'detection must never write');
        // ---- BMW-Klang uses the detected controls ----
        for (let i = 0; i < 4; i++) await press('BTN_PAGE'); // setup -> diag -> carplay -> DSP -> tone
        await shot('tone-live');
        await press('BTN_INC'); assert.equal(p.state.system[30], 0, 'edits are staged');
        await press('BTN_APPLY'); assert.equal(p.state.system[30], 1);
        // ---- Profiles ----
        await press('BTN_PAGE');
        await press('BTN_NEXT'); await press('BTN_NEXT'); await press('BTN_NEXT');
        await press('BTN_DEC'); assert.equal(state().dspProfiles['1'].config.bands.length, 15);
        await press('BTN_PROFILE_EDIT'); await press('BTN_INC'); await press('BTN_APPLY');
        assert.equal(state().dspProfiles['1'].name, 'Qrofil 1');
        const altered = JSON.parse(JSON.stringify(dsp.config)); altered.bands[0].gainDb = 6; dsp.set(altered, dsp.revision);
        p.state.system[30] = 0; await press('BTN_REFRESH'); await press('BTN_INC');
        assert.equal(dsp.config.bands[0].gainDb, 6, 'profile preview does not write');
        await press('BTN_APPLY'); assert.equal(dsp.config.bands[0].gainDb, 0); assert.equal(p.state.system[30], 0, 'DSP profile leaves native BMW values alone');
        // ---- CarPlay tab ----
        for (let i = 0; i < 3; i++) await press('BTN_PAGE'); // profiles -> setup -> diag -> carplay
        await shot('carplay-off');
        await press('BTN_APPLY');
        assert.equal(carplayCalls.length, 0, 'no standstill confirmation: nothing is switched');
        speed({ speedVehicleCentreOfGravity: 0 });
        await press('BTN_APPLY'); assert.equal(carplayCalls.length, 0, 'first tap only asks for confirmation');
        await shot('carplay-confirm');
        await press('BTN_APPLY');
        assert.deepEqual(carplayCalls, [{ action: 'enable', timeout: 60000 }]);
        await shot('carplay-active');
        speed({ speedVehicleCentreOfGravity: 8 });
        await press('BTN_APPLY'); await press('BTN_APPLY'); assert.equal(carplayCalls.length, 1, 'refused while driving');
        speed({ speedVehicleCentreOfGravity: 0 });
        await press('BTN_APPLY'); await press('BTN_APPLY'); assert.equal(carplayCalls[1].action, 'disable');
        // ---- Diagnose ----
        await press('BTN_PAGE'); for (let i = 0; i < 4; i++) await press('BTN_PAGE');
        await press('BTN_APPLY');
        const diagnostic = JSON.parse(fs.readFileSync(path.join(dataDir, 'equalizer-diagnostics.json')));
        assert.equal(diagnostic.app, 'equalizer'); assert(!JSON.stringify(diagnostic).includes('VIN'));
        await shot('diagnostics');
        assert(new Storage(dataDir, { warn() {} }).state.bindings.bass);
        console.log('PASS UI: 15 bands with frequency/Q/type/preamp, bypass, automatic BMW detection without writes, BMW-Klang, DSP profiles, CarPlay switch with standstill and confirmation, export, controller targets and persistence');
        console.log('UI preview files: ' + out);
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
}
main().then(() => process.exit(0), (e) => { console.error(e.stack); process.exit(1); });
