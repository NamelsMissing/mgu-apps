'use strict';
// Issue #30 (G30, 25 December): the head unit's diagnostic transport answers
// APP_REQUEST_TEMPORARILY_NOT_ACCEPTED. Offline simulation, no vehicle access.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const realDiag = require('../kit/runtime/diag');

const APP = path.join(__dirname, '../apps/g21_wheelheat');
const T0 = Date.UTC(2026, 11, 25, 9, 58, 0);
const pos = (did, ...p) => [0x62, did >> 8, did & 255, ...p];
const REFUSED = 'transport refused: APP_REQUEST_TEMPORARILY_NOT_ACCEPTED';
const refuse = () => { throw new Error(REFUSED); };

/** G30 with BDC_G11, FAS_G11 / BFS_G11 seat modules and IHKA_G11.
 * hook(request) may throw (refused) or return a reply / null (timeout). */
function g30(hook) {
    const seats = { 0x6D: { level: 0, until: 0 }, 0x6E: { level: 0, until: 0 } };
    const heat = { 0x02: 0, 0x03: 0 };
    let wheelUntil = 0;
    const level = a => Date.now() < seats[a].until ? seats[a].level : 0;
    const car = { seats, heat, level, sent: [], hook };
    car.physical = async (addr, sid, data) => {
        const did = (data[0] << 8) | data[1];
        const req = { addr, sid, did, data: Array.from(data), at: Date.now() };
        const early = car.hook && await car.hook(req, car);
        if (early !== undefined) return early;
        car.sent.push(req);
        if (sid === 0x31) {
            if (data[4] === 1) heat[data[3]] = heat[data[3]] ? 0 : 1;
            return [0x71, 1, 0xA1, 0x26, ...new Array(42).fill(0)];
        }
        if (sid === 0x2E) {
            if (seats[addr]) seats[addr] = { level: data[2], until: Date.now() + 120000 };
            if (did === 0xD074) wheelUntil = Date.now() + data[2] * 1000;
            return [0x6E, data[0], data[1]];
        }
        if (did === 0xF150) return pos(did, 0x0F, ...({ 0x40: [0x20, 0x50], 0x78: [0x21, 0xB0] }[addr] || [0x21, 0xF0]));
        if (did === 0xD701) return pos(did, ...new Array(15).fill(0), 2, ...new Array(9).fill(0));
        if (did === 0xD714) return pos(did, level(addr), 25, 0, 28, 0, 0, 0, 0);
        if (did === 0xD074) return pos(did, ...(Date.now() < wheelUntil ? [1, 0, 0x44, 2, 1] : [0, 0, 0, 1, 1]));
        if (did === 0xD8DB) return pos(did, ...Array.from({ length: 28 }, (_, i) => i === 5 ? heat[2] : i === 7 ? heat[3] : 0));
        return [0x7F, 0x22, 0x31];
    };
    return car;
}

