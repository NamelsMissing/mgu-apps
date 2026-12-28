'use strict';
// Diag Link: app page, service history for MotorScope, manifests and service unit.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const json = p => JSON.parse(read(p));
const manifest = json('apps/diag_link/app.json');
const component = json('native/diag-link/prebuilt/component.json');
const unit = read('native/diag-link/prebuilt/units/mgu-diag-link.service');
const history = require('../apps/diag_link/service-history');
const { pack, matches } = require('../native/diag-link/tasu-worker');

async function page(state, historyState) {
    let app, draw;
    const text = [], handlers = new Map(), calls = [];
    vm.runInNewContext(read('apps/diag_link/main.js'), { require(name) {
        if (name === './kit/mgu') return { run(value) { app = value; } };
        if (name === './tasu-relay') return { start(o) { calls.push(['relay', Object.keys(o).sort().join()]); return { stop() {}, send() {} }; } };
        if (name === './service-history') return { start() { return { state: () => historyState, read() { calls.push(['history']); }, connected() {}, disconnected() {}, stop() {} }; } };
        if (name === './client') return { request: async (method, p) => { calls.push([method, p]); return state; } };
        return require(name);
    }, setTimeout() { return 1; }, clearTimeout() {} });
    await app.start({ ui: { onClick(id, fn) { handlers.set(id, fn); }, async text(id, value) { assert.equal(id, 'STATUS_TEXT'); text.push(...value.split('\n')); } },
        app: { on() {} }, loop(name, fps, fn) { draw = fn; }, spec: { version: manifest.version } });
    await draw();
    return { text, handlers, calls };
}
const status = { state: 'listening_unverified', address: '172.16.222.97:6801', backend: 'unverified', firewall: 'scoped', tasu: 'ready', version: component.version,
    requests: 0, responses: 0, discoveryRequests: 4, discoveryReplies: 0, tasuVinError: 'ecu_timeout', tasuVinTarget: '0x10',
    tasuTrace: { requests: 2, target: '0x10', service: '0x22', verdict: 'NO_ERROR', events: 1, matched: 0, ignored: 1, lastEvent: 'ECU 0x40 / SID 0x62 / 29 bytes / DID 0xF190', lastIgnore: 'other_ecu' } };

test('all diagnostic functions are on the page', async () => {
    const items = manifest.screens[0].items;
    assert.equal(manifest.screens[0].kind, 'menu');
    for (const id of ['BTN_ENABLED', 'BTN_PROBE', 'BTN_EXPORT', 'BTN_LOG', 'BTN_OLDER', 'BTN_NEWER', 'BTN_CLEAR'])
        assert(items.some(([type, name]) => type === 'button' && name === id), id);
    assert(items.some(([type, id]) => type === 'scroll' && id === 'STATUS_TEXT'));
    const { text, handlers, calls } = await page(status, { state: 'none', count: 0, readAt: null });
    for (const [, id] of items.filter(([type]) => type === 'button')) assert(handlers.has(id), id + ' does something');
    assert.equal(text.length, 10);
    await handlers.get('BTN_PROBE')();
    assert(calls.some(([method, p]) => method === 'POST' && p === '/probe'));
    assert(text.some(row => row.includes('Verdict: NO_ERROR') && row.includes('Events: 1')));
    assert(text.some(row => row.includes('ECU 0x40') && row.includes('other ecu')));
    assert(text.some(row => row.includes('ECU reply timed out')));
});

test('the page shows the MotorScope interface and the last service history', async () => {
    const at = new Date(2026, 0, 2, 14, 5).getTime();
    const { text, handlers, calls } = await page(Object.assign({ motorscope: { address: '172.16.222.97:18780', lastSync: new Date(2026, 0, 2, 14, 7).toISOString() } }, status),
        { state: 'ok', count: 12, readAt: at });
    assert(text.includes('MotorScope: 172.16.222.97:18780    Service history: 12 entries, read 14:05    Sent: 14:07'), text.join('\n'));
    handlers.get('BTN_HISTORY')();
    assert(calls.some(c => c[0] === 'history'));
    const none = await page(status, { state: 'error', count: 0, readAt: null });
    assert(none.text.includes('MotorScope: not available    Service history: not readable    Sent: not yet'));
});

