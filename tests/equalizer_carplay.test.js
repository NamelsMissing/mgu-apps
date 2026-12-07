'use strict';
// CarPlay live EQ switch of the DSP service against a simulated systemd/CarPlay:
// enable, preflight refusal, rollback when the library does not load, disable,
// boot step before CarPlay (no restart) with guard, crash detection and Waze env following.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CarPlay, unitEnvValue, envValue, parseStatus } = require('../native/equalizer-dsp/carplay');
const { Service } = require('../native/equalizer-dsp/server');
const Core = require('../native/equalizer-dsp/core');
let tests = 0;
async function test(name, fn) { await fn(); console.log('PASS ' + name); tests++; }

const BASE = '/usr/lib/libschedconfig.so.1';
const WAZE = BASE + ' /var/opt/waze-on-cluster/versions/0.14.29/libwocpatch.so';

function world(opts) {
    opts = opts || {};
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-carplay-'));
    const dirs = { root, data: path.join(root, 'data'), run: path.join(root, 'run'), dropin: path.join(root, 'carplay.service.d'),
        proc: path.join(root, 'proc'), waze: path.join(root, 'woc', 'carplay.env'), lib: path.join(root, 'current', 'libmgu_cp_live.so') };
    for (const d of [dirs.data, dirs.proc, path.dirname(dirs.lib), path.dirname(dirs.waze)]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(dirs.lib, 'ELF');
    if (opts.waze !== false) fs.writeFileSync(dirs.waze, 'LD_PRELOAD=' + WAZE + '\n');
    const sys = { pid: 0, active: 'inactive', result: 'success', loaded: [], calls: [], nextPid: 1000,
        mapOk: opts.mapOk !== false, preflight: opts.preflight || '' };
    const spawn = () => {
        const pid = sys.nextPid++, dir = path.join(dirs.proc, String(pid));
        fs.mkdirSync(path.join(dir, 'root', 'tmp'), { recursive: true });
        // systemd reads every EnvironmentFile of the loaded drop-ins, ours last.
        let preload = BASE;
        if (sys.loaded.some((f) => f.indexOf('waze') >= 0) && fs.existsSync(dirs.waze)) preload = envValue(fs.readFileSync(dirs.waze, 'utf8'), 'LD_PRELOAD');
        const ours = path.join(dirs.run, 'carplay.env');
        if (sys.loaded.some((f) => f.indexOf('60-mgu-equalizer') >= 0) && fs.existsSync(ours)) preload = envValue(fs.readFileSync(ours, 'utf8'), 'LD_PRELOAD');
        const maps = '7f00 r-xp /usr/bin/carplay\n' + preload.split(' ').filter((l) => sys.mapOk || l.indexOf('libmgu_cp_live') < 0).map((l) => '7f01 r-xp ' + l).join('\n') + '\n';
        fs.writeFileSync(path.join(dir, 'maps'), maps);
        fs.writeFileSync(path.join(dir, 'environ'), 'HOME=/\0LD_PRELOAD=' + preload + '\0');
        sys.pid = pid; sys.active = 'active'; sys.result = 'success';
    };
    const exec = async (cmd, args) => {
        sys.calls.push(cmd + ' ' + args.join(' '));
        if (cmd === 'systemctl' && args[0] === 'show') {
            return { code: 0, stderr: '', stdout: 'MainPID=' + sys.pid + '\nActiveState=' + sys.active + '\nResult=' + sys.result
                + '\nEnvironment="LD_PRELOAD=' + BASE + '" LANG=C\nUser=cia_13002\nDropInPaths=' + sys.loaded.join(' ') + '\n' };
        }
        if (cmd === 'systemctl' && args[0] === 'daemon-reload') {
            sys.loaded = (opts.waze !== false ? ['/etc/systemd/system/carplay.service.d/50-waze-on-cluster.conf'] : [])
                .concat(fs.existsSync(dirs.dropin) ? fs.readdirSync(dirs.dropin).map((n) => path.join(dirs.dropin, n)) : []);
            return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'systemctl' && args[0] === 'start') { if (!sys.pid) spawn(); return { code: 0, stdout: '', stderr: '' }; }
        if (cmd === 'kill') {
            const pid = Number(args[0]);
            fs.rmSync(path.join(dirs.proc, String(pid)), { recursive: true, force: true });
            const allowed = sys.loaded.length > 0;
            sys.pid = 0; sys.active = allowed ? 'inactive' : 'failed'; sys.result = allowed ? 'success' : 'signal';
            return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'su') return { code: 0, stdout: '', stderr: sys.preflight };
        throw new Error('unexpected command ' + cmd);
    };
    // The MGU Store installed our drop-in with the component (unless a test says otherwise).
    if (opts.dropin !== false) { fs.mkdirSync(dirs.dropin, { recursive: true }); fs.writeFileSync(path.join(dirs.dropin, '60-mgu-equalizer.conf'), '[Service]\n'); }
    sys.loaded = (opts.waze !== false ? ['/etc/systemd/system/carplay.service.d/50-waze-on-cluster.conf'] : [])
        .concat(opts.dropin !== false ? [path.join(dirs.dropin, '60-mgu-equalizer.conf')] : []);
    spawn();   // stock CarPlay is running
    let up = opts.uptime === undefined ? 30 : opts.uptime;
    const make = (extra) => new CarPlay(Object.assign({ dataDir: dirs.data, libPath: dirs.lib, runtimeDir: dirs.run, dropinDir: dirs.dropin,
        wazeEnv: dirs.waze, procRoot: dirs.proc, exec, kill: (pid) => exec('kill', [String(pid)]), uptime: () => up, settleMs: 0, pollMs: 60000,
        confirmMs: 0, watch: false, snapshot: '/run/mgu-equalizer-pub/carplay.snapshot' }, extra));
    return { dirs, sys, make, setUptime: (s) => { up = s; }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const envOf = (w) => { try { return fs.readFileSync(path.join(w.dirs.run, 'carplay.env'), 'utf8'); } catch (_) { return null; } };
const dropinOf = (w) => path.join(w.dirs.dropin, '60-mgu-equalizer.conf');

async function main() {
    await test('helpers parse systemd and env-file values', () => {
        assert.strictEqual(unitEnvValue('"LD_PRELOAD=/a /b" LANG=C', 'LD_PRELOAD'), '/a /b');
        assert.strictEqual(unitEnvValue('LD_PRELOAD=/a LANG=C', 'LANG'), 'C');
        assert.strictEqual(unitEnvValue('', 'LD_PRELOAD'), null);
        assert.strictEqual(envValue('# x\nLD_PRELOAD=/a /b\n', 'LD_PRELOAD'), '/a /b');
        assert.deepStrictEqual(parseStatus('armed=1 rate=48000\ndsp_avg_us=387.7 last_error=0\n'), { armed: 1, rate: 48000, dsp_avg_us: 387.7, last_error: 0 });
    });
    await test('switching on keeps Waze, loads the filter and restarts CarPlay only via SIGKILL + start', async () => {
        const w = world(), cp = w.make();
        try {
            const old = w.sys.pid, st = await cp.setEnabled(true);
            assert.strictEqual(st.phase, 'active'); assert.strictEqual(st.enabled, true); assert.notStrictEqual(st.pid, old);
            const env = envOf(w);
            assert(env.indexOf('LD_PRELOAD=' + WAZE + ' ' + w.dirs.lib + '\n') === 0, env);
            assert(env.indexOf('MGU_CP_LIVE_SNAPSHOT=/run/mgu-equalizer-pub/carplay.snapshot') > 0);
            assert(env.indexOf('MGU_CP_LIVE_STATUS=/tmp/mgu-cp-live.status') > 0);
            assert.strictEqual(fs.readFileSync(dropinOf(w), 'utf8'), '[Service]\n', 'the Store\'s drop-in is never rewritten');
            assert(w.sys.calls.some((c) => c === 'kill ' + old));
            assert(!w.sys.calls.some((c) => /systemctl (stop|restart)/.test(c)), 'never stop/restart');
            assert(!w.sys.calls.some((x) => x === 'systemctl daemon-reload'), 'drop-in already loaded: no reload needed');
            const preflight = w.sys.calls.find((c) => c.indexOf('su ') === 0);
            assert(preflight.indexOf("LD_BIND_NOW=1 LD_PRELOAD='" + WAZE + ' ' + w.dirs.lib + "'") > 0, preflight);
            assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.dirs.data, 'carplay.json'), 'utf8')).enabled, true);
            fs.writeFileSync(path.join(w.dirs.proc, String(st.pid), 'root', 'tmp', 'mgu-cp-live.status'), 'armed=1 dsp_avg_us=400.5\n');
            assert.deepStrictEqual(cp.status().filter, { armed: 1, dsp_avg_us: 400.5 });
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('without Waze the CarPlay unit LD_PRELOAD (libschedconfig) is kept', async () => {
        const w = world({ waze: false }), cp = w.make();
        try {
            await cp.setEnabled(true);
            assert(envOf(w).indexOf('LD_PRELOAD=' + BASE + ' ' + w.dirs.lib + '\n') === 0);
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('a failing ld.so preflight leaves CarPlay untouched and reports the reason', async () => {
        const w = world({ preflight: 'ERROR: ld.so: object cannot be preloaded' }), cp = w.make();
        try {
            const old = w.sys.pid;
            await assert.rejects(cp.setEnabled(true), /Ladetest/);
            assert.strictEqual(w.sys.pid, old); assert(!w.sys.calls.some((c) => c.indexOf('kill') === 0));
            assert.strictEqual(envOf(w), null); assert(fs.existsSync(dropinOf(w)));
            assert.strictEqual(cp.status().enabled, false); assert(/Ladetest/.test(cp.status().reason));
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('a filter that does not appear in the new process is rolled back to original CarPlay', async () => {
        const w = world({ mapOk: false }), cp = w.make();
        try {
            await assert.rejects(cp.setEnabled(true), /nicht geladen/);
            assert.strictEqual(envOf(w), null);
            assert.strictEqual(w.sys.active, 'active'); assert(w.sys.pid > 0);
            assert.strictEqual(cp.status().enabled, false);
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('switching off restarts CarPlay without the filter and removes every runtime file', async () => {
        const w = world(), cp = w.make();
        try {
            await cp.setEnabled(true);
            const st = await cp.setEnabled(false);
            assert.strictEqual(st.enabled, false); assert.strictEqual(st.phase, 'off');
            assert.strictEqual(envOf(w), null); assert(fs.existsSync(dropinOf(w)), 'the Store owns the drop-in');
            const maps = fs.readFileSync(path.join(w.dirs.proc, String(w.sys.pid), 'maps'), 'utf8');
            assert(maps.indexOf('libmgu_cp_live') < 0 && maps.indexOf('libwocpatch') > 0);
            assert.strictEqual(w.sys.result, 'success');
        } finally { cp.stop(); w.cleanup(); }
    });
    // Simulated head-unit start: /run is empty, the boot step runs, then systemd starts CarPlay.
    const reboot = async (w) => {
        fs.rmSync(w.dirs.run, { recursive: true, force: true });
        for (const pid of fs.readdirSync(w.dirs.proc)) fs.rmSync(path.join(w.dirs.proc, pid), { recursive: true, force: true });
        w.sys.pid = 0; w.sys.active = 'inactive'; w.sys.calls.length = 0;
        await w.make().prepare().then((r) => { w.prepared = r; });
        await w.make().run('systemctl', ['start', 'carplay']);
    };
    await test('after a reboot CarPlay starts with the filter, without any restart (Waze pattern)', async () => {
        const w = world(), first = w.make();
        try {
            await first.setEnabled(true); first.stop();
            assert(fs.existsSync(dropinOf(w)), 'permanent drop-in stays');
            await reboot(w);
            assert.strictEqual(w.prepared, 'armed');
            assert(envOf(w).indexOf('LD_PRELOAD=' + WAZE + ' ' + w.dirs.lib + '\n') === 0, 'Waze kept');
            assert(!w.sys.calls.some((c) => c.indexOf('kill') === 0), 'no restart at boot');
            const maps = fs.readFileSync(path.join(w.dirs.proc, String(w.sys.pid), 'maps'), 'utf8');
            assert(maps.indexOf('libmgu_cp_live') > 0 && maps.indexOf('libwocpatch') > 0);
            const cp = w.make();
            await cp.boot(); cp.stop();
            assert.strictEqual(cp.status().phase, 'active'); assert.strictEqual(cp.state.bootAttempts, 1);
            await cp.poll();
            assert.strictEqual(cp.state.bootAttempts, 0, 'confirmed after a stable run'); assert(cp.state.confirmedAt);
            assert(!w.sys.calls.some((c) => c.indexOf('kill') === 0));
        } finally { w.cleanup(); }
    });
    await test('switched off: the boot step removes a stale env and CarPlay starts as it ships', async () => {
        const w = world(), cp = w.make();
        try {
            await cp.setEnabled(true); await cp.setEnabled(false); cp.stop();
            fs.mkdirSync(w.dirs.run, { recursive: true }); fs.writeFileSync(path.join(w.dirs.run, 'carplay.env'), 'LD_PRELOAD=x\n');
            await reboot(w);
            assert.strictEqual(w.prepared, 'off'); assert.strictEqual(envOf(w), null);
            assert(fs.readFileSync(path.join(w.dirs.proc, String(w.sys.pid), 'maps'), 'utf8').indexOf('libmgu_cp_live') < 0);
        } finally { w.cleanup(); }
    });
    await test('boot guard switches off after two unconfirmed boots, before CarPlay starts', async () => {
        const w = world(), cp = w.make();
        try {
            await cp.setEnabled(true); cp.stop();
            await reboot(w); assert.strictEqual(w.prepared, 'armed');      // attempt 1, never confirmed
            await reboot(w); assert.strictEqual(w.prepared, 'armed');      // attempt 2, never confirmed
            await reboot(w); assert.strictEqual(w.prepared, 'guard');
            assert.strictEqual(envOf(w), null);
            const st = w.make().status();
            assert.strictEqual(st.enabled, false); assert(/zweimal/.test(st.reason));
            assert(fs.readFileSync(path.join(w.dirs.proc, String(w.sys.pid), 'maps'), 'utf8').indexOf('libmgu_cp_live') < 0);
        } finally { w.cleanup(); }
    });
    await test('a library that no longer loads at boot switches the feature off instead of arming', async () => {
        const w = world(), cp = w.make();
        try {
            await cp.setEnabled(true); cp.stop();
            w.sys.preflight = 'ERROR: ld.so: object cannot be preloaded';
            await reboot(w);
            assert.strictEqual(w.prepared, 'preflight'); assert.strictEqual(envOf(w), null);
            assert.strictEqual(w.make().status().enabled, false);
        } finally { w.cleanup(); }
    });
    await test('CarPlay running without the filter is reported, never restarted by the service', async () => {
        const w = world(), cp = w.make();
        try {
            cp.state.enabled = true; cp.save();
            const before = w.sys.pid;
            await cp.boot(); cp.stop();
            assert.strictEqual(cp.status().phase, 'pending'); assert.strictEqual(w.sys.pid, before);
            assert(!w.sys.calls.some((c) => c.indexOf('kill') === 0));
            const st = await cp.activateNow();
            assert.strictEqual(st.phase, 'active');
        } finally { w.cleanup(); }
    });
    await test('a CarPlay crash with the filter switches the feature off at once', async () => {
        const w = world(), cp = w.make();
        try {
            await cp.setEnabled(true);
            fs.rmSync(path.join(w.dirs.proc, String(w.sys.pid)), { recursive: true, force: true });
            w.sys.pid = 0; w.sys.active = 'failed'; w.sys.result = 'core-dump';
            await cp.poll(); cp.stop();
            assert.strictEqual(cp.status().enabled, false); assert(/core-dump/.test(cp.status().reason));
            assert.strictEqual(envOf(w), null);
            assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.dirs.data, 'carplay.json'), 'utf8')).enabled, false);
        } finally { w.cleanup(); }
    });
    await test('our env follows a new Waze LD_PRELOAD before Waze restarts CarPlay', async () => {
        const w = world(), cp = w.make();
        try {
            await cp.setEnabled(true);
            const next = BASE + ' /var/opt/waze-on-cluster/versions/0.15.0/libwocpatch.so';
            fs.writeFileSync(w.dirs.waze, 'LD_PRELOAD=' + next + '\n');
            cp.syncWaze(); await new Promise((r) => setTimeout(r, 20));
            assert(envOf(w).indexOf('LD_PRELOAD=' + next + ' ' + w.dirs.lib + '\n') === 0, envOf(w));
            // Waze's own restart (SIGKILL + start) now loads both.
            const old = w.sys.pid; await w.sys.calls;
            fs.rmSync(path.join(w.dirs.proc, String(old)), { recursive: true, force: true }); w.sys.pid = 0;
            w.sys.calls.length = 0;
            await cp.run('systemctl', ['start', 'carplay']);
            const maps = fs.readFileSync(path.join(w.dirs.proc, String(w.sys.pid), 'maps'), 'utf8');
            assert(maps.indexOf('0.15.0/libwocpatch.so') > 0 && maps.indexOf('libmgu_cp_live') > 0);
            await cp.poll(); assert.strictEqual(cp.status().phase, 'active');
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('without the Store\'s drop-in nothing is written and CarPlay is not touched (read-only /)', async () => {
        const w = world({ dropin: false }), cp = w.make();
        try {
            const old = w.sys.pid;
            await assert.rejects(cp.setEnabled(true), /neu installieren/);
            assert.strictEqual(w.sys.pid, old); assert.strictEqual(envOf(w), null); assert(!fs.existsSync(dropinOf(w)));
            assert(!w.sys.calls.some((x) => x.indexOf('kill') === 0 || x.indexOf('su ') === 0));
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('a drop-in installed but not yet loaded is picked up with one daemon-reload', async () => {
        const w = world(), cp = w.make();
        try {
            w.sys.loaded = w.sys.loaded.filter((x) => x.indexOf('60-mgu') < 0);
            await cp.setEnabled(true);
            assert(w.sys.calls.indexOf('systemctl daemon-reload') >= 0 && w.sys.calls.indexOf('systemctl daemon-reload') < w.sys.calls.findIndex((x) => x.indexOf('kill') === 0));
            assert.strictEqual(cp.status().phase, 'active');
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('restart is refused when no SIGKILL allowance is loaded', async () => {
        const w = world({ waze: false, dropin: false }), cp = w.make();
        try {
            w.sys.loaded = [];
            await assert.rejects(cp.restart(), /SIGKILL/);
            assert(!w.sys.calls.some((c) => c.indexOf('kill') === 0));
        } finally { cp.stop(); w.cleanup(); }
    });
    await test('service status reports the CarPlay state and migrates a stored 0.2.x configuration', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-svc-'));
        try {
            const old = { schema: 1, revision: 5, config: { enabled: true, preampDb: 0, autoHeadroom: true,
                bands: Core.LEGACY_FREQUENCIES.map((frequencyHz) => ({ frequencyHz, gainDb: frequencyHz === 100 ? 6.5 : 0, q: 1 })) } };
            fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(old));
            const s = new Service({ runtime: path.join(root, 'run'), stateFile: path.join(root, 'settings.json'),
                carplay: { libPath: path.join(root, 'none.so'), runtimeDir: path.join(root, 'cp'), dropinDir: path.join(root, 'd'), watch: false } });
            const st = s.status();
            assert.strictEqual(st.version, '0.4.2'); assert.strictEqual(st.revision, 5);
            assert.strictEqual(st.config.bands.length, 15); assert(st.config.bands.some((b) => b.frequencyHz === 100 && b.gainDb === 6.5));
            assert.strictEqual(st.maxBands, 16); assert.deepStrictEqual(st.bandTypes, ['peak', 'lowshelf', 'highshelf']);
            assert.strictEqual(st.carplay.enabled, false); assert.strictEqual(st.carplay.libraryPresent, false);
            assert.strictEqual(st.stockCarPlayRouted, false);
            s.carplay.stop();
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
    console.log(tests + ' CarPlay switch tests passed');
}
main().catch((e) => { console.error(e.stack); process.exitCode = 1; });