function boot(t, car, override) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: T0 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelheat-busy-'));
    const file = path.join(dir, 'settings.json');
    const values = Object.assign({ autoEnabled: true, belowTemp: 8, minVehicleOffMins: 0, wheelAuto: false, wheelMins: 2,
        seatDriver: true, seatPassenger: true, seatLevel: 3, seatMins: 2, testNextStartup: true }, override);
    const listeners = [], watchers = {}, drawn = [];
    const save = () => fs.writeFileSync(file, JSON.stringify(values));
    save();
    const settings = { file, loadSource: 'test', saveError: null, get: k => values[k],
        set(k, v) { values[k] = v; save(); listeners.forEach(fn => fn(k, v)); }, onChange: fn => listeners.push(fn) };
    class FakeDiag {
        constructor() { this.p = {}; this.available = true; }
        async init() {}
        physical(...a) { return car.physical(...a); }
    }
    let def, render;
    const stubs = { './kit/mgu': { run: d => { def = d; } }, './kit/gauges': { frame() {}, panel() {} },
        './kit/diag': Object.assign({}, realDiag, { Diag: FakeDiag }) };
    const original = Module._load;
    Module._load = function (request, parent, ...rest) {
        return parent && parent.filename && parent.filename.startsWith(APP) && stubs[request] || original.call(this, request, parent, ...rest);
    };
    for (const k of Object.keys(require.cache)) if (k.startsWith(APP)) delete require.cache[k];
    try { require(path.join(APP, 'main.js')); } finally { Module._load = original; }
    const cv = { clear: () => cv, fillRect() {}, text(s) { drawn.push(String(s)); } };
    def.start({ uptimeMs: () => null, settings, dataDir: dir, app: { startReason: 'TEST' }, spec: { version: 'test' },
        log: { info() {}, warn() {}, error() {} },
        signals: { watch: async (iface, _v, handlers) => { watchers[iface] = handlers; return { available: true }; } },
        ui: { onClick() {}, onVisible() {}, isVisible: () => false, image() {} },
        loop: (_n, _f, fn) => { render = fn; }, theme: () => ({}), canvas: () => cv });
    const signal = (iface, name, value) => watchers[iface] && watchers[iface][name](value);
    const app = { values, settings, car,
        vehicle: raw => signal('de.bmw.infrastructure.VehicleCondition', 'VehicleCondition', { statusConditionVehicle: raw }),
        async tick(ms) {
            for (let done = 0; done < ms; done += 250) {
                signal('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: 0 });
                signal('de.bmw.infrastructure.EnvironmentalInformation', 'ExteriorTemperature', { temperatureExterior: 92 });
                t.mock.timers.tick(250);
                for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r));
            }
        },
        events: kind => JSON.parse(fs.readFileSync(path.join(dir, 'heating_events.json'), 'utf8')).filter(e => !kind || e.kind === kind),
        writes: addr => car.sent.filter(r => r.sid === 0x2E && r.addr === addr),
        screen() { drawn.length = 0; render(); return drawn.join('\n'); } };
    return app;
}
const elapsed = () => Date.now() - T0;
const levels = list => list.map(w => w.data[2]);

test('a transport that stays busy for 85 s does not use up the seat start attempts', async t => {
    const car = g30(r => elapsed() > 12000 && elapsed() < 97000 ? refuse() : undefined);
    const app = boot(t, car);
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(118000);
    assert.equal(car.level(0x6D), 3, 'driver seat heats');
    assert.equal(car.level(0x6E), 3, 'passenger seat heats');
    assert.deepEqual([levels(app.writes(0x6D)), levels(app.writes(0x6E))], [[3], [3]], 'one ON each');
    assert.equal(app.events('START FAILED').length, 0);
});

test('a transport that never recovers ends with the start window, without any write', async t => {
    const car = g30(() => elapsed() > 12000 ? refuse() : undefined);
    const app = boot(t, car);
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(300000);
    assert.equal(car.sent.filter(r => r.sid !== 0x22).length, 0);
    assert(app.events('START FAILED').length + app.events('START EXPIRED').length >= 2);
});

test('a refused seat or wheel ON write was not sent and is asked again', async t => {
    const refusals = {};
    const car = g30(r => {
        if (r.sid !== 0x2E) return undefined;
        refusals[r.addr] = (refusals[r.addr] || 0) + 1;
        return refusals[r.addr] <= 6 ? refuse() : undefined;
    });
    const app = boot(t, car, { wheelAuto: true });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(70000);
    assert.deepEqual([car.level(0x6D), car.level(0x6E)], [3, 3]);
    assert.equal(app.writes(0x40).filter(w => w.data[2] > 0).length, 1, 'wheel ON sent once');
});

test('a level set by hand between a refused write and the next try is left alone', async t => {
    let changed = false;
    const car = g30((r, c) => {
        if (r.sid !== 0x2E || r.addr !== 0x6D || changed) return undefined;
        changed = true;
        c.seats[0x6D] = { level: 1, until: Infinity };
        return refuse();
    });
    const app = boot(t, car, { seatPassenger: false });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(150000);
    assert.deepEqual(app.writes(0x6D), []);
    assert.equal(car.level(0x6D), 1);
});

