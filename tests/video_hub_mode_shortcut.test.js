'use strict';
// Video Hub 0.7.0 (issue #29): MODE on the steering wheel pressed twice, parked only and off by default; what the
// last video was (resume.js); and the build for a car whose firmware lacks one of the fields.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, doublePress, DOUBLE_MS, REQUEST_MS } = require('../apps/mgu_video_hub/mode_shortcut');
const { ParkedGuard } = require('../apps/mgu_video_hub/safety');
const resumeStore = require('../apps/mgu_video_hub/resume');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, error() {} };

function presses() {
    let t = 0; const hits = [], press = doublePress(ms => hits.push(ms), () => t);
    const tap = () => { press('TASTER_GEDRUECKT'); press('KEINE_AKTION'); };
    tap(); t += DOUBLE_MS; tap();
    assert.deepStrictEqual(hits, [DOUBLE_MS], 'two presses within 600 ms');
    t += 100; tap();
    assert.strictEqual(hits.length, 1, 'a third press belongs to nothing');
    t += DOUBLE_MS + 1; tap();
    assert.strictEqual(hits.length, 1, 'too slow');
    t += 5000; press(1); for (let i = 0; i < 5; i++) { t += 100; press(1); }
    assert.strictEqual(hits.length, 1, 'held: the car repeats the value, that is one press');
    press('SIGNAL_UNGUELTIG'); press(1);
    assert.strictEqual(hits.length, 1, 'an invalid signal is no release');
    press(0); t += 5000;
    press({ name: 'TASTER_GEDRUECKT' }); press({ name: 'KEINE_AKTION' }); t += 200; press({ value: 1 });
    assert.strictEqual(hits.length, 2, 'values that come as objects');
}

/** A stand-in for the kit's context: what the car sends goes in through car.*. */
function setup(over) {
    const car = { handlers: {}, set: Object.assign({ modeShortcut: true, mirror: 'off', background: 'sound' }, over), shown: {}, requests: 0, started: 0,
        fields: { statusSearchSwitch1: {}, statusSpecialFunctionButton: {} }, t: 100000 };
    const ctx = { log: quiet,
        signals: { loadConfig: () => ({ fields: car.fields }), watch: (i, n, h) => { Object.assign(car.handlers, h); return Promise.resolve({}); } },
        settings: { get: k => car.set[k], onChange: fn => { car.change = fn; } },
        ui: { isVisible: n => !!car.shown[n], hasFocus: () => true, onVisible: fn => { car.visible = fn; } },
        requestMain: () => { car.requests++; return car.refuse ? Promise.reject(new Error('no')) : Promise.resolve(); } };
    car.speed = v => car.handlers.statusCarSpeed2({ speedVehicleCentreOfGravity: v });
    car.twice = () => ['KEINE_AKTION', 'TASTER_GEDRUECKT', 'KEINE_AKTION', 'TASTER_GEDRUECKT', 'KEINE_AKTION']
        .forEach(v => { car.t += 100; car.handlers.statusSpecialFunctionButton({ operationPushButtonSpecialFunction: v }); });
    if (over && over.noField) delete car.fields.statusSpecialFunctionButton;
    car.link = boot(ctx, new ParkedGuard(), () => { car.started++; }, { now: () => car.t });
    return car;
}

async function wheel() {
    let car = setup();
    assert.strictEqual(car.started, 0, 'started with the head unit: no player');
    car.twice(); await sleep(5);
    assert.strictEqual(car.requests, 0, 'no speed yet: nothing');
    car.speed(1024); car.twice(); await sleep(5);
    assert.strictEqual(car.requests, 0, 'moving: nothing');
    assert.ok(/only while parked/.test(car.link.status), car.link.status);
    car.speed(0);
    for (let i = 0; i < 2; i++) ['TASTER_GEDRUECKT', 'KEINE_AKTION'].forEach(v => car.handlers.statusSearchSwitch1({ operationPushButtonAudioAutomaticTuningSteeringWheel: v }));
    await sleep(5);
    assert.strictEqual(car.requests, 0, 'the track buttons are not MODE');
    car.twice(); await sleep(5);
    assert.strictEqual(car.requests, 1, 'parked: the car is asked to show the app');
    assert.deepStrictEqual(car.link.pending, { until: car.link.pending.until, hud: false });
    assert.ok(car.link.pending.until - car.t <= REQUEST_MS);
    car.shown.MAIN = true; car.visible('MAIN', true); car.visible('MAIN', true);
    assert.strictEqual(car.started, 1, 'the player starts once');
    let moved = 0; car.link.moving = () => moved++;
    car.speed(1024);
    assert.ok(car.link.pending === null && moved === 1, 'moving off takes the request back');
    car.speed(0); car.twice(); await sleep(5);
    assert.ok(car.link.pending && car.requests === 1, 'already in front: no request to the car');
    // the settings page and a change of the setting take it back too
    car.visible('SETTINGS', true); assert.strictEqual(car.link.pending, null);
    car.set.modeShortcut = false; car.change(); car.twice();
    assert.ok(car.link.pending === null && /^Off/.test(car.link.status));

    car = setup({ modeShortcut: undefined }); car.speed(0); car.twice(); await sleep(5);
    assert.strictEqual(car.requests, 0, 'off unless switched on');
    car = setup({ mirror: 'hud' }); car.speed(0); car.twice(); await sleep(5);
    assert.ok(car.started === 1 && car.requests === 0 && car.link.pending.hud, 'HUD: the central display keeps what it shows');
    car = setup({ mirror: 'hud', background: 'stop' }); car.speed(0); car.twice(); await sleep(5);
    assert.ok(car.requests === 1 && !car.link.pending.hud, 'not in the background: the app is shown');
    car = setup(); car.refuse = true; car.speed(0); car.twice(); await sleep(5);
    assert.ok(car.link.pending === null && /refused/.test(car.link.status), 'refused by the car');
    car = setup({ noField: true });
    assert.ok(/does not report/.test(car.link.status), 'a firmware without the field says so');
}