const answer = { statusOperation: 0, dataSets: [
    { dateOfService: { yearOfService: 2022, monthOfService: 3, dayOfService: 9 }, mileage: 21000, dealerInfo: { dealerNumber: ' 12345 ', whichDealer: 1 }, serviceStatus: 1, correctionNumber: 0,
        serviceEntries: [{ serviceText: 1, serviceStatusPos: 1, remainingDistance: 30000, remainingTime: 24 }, { serviceText: 'BREMSFLUESSIGKEIT', serviceStatusPos: 'SERVICE_CARRIED_OUT_LATE', remainingDistance: 0, remainingTime: 24 }] },
    { dateOfService: { yearOfService: 2024, monthOfService: 5, dayOfService: 2 }, mileage: 41200, dealerInfo: {}, serviceStatus: 'SERVICE_PERFORMED', entries: [{ serviceText: '17', serviceStatusPos: 1 }] },
] };

test('service history is decoded into the documented format, newest first', () => {
    const { status: s, sets } = history.decode(answer);
    assert.equal(s, 'E_OK');
    assert.deepEqual(sets.map(x => x.date), ['2024-05-02', '2022-03-09']);
    assert.deepEqual(sets[1], { date: '2022-03-09', km: 21000, dealer: '12345', dealerType: 1, status: 1, correction: 0, services: [
        { code: 1, name: 'OELSERVICE', status: 1, remainingKm: 30000, remainingTime: 24 },
        { code: 3, name: 'BREMSFLUESSIGKEIT', status: 2, remainingKm: 0, remainingTime: 24 }] });
    assert.deepEqual(sets[0].services[0], { code: 17, name: 'SICHTPRUEFUNGEN', status: 1, remainingKm: null, remainingTime: null });
    assert.deepEqual(history.decode({ statusOperation: 2 }), { status: 'E_FILE_IS_EMPTY', sets: [] });
    for (const bad of [null, {}, { statusOperation: 0 }, { statusOperation: 99, dataSets: [] }]) assert.throws(() => history.decode(bad), /unknown answer format/);
});

function fakeSignals(results) {
    const log = { proxies: 0, calls: 0, shutdown: 0, changed: null };
    return { log, proxy: async (iface, instance) => { log.proxies++; assert.equal(iface, history.IFACE); assert.equal(instance, history.INSTANCE); return { shutdown() { log.shutdown++; } }; },
        on: async (p, event, fn) => { assert.equal(event, 'serviceHistoryUpdated'); log.changed = fn; },
        call: async (p, method, params) => { assert.equal(method, 'readServiceHistory'); assert.deepEqual(params, {}); return results[Math.min(log.calls++, results.length - 1)](); } };
}
const until = async f => { for (let i = 0; i < 400; i++) { if (f()) return; await new Promise(r => setTimeout(r, 5)); } throw new Error('timeout'); };

test('a request during a reading is answered by a later reading only', async () => {
    let release;
    const io = fakeSignals([() => new Promise(r => { release = () => r({ statusOperation: 2 }); }), () => answer]);
    const sent = [], reader = history.start({ signals: io, send: m => sent.push(m), startDelayMs: 100000 });
    reader.request(1);
    await until(() => release);
    reader.request(2); reader.request(3);
    release();
    await until(() => sent.length === 2);
    assert.deepEqual(sent.map(m => [m.id, m.ok, m.sets.length]), [[1, true, 0], [3, true, 2]]);
    assert.equal(io.log.calls, 2);
    assert.equal(io.log.proxies, 1);
    assert.equal(reader.state().count, 2);
    io.log.changed();
    await until(() => sent.length === 3);
    assert.equal(sent[2].id, 3, 'a change in the head unit is reported by itself');
    reader.stop();
    await until(() => io.log.shutdown === 1);
});