test('a cooldown timer that fires early against the clock does not block the passenger seat', async t => {
    const car = g30();
    const app = boot(t, car);
    const timeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => timeout(fn, ms > 2000 && ms <= 3000 ? ms - 250 : ms, ...a);
    t.after(() => { globalThis.setTimeout = timeout; });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(30000);
    assert.equal(car.level(0x6E), 3);
    assert.equal(app.events('SMBF BLOCKED').length, 0);
});

test('an unanswered renewal is repeated; the seat keeps its duration and the timer', async t => {
    let failed = 0;
    const car = g30((r, c) => r.addr === 0x6D && r.did === 0xD714 && r.sid === 0x22 && c.on &&
        Date.now() - c.on >= 60000 && failed < 2 ? (failed++, null) : undefined);
    const app = boot(t, car, { seatPassenger: false });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(25000);
    car.on = app.writes(0x6D)[0].at;
    await app.tick(65000);
    assert(failed >= 1);
    assert.match(app.screen(), /AUTOMATIC CYCLE SCHEDULED/);
    await app.tick(60000);
    const writes = app.writes(0x6D);
    assert.deepEqual(levels(writes), [3, 3, 0]);
    assert(Math.abs(writes[2].at - writes[0].at - 120000) <= 3000, 'OFF after the configured 2 min');
});

test('OFF is repeated while the transport is busy and the screen says so', async t => {
    const car = g30((r, c) => c.busyFrom && Date.now() >= c.busyFrom && Date.now() < c.busyFrom + 40000 ? refuse() : undefined);
    const app = boot(t, car, { seatPassenger: false });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(90000);
    const [on] = app.writes(0x6D);
    car.busyFrom = on.at + 118000;
    await app.tick(on.at + 130000 - Date.now());
    assert.match(app.screen(), /SWITCHING OFF, WAITING FOR ECU/);
    await app.tick(40000);
    assert.equal(levels(app.writes(0x6D)).pop(), 0);
    assert.equal(car.level(0x6D), 0);
    assert.equal(app.events('STOP UNCONFIRMED').length, 0);
    assert.match(app.screen(), /CYCLE FINISHED FOR THIS DRIVE/);
});

test('windows: a busy IHKA at the end of the timer no longer leaves them ON', async t => {
    const car = g30(r => r.addr === 0x78 && elapsed() > 100000 && elapsed() < 220000 ? refuse() : undefined);
    const app = boot(t, car, { seatDriver: false, seatPassenger: false,
        rearWindowAuto: true, rearWindowMins: 2, frontWindowAuto: true, frontWindowMins: 2 });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(60000);
    assert.deepEqual([car.heat[2], car.heat[3]], [1, 1]);
    await app.tick(200000);
    assert.deepEqual([car.heat[2], car.heat[3]], [0, 0]);
    assert.equal(app.events('WINDOW STOP UNCONFIRMED').length, 0);
});

test('windows: a press the transport refused is neither released nor counted as sent', async t => {
    let presses = 0;
    const seen = [];
    const car = g30(r => {
        if (r.sid !== 0x31) return undefined;
        seen.push(r.data.slice(3));
        return r.data[4] === 1 && ++presses <= 4 ? refuse() : undefined;
    });
    const app = boot(t, car, { seatDriver: false, seatPassenger: false, rearWindowAuto: true, rearWindowMins: 2 });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(50000);
    assert.deepEqual(seen, [[2, 1], [2, 1], [2, 1], [2, 1], [2, 1], [2, 0]]);
    assert.equal(car.heat[2], 1);
});

test('Test next ignition ON stays switched on until it is used, and can be switched off again', async t => {
    const car = g30();
    const app = boot(t, car, { testNextStartup: false, minVehicleOffMins: 30, seatPassenger: false });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(5000);
    app.settings.set('testNextStartup', true);
    assert.equal(app.values.testNextStartup, true, 'the switch must not jump back');
    app.vehicle(5);
    await app.tick(5000);
    app.settings.set('testNextStartup', false);
    app.vehicle(10);
    await app.tick(30000);
    assert.equal(app.writes(0x6D).length, 0, 'switched off again: parking time applies');
    app.settings.set('testNextStartup', true);
    app.vehicle(5);
    await app.tick(5000);
    app.vehicle(10);
    assert.equal(app.values.testNextStartup, false, 'reset when used');
    await app.tick(30000);
    assert.deepEqual(levels(app.writes(0x6D)), [3]);
    app.vehicle(5);
    await app.tick(5000);
    app.vehicle(10);
    await app.tick(30000);
    assert.equal(app.writes(0x6D).filter(w => w.data[2] === 3).length, 1, 'one ignition only');
});