async function resume(dir) {
    let t = 0; const at = () => JSON.parse(fs.readFileSync(path.join(dir, 'resume.json'), 'utf8'));
    let r = resumeStore(dir, quiet, { now: () => t });
    assert.strictEqual(r.read(), null);
    const video = { source: { type: 'local', id: 'USB:/a.mp4', path: '/a.mp4' }, playing: true, position: 5 };
    r.save(video, false); await sleep(30);
    assert.deepStrictEqual(at(), { type: 'local', id: 'USB:/a.mp4', seconds: 5 }, 'the key only, no path');
    video.position = 9; t = 1000; r.save(video, false); await sleep(30);
    assert.strictEqual(at().seconds, 5, 'not written all the time');
    r.save(video, true);
    assert.strictEqual(at().seconds, 9, 'at once when it stops');
    video.position = 20; t = 60000; r.save(video, false); video.position = 21; r.save(video, true); await sleep(30);
    assert.strictEqual(at().seconds, 21, 'a slower background write never replaces a newer one');
    video.playing = false; video.position = 50; r.save(video, true);
    assert.strictEqual(at().seconds, 21, 'nothing plays: nothing to save');
    video.ended = true; r.save(video, false); await sleep(30);
    assert.strictEqual(at().seconds, 0, 'played to its end: from the start again');
    r = resumeStore(dir, quiet);
    assert.deepStrictEqual(r.read(), { type: 'local', id: 'USB:/a.mp4', seconds: 0 }, 'kept over a restart');
    fs.writeFileSync(path.join(dir, 'resume.json'), '{"type":"local","id":5,"seconds":-1}');
    assert.strictEqual(resumeStore(dir, quiet).read(), null, 'a broken file is ignored');
}

function build(dir) {
    const catalog = path.join(dir, 'catalog.json');
    fs.writeFileSync(catalog, JSON.stringify({ interfaces: {
        'de.bmw.infotainment.controlelements.SteeringWheelPushButton': { fields: { statusSearchSwitch1: {} } },
        'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState': { fields: {} },
        'de.bmw.infotainment.vehicle.Vehicle2': { fields: {} } } }));
    const code = 'import sys, json\nsys.path.insert(0, "kit/tools")\nimport build\nspec = json.load(open("apps/mgu_video_hub/app.json"))\n' +
        'm = build.manifest_for(json.loads(json.dumps(spec)))\ngone = build.fit_to_unit(m, spec, sys.argv[1])\nprint(json.dumps([gone, m["proxies"]]))';
    const run = file => JSON.parse(cp.execFileSync('python3', ['-B', '-c', code, file], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }));
    const wheelName = 'de.bmw.infotainment.controlelements.SteeringWheelPushButton', media = 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState';
    let [gone, proxies] = run(catalog);
    assert.deepStrictEqual(gone.sort(), [wheelName + '.statusSpecialFunctionButton', media + '.menu']);
    assert.deepStrictEqual(proxies[wheelName].attributes, { statusSearchSwitch1: 'rs' }, 'the track buttons stay');
    assert.ok(!proxies[media], 'an interface with nothing left goes');
    assert.deepStrictEqual(proxies['de.bmw.infotainment.vehicle.Vehicle2'].attributes, { statusCarSpeed2: 'rs' }, 'what the app needs is never taken out');
    [gone, proxies] = run(path.join(dir, 'none.json'));
    assert.deepStrictEqual(gone, [], 'no catalog: everything stays');
    assert.strictEqual(proxies[wheelName].attributes.statusSpecialFunctionButton, 'rs');
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '../apps/mgu_video_hub/app.json'), 'utf8'));
    assert.strictEqual(spec.settings.find(s => s.key === 'modeShortcut').default, false, 'off by default');
    assert.strictEqual(spec.mguAppStartType, 'autostart', 'MODE is heard before the app was opened');
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vhub-mode-'));
    try {
        presses();
        await wheel();
        await resume(dir);
        build(dir);
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
    console.log('Video Hub MODE tests passed: double press, parked only, off by default, HUD, last video, a firmware without the field');
    process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