test('a failed reading is reported and the next one starts fresh', async () => {
    const io = fakeSignals([() => { throw new Error('E_TIMEOUT'); }, () => answer]);
    const sent = [], reader = history.start({ signals: io, send: m => sent.push(m), startDelayMs: 1 });
    reader.connected();
    await until(() => sent.length === 1);
    assert.deepEqual(sent[0], { type: 'history', id: 0, ok: false, code: 'read_failed' });
    reader.request(1);
    await until(() => sent.length === 2);
    assert.equal(sent[1].ok, true);
    assert.equal(io.log.proxies, 2);
    reader.stop();
});

test('TASU reply matching separates pending errors, DIDs and services', () => {
    assert.equal(matches([0x62, 0xf1, 0x90, 1], [0x22, 0xf1, 0x90]), true);
    assert.equal(matches([0x62, 0xf1, 0x95, 1], [0x22, 0xf1, 0x90]), false);
    assert.equal(matches([0x7f, 0x22, 0x78], [0x22, 0xf1, 0x90]), true);
    assert.equal(matches([0x7f, 0x19, 0x78], [0x22, 0xf1, 0x90]), false);
    assert.equal(matches([0x59, 2, 0], [0x19, 2]), true);
    assert.equal(matches([0x59, 4, 0], [0x19, 2]), false);
    assert.equal(matches([0x41, 0x0c, 1, 2], [0x01, 0x0c]), true);
    assert.equal(matches([0x41, 0x0d, 1], [0x01, 0x0c]), false);
    assert.equal(pack(2, Buffer.from([0xf4, 0x12, 0x22])).toString('hex'), '000000030002f41222');
});

test('service unit follows the app platform and cleans up its firewall rules', () => {
    assert.equal(component.optional, true);
    assert.equal(component.uninstallable, true);
    for (const line of ['BindsTo=oapcontroller.service', 'PartOf=oapcontroller.service', 'WantedBy=oapcontroller.service', 'RuntimeDirectory=mgu-diag-link',
        'ExecStart=/var/opt/mgu-diag-link/current/diag-link --app-gid 12202', 'ExecStopPost=/var/opt/mgu-diag-link/current/diag-link --cleanup-firewall',
        'TimeoutStopSec=15s', 'TimeoutStartSec=15s', 'KillMode=control-group', 'SendSIGKILL=yes', 'NoNewPrivileges=yes'])
        assert(unit.split(/\r?\n/).includes(line), line);
});

test('catalogue, app, service and binary belong together', () => {
    const entries = json('mgu-repo.json').components;
    const app = entries.find(e => e.id === 'diag_link'), tool = entries.find(e => e.id === 'mgu-diag-link');
    assert.equal(app.version, manifest.version);
    assert.equal(tool.version, component.version);
    assert.equal(tool.path, 'native/diag-link/prebuilt');
    assert.deepEqual(app.requires, manifest.requires);
    assert.equal(manifest.requires[component.id], component.version);
    assert.equal(read('apps/diag_link/main.js').match(/const SERVICE_VERSION = '([^']+)'/)[1], component.version);
    assert.equal(read('native/diag-link/main.go').match(/const version = "([^"]+)"/)[1], component.version);
    assert.equal(manifest.mguAppStartType, 'autostart');
    assert.match(read('tools/build_wheelheat_autostart.py'), /AUTOSTART_APPS = \([^)]*"diag_link"/);
    assert.deepEqual(require('../tools/build_diag_link').problems(), []);
    const binary = fs.readFileSync(path.join(root, 'native/diag-link/prebuilt/diag-link'));
    assert.equal(binary.toString('latin1', 1, 4), 'ELF');
    assert.equal(binary.readUInt16LE(18), 62, 'x86-64');
});

test('only the new names are in use', () => {
    for (const dir of ['apps/diag_link', 'native/diag-link']) for (const name of fs.readdirSync(path.join(root, dir)).filter(n => /\.(js|go|json)$/.test(n)))
        assert.doesNotMatch(read(dir + '/' + name), /mgu-obd-adapter|noahg_obdbridge|HUOBD/, name);
});