// --- "manual control" although nobody touched anything ------------------------
const wheelOnly = { wheelAuto: true, seatDriver: false, seatPassenger: false, testNextStartup: false };
async function ignition(app, onFor) {
    app.vehicle(5);
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(onFor);
}
const manual = app => app.events().filter(e => /^MANUAL (ON|OVERRIDE)/.test(e.kind)).map(e => e.message);
const line = (app, name) => app.screen().split('\n').find(l => l.startsWith(name + ': '));

test('wheel still ON from our own command after a short stop is taken over, with countdown and OFF', async t => {
    const app = boot(t, g30(), wheelOnly);
    await app.tick(1000);
    await ignition(app, 30000);
    app.vehicle(5);
    await app.tick(20000);
    app.vehicle(10);
    await app.tick(40000);
    assert.deepEqual(manual(app), []);
    assert(app.events('OWN HEATING').length >= 1);
    assert.match(line(app, 'Steering wheel'), /BDC ON/);
    assert.match(app.screen(), /Wheel [1-9]\d*s/);
    await app.tick(110000);
    assert.equal(levels(app.writes(0x40)).pop(), 0, 'OFF at the end of the new cycle');
});

test('an ON the BDC executed although it answered NRC 25 is our own', async t => {
    let n = 0;
    const car = g30(), physical = car.physical;
    car.physical = async (a, s, d) => {
        const r = await physical(a, s, d);
        return s === 0x2E && a === 0x40 && ++n === 1 ? [0x7F, 0x2E, 0x25] : r;
    };
    const app = boot(t, car, wheelOnly);
    await app.tick(1000);
    await ignition(app, 45000);
    assert.deepEqual(manual(app), []);
    assert.match(line(app, 'Steering wheel'), /BDC ON/);
});

test('a BDC timer that ran out because the renewal was refused is not a manual change', async t => {
    const car = g30((r, c) => c.from && Date.now() > c.from + 175000 && Date.now() < c.from + 246000 ? refuse() : undefined);
    const app = boot(t, car, Object.assign({}, wheelOnly, { wheelMins: 6 }));
    await app.tick(1000);
    await ignition(app, 30000);
    car.from = app.writes(0x40)[0].at;
    await app.tick(260000);
    assert.deepEqual(manual(app), []);
    assert.equal(app.events('HEATER TIMER ENDED').length, 1);
    assert.doesNotMatch(line(app, 'Steering wheel'), /manual/);
});

test('seat still ON from our own command after a short stop is taken over', async t => {
    const app = boot(t, g30(), { testNextStartup: false, seatPassenger: false });
    await app.tick(1000);
    await ignition(app, 30000);
    app.vehicle(5);
    await app.tick(15000);
    app.vehicle(10);
    await app.tick(40000);
    assert.match(line(app, 'Driver seat'), /SMFA ACK/);
    await app.tick(120000);
    assert.equal(app.car.level(0x6D), 0);
    assert.equal(levels(app.writes(0x6D)).pop(), 0);
});

test('real manual control is still respected: wheel or seat ON before any command of ours', async t => {
    const car = g30(r => r.sid === 0x22 && r.did === 0xD074 ? pos(0xD074, 1, 1, 0x44, 2, 1) : undefined);
    car.seats[0x6D] = { level: 3, until: Infinity };
    const app = boot(t, car, { wheelAuto: true, seatPassenger: false, testNextStartup: false });
    await app.tick(1000);
    await ignition(app, 60000);
    assert.equal(car.sent.filter(r => r.sid === 0x2E).length, 0, 'nothing written');
    assert.match(line(app, 'Steering wheel'), /manual control/);
    assert.match(line(app, 'Driver seat'), /manual control/);
});

test('real manual control is still respected: a different seat level after a short stop', async t => {
    const app = boot(t, g30(), { testNextStartup: false, seatPassenger: false });
    await app.tick(1000);
    await ignition(app, 30000);
    app.vehicle(5);
    app.car.seats[0x6D] = { level: 1, until: Infinity };
    await app.tick(10000);
    app.vehicle(10);
    await app.tick(150000);
    assert.deepEqual(levels(app.writes(0x6D)), [3], 'only the ON of the first ignition');
    assert.match(line(app, 'Driver seat'), /manual control/);
});

test('an own command older than its timer no longer counts as ours', async t => {
    const car = g30();
    const app = boot(t, car, wheelOnly);
    await app.tick(1000);
    await ignition(app, 30000);
    app.vehicle(5);
    await app.tick(130000);
    car.hook = r => r.sid === 0x22 && r.did === 0xD074 ? pos(0xD074, 1, 1, 0x44, 2, 1) : undefined;
    app.vehicle(10);
    await app.tick(60000);
    assert.equal(app.writes(0x40).length, 1);
    assert.match(line(app, 'Steering wheel'), /manual control/);
});

for (const minOff of [0, 30]) test('windows switched ON by the app are switched OFF after a short stop (min OFF ' + minOff + ')', async t => {
    const car = g30();
    const app = boot(t, car, { seatDriver: false, seatPassenger: false, testNextStartup: minOff > 0, minVehicleOffMins: minOff,
        rearWindowAuto: true, rearWindowMins: 2, frontWindowAuto: true, frontWindowMins: 2 });
    await app.tick(1000);
    if (minOff) { app.vehicle(10); await app.tick(40000); } else await ignition(app, 40000);
    assert.deepEqual([car.heat[2], car.heat[3]], [1, 1]);
    app.vehicle(5);
    await app.tick(10000);
    app.vehicle(10);
    await app.tick(200000);
    assert.deepEqual([car.heat[2], car.heat[3]], [0, 0]);
    assert.equal(app.events('WINDOW RESUMED').length, 2);
});

test('a wheel reading 30-60 s old is read again and does not cost start attempts', async t => {
    const car = g30();
    const app = boot(t, car, wheelOnly);
    await app.tick(1000);
    await ignition(app, 30000);
    app.vehicle(5);
    await app.tick(20000);
    app.vehicle(10);
    await app.tick(18000);
    assert.equal(app.events('START RETRY').length, 0);
    assert.equal(app.writes(0x40).length, 2, 'first attempt of the second ignition succeeds');
});

test('one refused BDC identity read keeps the stored profile and does not cost 20 s', async t => {
    const first = boot(t, g30(), wheelOnly);
    await first.tick(30000);
    const profile = first.values._ecuProfile;
    t.mock.timers.reset();
    const car = g30(() => elapsed() < 5500 ? refuse() : undefined);
    const app = boot(t, car, { _ecuProfile: profile, testNextStartup: false });
    await app.tick(1000);
    await ignition(app, 24000);
    assert.deepEqual([car.level(0x6D), car.level(0x6E)], [3, 3]);
    assert.equal(app.values._ecuProfile, profile);
});

test('a clock set back after a write does not stall the app', async t => {
    const car = g30();
    const app = boot(t, car, Object.assign({}, wheelOnly, { seatDriver: true, seatMins: 4 }));
    await app.tick(1000);
    await ignition(app, 19000);
    const requests = car.sent.length;
    t.mock.timers.setTime(Date.now()); // same time: harness sanity
    const now = Date.now;
    Date.now = () => now() - 3600000;
    t.after(() => { Date.now = now; });
    await app.tick(120000);
    app.settings.set('seatDriver', false);
    await app.tick(20000);
    assert(car.sent.length > requests, 'the control loop keeps running');
});

// --- 0.6.9: heaters driven by the BDC (G21) are switched OFF with their setting ---
function g21() {
    const car = g30(), physical = car.physical, hook = r => car.bdcHook && car.bdcHook(r);
    const seat = { 0xE432: 0, 0xE430: 0 };
    car.seat = seat;
    car.physical = async (addr, sid, data) => {
        const did = (data[0] << 8) | data[1];
        if (addr === 0x6D || addr === 0x6E) return null;
        const early = hook({ addr, sid, did, data });
        if (early !== undefined) return early;
        if (addr === 0x40 && did === 0xF150) return pos(did, 0x0F, 0x26, 0x80);
        if (addr !== 0x40 || !(did in seat)) return physical(addr, sid, data);
        if (sid === 0x22) return pos(did, seat[did] ? 1 : 0, seat[did], 20, 20, 0, 0, 0, 0, 0);
        car.sent.push({ addr, sid, did, data: Array.from(data), at: Date.now() });
        seat[did] = data[2];
        return [0x6E, data[0], data[1]];
    };
    return car;
}
async function g21Heating(t) {
    const app = boot(t, g21(), { wheelAuto: true, wheelMins: 10, seatMins: 10, testNextStartup: false });
    await app.tick(1000);
    await ignition(app, 85000);
    const of = did => app.writes(0x40).filter(w => w.did === did).map(w => w.data[2]);
    app.log = () => ({ wheel: of(0xD074), driver: of(0xE432), passenger: of(0xE430) });
    assert.deepEqual(app.log(), { wheel: [240], driver: [3], passenger: [3] }, 'all three heat');
    return app;
}

for (const [key, name] of [['wheelAuto', 'wheel'], ['seatDriver', 'driver'], ['seatPassenger', 'passenger']])
    test('G21: turning off ' + key + ' while heating switches OFF only that heater', async t => {
        const app = await g21Heating(t);
        app.settings.set(key, false);
        await app.tick(15000);
        const expected = { wheel: [240], driver: [3], passenger: [3] };
        expected[name].push(0);
        assert.deepEqual(app.log(), expected);
        assert.equal(app.events('HEATER DISABLED').length, 1);
        app.settings.set(key, true);
        await app.tick(300000);
        assert.deepEqual(app.log()[name], expected[name], 'no renewal and no second start this ignition');
        const others = Object.assign({}, app.log());
        delete others[name];
        assert(Object.values(others).every(w => w.length >= 2 && !w.includes(0)), 'the others are renewed');
    });

test('G21: turning off Automatic heating sends OFF for all, also when the transport is busy at first', async t => {
    const app = await g21Heating(t);
    const until = Date.now() + 20000;
    app.car.bdcHook = r => r.addr === 0x40 && Date.now() < until ? refuse() : undefined;
    app.settings.set('autoEnabled', false);
    await app.tick(15000);
    assert.deepEqual(app.log(), { wheel: [240], driver: [3], passenger: [3] });
    await app.tick(30000);
    assert.deepEqual(app.log(), { wheel: [240, 0], driver: [3, 0], passenger: [3, 0] });
    await app.tick(300000);
    assert.deepEqual(app.log(), { wheel: [240, 0], driver: [3, 0], passenger: [3, 0] }, 'nothing after that');
    assert.equal(app.events('STOP UNCONFIRMED').length, 0);
});

test('G21: a seat level changed by hand is left alone when Automatic heating is turned off', async t => {
    const app = await g21Heating(t);
    app.car.seat[0xE432] = 1;
    app.settings.set('autoEnabled', false);
    await app.tick(30000);
    assert.deepEqual(app.log(), { wheel: [240, 0], driver: [3], passenger: [3, 0] });
    assert.equal(app.car.seat[0xE432], 1);
});

test('G21: Automatic heating off before the start: nothing is ever written', async t => {
    const app = boot(t, g21(), { autoEnabled: false, wheelAuto: true, testNextStartup: false });
    await app.tick(1000);
    await ignition(app, 150000);
    assert.equal(app.writes(0x40).length, 0);
});

// --- 0.6.10: 26/27 December logs (#30). Requests get no reply, then the transport is busy ---
const seat = (r, addr) => r.addr === addr && r.sid === 0x22;
const both = { testNextStartup: false };

test('lost replies of one seat module no longer use up its start attempts', async t => {
    const car = g30(r => seat(r, 0x6D) && elapsed() > 15000 && elapsed() < 105000 ? null : undefined);
    const app = boot(t, car, both);
    await app.tick(1000);
    await ignition(app, 125000);
    assert.deepEqual([car.level(0x6D), car.level(0x6E)], [3, 3]);
    assert.equal(app.events('START FAILED').length, 0);
    assert.deepEqual(levels(app.writes(0x6D)), [3], 'one ON');
});

test('a planned heater keeps trying up to 4 minutes after ignition ON, not longer', async t => {
    for (const [end, level] of [[170000, 3], [260000, 0]]) {
        const car = g30(r => seat(r, 0x6E) && elapsed() > 15000 && elapsed() < end ? null : undefined);
        const app = boot(t, car, both);
        await app.tick(1000);
        await ignition(app, 200000);
        assert.equal(car.level(0x6E), level);
        await app.tick(150000);
        assert.equal(app.writes(0x6E).some(w => w.data[2] === 3), level === 3);
        t.mock.timers.reset();
    }
});

test('seat module identity and coding are confirmed once per ignition, the level before every write', async t => {
    const car = g30();
    const app = boot(t, car, Object.assign({}, both, { seatPassenger: false, seatMins: 4 }));
    await app.tick(14000);
    const from = car.sent.length;
    await ignition(app, 270000);
    const mine = car.sent.slice(from).filter(r => r.addr === 0x6D);
    const count = did => mine.filter(r => r.did === did && r.sid === 0x22).length;
    assert.deepEqual([count(0xF150), count(0xD701)], [1, 1]);
    const writes = mine.filter(r => r.sid === 0x2E);
    assert.deepEqual(levels(writes), [3, 3, 3, 3, 0]);
    for (const w of writes) assert.deepEqual([mine[mine.indexOf(w) - 1].sid, mine[mine.indexOf(w) - 1].did], [0x22, 0xD714]);
    const second = car.sent.length;
    app.vehicle(5);
    await app.tick(130000);
    app.vehicle(10);
    await app.tick(25000);
    assert(car.sent.slice(second).some(r => r.addr === 0x6D && r.did === 0xF150), 'checked again after ignition OFF');
});

test('a module that turns out to be another variant is still never written', async t => {
    const car = g30(r => seat(r, 0x6D) && r.did === 0xF150 && elapsed() > 14000 ? pos(0xF150, 0x0F, 0x2C, 0xB0) : undefined);
    const app = boot(t, car, Object.assign({}, both, { seatPassenger: false }));
    await app.tick(13000);
    await ignition(app, 200000);
    assert.equal(app.writes(0x6D).length, 0);
});

test('the wheel renewal starts a minute early, so a minute without replies does not end the heating', async t => {
    const car = g30((r, c) => c.from && r.addr === 0x40 && Date.now() > c.from + 190000 && Date.now() < c.from + 250000 ? null : undefined);
    const app = boot(t, car, Object.assign({}, wheelOnly, { wheelMins: 10 }));
    await app.tick(1000);
    await ignition(app, 30000);
    car.from = app.writes(0x40)[0].at;
    await app.tick(300000);
    assert.equal(app.events('HEATER TIMER ENDED').length, 0);
    assert.match(line(app, 'Steering wheel'), /BDC ON/);
    await app.tick(320000);
    assert.equal(levels(app.writes(0x40)).pop(), 0);
    assert.equal(app.writes(0x40)[app.writes(0x40).length - 1].at - car.from < 606000, true);
});

test('a single OFF reading after the control unit timer does not end the wheel cycle', async t => {
    let off = 0;
    const car = g30((r, c) => {
        // No renewal gets through; the element pauses for 5 s right after the timer.
        if (!c.from || r.addr !== 0x40 || r.did !== 0xD074) return undefined;
        const since = Date.now() - c.from;
        if (since > 175000 && since < 241000) return null;
        if (since >= 241000 && r.sid === 0x22) return since < 246000 && ++off ? pos(0xD074, 0, 0, 0, 1, 1) : pos(0xD074, 1, 0, 0x42, 2, 1);
        return undefined;
    });
    const app = boot(t, car, Object.assign({}, wheelOnly, { wheelMins: 10 }));
    await app.tick(1000);
    await ignition(app, 30000);
    car.from = app.writes(0x40)[0].at;
    await app.tick(300000);
    assert(off >= 1);
    assert.equal(app.events('HEATER TIMER ENDED').length, 0);
    assert.deepEqual(manual(app), []);
});

for (const [end, kind, re] of [[126000, 'SEAT OFF', /OFF \(SMFA D714\)/], [Infinity, 'STOP UNCONFIRMED', /unreadable; use the button/]])
    test('an OFF that could not be sent is followed up by reading: ' + kind, async t => {
        const car = g30((r, c) => c.from && r.addr === 0x6D && Date.now() > c.from + 118000 && Date.now() < c.from + 60000 + end ? null : undefined);
        const app = boot(t, car, Object.assign({}, both, { seatPassenger: false }));
        await app.tick(1000);
        await ignition(app, 30000);
        car.from = app.writes(0x6D)[0].at;
        await app.tick(145000);
        assert.match(app.screen(), /SWITCHING OFF, WAITING FOR ECU/);
        await app.tick(120000);
        assert.equal(app.events('OFF NOT SENT').length, 1);
        assert.match(app.events(kind)[0].message, re);
        assert.match(app.screen(), /CYCLE FINISHED FOR THIS DRIVE/);
    });

test('windows: unanswered IHKA reads are repeated until the start window ends', async t => {
    const car = g30(r => r.addr === 0x78 && r.sid === 0x22 && elapsed() > 12000 && elapsed() < 90000 ? null : undefined);
    const app = boot(t, car, { seatDriver: false, seatPassenger: false, rearWindowAuto: true, rearWindowMins: 5 });
    await app.tick(1000);
    app.vehicle(10);
    await app.tick(110000);
    assert.equal(car.heat[2], 1);
});

test('the log names late replies and other diagnostic apps, without any reply data', () => {
    const { SafeDiag } = (() => {
        for (const k of Object.keys(require.cache)) if (k.startsWith(APP)) delete require.cache[k];
        const original = Module._load;
        Module._load = function (request, parent, ...rest) { return request === './kit/diag' ? realDiag : original.call(this, request, parent, ...rest); };
        try { return require(path.join(APP, 'safe_diag.js')); } finally { Module._load = original; }
    })();
    const ctl = new SafeDiag({ settings: { get: () => true }, log: { info() {}, warn() {} } }, 0x40, 0xD074);
    assert.equal(ctl.trafficLine(), '');
    const now = Date.now();
    ctl.current = { target: 0x40, sid: 0x22, data: [0xD0, 0x74], at: now };
    ctl.lost.push({ target: 0x6D, sid: 0x22, data: [0xF1, 0x50], at: now - 4000 });
    ctl.diag.emit('frame', { ecu: 0x40, uds: [0x62, 0xD0, 0x74, 1] });          // ours
    ctl.diag.emit('frame', { ecu: 0x6D, uds: [0x62, 0xF1, 0x50, 0x0F] });       // ours, 4 s late
    ctl.diag.emit('frame', { ecu: 0x12, uds: [0x7F, 0x22, 0x78] });             // "pending" is no reply
    for (let i = 0; i < 3; i++) ctl.diag.emit('frame', { ecu: 0x12, uds: [0x62, 0xF1, 0x90, 0x57, 0x42, 0x41] });
    const text = ctl.trafficLine();
    assert.match(text, /late 1, up to (39|40)\d\d ms/);
    assert.match(text, /replies to other apps 3: 0x12 62 F1 90 x3/);
    assert.doesNotMatch(text, /57|42 41/, 'never the data (e.g. a VIN)');
    assert.equal(ctl.trafficLine(), '', 'counters start again');
});
