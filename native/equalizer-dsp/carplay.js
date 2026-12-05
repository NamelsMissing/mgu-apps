'use strict';
// CarPlay live EQ switch, owned by the root DSP service. Same pattern as
// Waze on Cluster (checked on the car 05.12.2026):
//
// * A permanent drop-in /etc/systemd/system/carplay.service.d/60-mgu-equalizer.conf
//   (SuccessExitStatus=SIGKILL + EnvironmentFile=-/run/mgu-equalizer-carplay/carplay.env).
//   Without that env file it changes nothing ("-"): CarPlay starts as it ships.
// * The boot step mgu-equalizer-carplay-boot.service (Before=carplay.service,
//   after Waze's boot step) runs `carplay.js prepare` at every start. When the
//   CarPlay EQ is on and the boot guard allows it, it checks that the library
//   loads (ld.so preflight as the CarPlay user) and writes the env file:
//   LD_PRELOAD = the current CarPlay/Waze list + the filter. CarPlay then starts
//   with the filter: no restart at boot.
// * Switching on or off in the app needs one restart, done like Waze: SIGKILL the
//   main PID, wait, `systemctl start`. Never `systemctl restart/stop carplay`:
//   stock CarPlay can crash while stopping and OnFailure then reboots the head unit.
// * Guards: every armed boot counts; two boots in a row without 2 minutes of
//   stable CarPlay with the filter switch the feature off. A CarPlay crash with
//   the filter switches it off at once. Bypass in the app needs no restart.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const DEFAULTS = {
    unit: 'carplay',
    runtimeDir: '/run/mgu-equalizer-carplay',
    dropinDir: '/etc/systemd/system/carplay.service.d',
    dropinName: '60-mgu-equalizer.conf',
    wazeEnv: '/run/woc-preload/carplay.env',
    snapshot: '/run/mgu-equalizer-pub/carplay.snapshot',
    statusName: 'mgu-cp-live.status',
    pollMs: 2000,
    confirmMs: 120000,       // filter must run this long in one CarPlay process
    maxBootAttempts: 2,
    watch: true,
};
const LIB_NAME = 'libmgu_cp_live.so';
const FAIL_RESULTS = ['core-dump', 'signal', 'watchdog', 'timeout', 'exit-code', 'start-limit-hit'];

function sh(cmd, args, timeout) {
    return new Promise((resolve) => {
        childProcess.execFile(cmd, args, { timeout: timeout || 15000, maxBuffer: 1 << 20 }, (error, stdout, stderr) =>
            resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; } }
function envValue(text, key) {
    if (!text) return null;
    let found = null;
    text.split('\n').forEach((line) => {
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
        if (m && m[1] === key) found = m[2].trim().replace(/^"(.*)"$/, '$1');
    });
    return found;
}
// `systemctl show -p Environment` prints space separated assignments; values
// with spaces are quoted as a whole ("LD_PRELOAD=/a /b").
function unitEnvValue(line, key) {
    const re = /"([^"]*)"|(\S+)/g; let m;
    while ((m = re.exec(line))) {
        const item = m[1] !== undefined ? m[1] : m[2];
        if (item.indexOf(key + '=') === 0) return item.slice(key.length + 1);
    }
    return null;
}
function parseStatus(text) {
    if (!text) return null;
    const out = {};
    text.split(/\s+/).forEach((pair) => {
        const i = pair.indexOf('=');
        if (i > 0) { const n = Number(pair.slice(i + 1)); out[pair.slice(0, i)] = isFinite(n) ? n : pair.slice(i + 1); }
    });
    return Object.keys(out).length ? out : null;
}

class CarPlay {
    constructor(opts) {
        this.o = Object.assign({}, DEFAULTS, opts);
        this.libPath = this.o.libPath;
        this.stateFile = path.join(this.o.dataDir, 'carplay.json');
        this.run = this.o.exec || sh;
        this.kill = this.o.kill || ((pid) => { try { process.kill(pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; } });
        this.log = this.o.log || (() => {});
        this.uptime = this.o.uptime || (() => { const t = readText('/proc/uptime'); return t ? parseFloat(t) : 1e9; });
        this.procRoot = this.o.procRoot || '/proc';
        this.state = { schema: 1, enabled: false, bootAttempts: 0, reason: '', confirmedAt: null };
        try {
            const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
            if (s && s.schema === 1 && typeof s.enabled === 'boolean') this.state = Object.assign(this.state, s);
        } catch (_) { /* first start: off */ }
        this.phase = 'off'; this.error = ''; this.busy = null; this.pid = 0; this.pidSince = 0;
        this.filterPid = 0; this.timer = null; this.wazeText = null; this.watcher = null; this.lastAction = '';
    }
    save() {
        const dir = path.dirname(this.stateFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, 0o770);
        const tmp = this.stateFile + '.tmp', fd = fs.openSync(tmp, 'w', 0o600);
        try { fs.writeFileSync(fd, JSON.stringify(this.state)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, this.stateFile);
    }
    envFile() { return path.join(this.o.runtimeDir, 'carplay.env'); }
    dropin() { return path.join(this.o.dropinDir, this.o.dropinName); }
    async show() {
        const r = await this.run('systemctl', ['show', this.o.unit, '-p', 'MainPID', '-p', 'ActiveState', '-p', 'Result', '-p', 'Environment', '-p', 'User', '-p', 'DropInPaths']);
        const out = {};
        r.stdout.split('\n').forEach((line) => { const i = line.indexOf('='); if (i > 0) out[line.slice(0, i)] = line.slice(i + 1); });
        return { pid: parseInt(out.MainPID, 10) || 0, active: out.ActiveState || '', result: out.Result || '',
            environment: out.Environment || '', user: out.User || '', dropins: out.DropInPaths || '' };
    }
    mapped(pid) {
        const maps = pid ? readText(path.join(this.procRoot, String(pid), 'maps')) : null;
        return !!maps && maps.indexOf(LIB_NAME) >= 0;
    }
    preloadOf(pid) {
        let env = null;
        try { env = fs.readFileSync(path.join(this.procRoot, String(pid), 'environ')).toString('latin1'); } catch (_) { return null; }
        const item = env.split('\0').find((x) => x.indexOf('LD_PRELOAD=') === 0);
        return item ? item.slice(11) : '';
    }
    // CarPlay's own LD_PRELOAD (libschedconfig) or, when Waze on Cluster is
    // active, Waze's complete list; the filter is appended last.
    basePreload(unit) {
        this.wazeText = readText(this.o.wazeEnv);
        const waze = envValue(this.wazeText, 'LD_PRELOAD');
        const own = unitEnvValue(unit.environment, 'LD_PRELOAD');
        const list = (waze || own || '').split(/\s+/).filter((x) => x && x.indexOf(LIB_NAME) < 0);
        return list.join(' ');
    }
    desiredPreload(unit) { return (this.basePreload(unit) + ' ' + this.libPath).trim(); }
    writeEnv(unit) {
        if (!fs.existsSync(this.o.runtimeDir)) fs.mkdirSync(this.o.runtimeDir, 0o755);
        const text = 'LD_PRELOAD=' + this.desiredPreload(unit) + '\n'
            + 'MGU_CP_LIVE_SNAPSHOT=' + this.o.snapshot + '\n'
            + 'MGU_CP_LIVE_STATUS=/tmp/' + this.o.statusName + '\n';
        if (readText(this.envFile()) === text) return false;
        const tmp = this.envFile() + '.tmp';
        fs.writeFileSync(tmp, text, { mode: 0o644 }); fs.chmodSync(tmp, 0o644); fs.renameSync(tmp, this.envFile());
        return true;
    }
    async writeDropin() {
        const text = '# Equalizer DSP: CarPlay live EQ. Without the env file in /run (written at boot by\n'
            + '# mgu-equalizer-carplay-boot.service only while the CarPlay EQ is on) CarPlay starts as it ships.\n[Service]\n'
            + 'SuccessExitStatus=SIGKILL\nEnvironmentFile=-' + this.envFile() + '\n';
        if (!fs.existsSync(this.o.dropinDir)) fs.mkdirSync(this.o.dropinDir, 0o755);
        if (readText(this.dropin()) !== text) fs.writeFileSync(this.dropin(), text, { mode: 0o644 });
        await this.run('systemctl', ['daemon-reload']);
        const unit = await this.show();
        if (unit.dropins.indexOf(this.dropin()) < 0) throw new Error('systemd hat den CarPlay-Zusatz nicht geladen');
        return unit;
    }
    async removeFiles() {
        let changed = false;
        for (const f of [this.envFile(), this.dropin()]) {
            if (fs.existsSync(f)) { fs.unlinkSync(f); changed = true; }
        }
        if (changed) await this.run('systemctl', ['daemon-reload']);
    }
    async preflight(unit) {
        if (!this.libPath || !fs.existsSync(this.libPath)) throw new Error('Filterbibliothek fehlt: ' + this.libPath);
        const user = unit.user || 'cia_13002', list = this.desiredPreload(unit);
        if (!/^[A-Za-z0-9_.\/ -]+$/.test(list) || !/^[A-Za-z0-9_-]+$/.test(user)) throw new Error('Unerwartete Zeichen in LD_PRELOAD');
        const r = await this.run('su', ['-s', '/bin/sh', user, '-c', "LD_BIND_NOW=1 LD_PRELOAD='" + list + "' /bin/ls /tmp >/dev/null"]);
        const out = (r.stdout + r.stderr).trim();
        if (r.code !== 0 || out) throw new Error('Ladetest fehlgeschlagen: ' + (out || 'Rückgabe ' + r.code).slice(0, 300));
    }
    // SIGKILL + start, never stop/restart. Requires SuccessExitStatus=SIGKILL
    // from our drop-in (or Waze's) to be loaded already.
    async restart() {
        let unit = await this.show();
        if (unit.dropins.indexOf(this.dropin()) < 0 && unit.dropins.indexOf('waze') < 0)
            throw new Error('Kein sicherer Neustart möglich (SIGKILL-Freigabe fehlt)');
        this.lastAction = 'restart'; this.ourRestartAt = Date.now();
        if (unit.pid > 0) {
            this.kill(unit.pid);
            for (let i = 0; i < 60 && fs.existsSync(path.join(this.procRoot, String(unit.pid))); i++) await sleep(250);
        }
        await sleep(this.o.settleMs === undefined ? 1000 : this.o.settleMs);
        await this.run('systemctl', ['start', this.o.unit], 30000);
        for (let i = 0; i < 40; i++) {
            unit = await this.show();
            if (unit.pid > 0 && unit.active === 'active') break;
            await sleep(250);
        }
        return unit;
    }
    async waitMapped(unit) {
        for (let i = 0; i < 40; i++) {
            if (unit.pid > 0 && this.mapped(unit.pid)) return unit;
            await sleep(250); unit = await this.show();
        }
        return null;
    }
    exclusive(fn) {
        if (this.busy) return Promise.reject(new Error('CarPlay-Umschaltung läuft bereits'));
        // Node 8 on the MGU: no Promise.prototype.finally.
        const done = () => { this.busy = null; };
        this.busy = fn().then((v) => { done(); return v; }, (e) => { done(); throw e; });
        return this.busy;
    }
    async activate(why) {
        this.phase = 'starting'; this.error = '';
        let unit = await this.show();
        await this.preflight(unit);
        this.writeEnv(unit);
        await this.writeDropin();
        unit = await this.restart();
        const ok = await this.waitMapped(unit);
        if (!ok) {
            await this.deactivate('Filter wurde in CarPlay nicht geladen · zurückgesetzt');
            throw new Error('Filter wurde in CarPlay nicht geladen. CarPlay läuft wieder original.');
        }
        this.pid = ok.pid; this.pidSince = Date.now(); this.filterPid = ok.pid; this.phase = 'active';
        this.log('CarPlay EQ active (' + why + '), pid ' + ok.pid);
        this.watchWaze();
        return this.status();
    }
    async deactivate(reason) {
        // Keep the drop-in (SIGKILL allowance) until CarPlay runs without the filter.
        const unit = await this.show();
        const had = fs.existsSync(this.envFile());
        if (had) fs.unlinkSync(this.envFile());
        if (had && (this.mapped(unit.pid) || unit.active !== 'active')) {
            if (fs.existsSync(this.dropin())) await this.restart();
            else await this.run('systemctl', ['start', this.o.unit], 30000);
        }
        await this.removeFiles();
        this.filterPid = 0; this.phase = this.state.enabled ? 'error' : 'off';
        if (reason) this.error = reason;
        this.unwatchWaze();
        return this.status();
    }
    setEnabled(enabled) {
        return this.exclusive(async () => {
            if (enabled) {
                this.state.enabled = true; this.state.reason = ''; this.state.bootAttempts = 0; this.save();
                try { return await this.activate('switched on'); }
                catch (e) {
                    this.state.enabled = false; this.state.reason = String(e.message || e); this.save();
                    try { await this.deactivate(); } catch (_) { /* best effort, reported below */ }
                    this.phase = 'off'; this.error = this.state.reason; throw e;
                }
            }
            this.state.enabled = false; this.state.reason = ''; this.save();
            return this.deactivate();
        });
    }
    // Boot step, before CarPlay starts (mgu-equalizer-carplay-boot.service).
    // Never restarts anything; it only decides whether the env file exists.
    async prepare() {
        const dropEnv = () => { if (fs.existsSync(this.envFile())) fs.unlinkSync(this.envFile()); };
        if (!this.state.enabled) { dropEnv(); return 'off'; }
        if (this.state.bootAttempts >= this.o.maxBootAttempts) {
            this.disableWith('Automatisch ausgeschaltet: CarPlay lief zweimal nach dem Start nicht stabil mit Filter.');
            dropEnv(); return 'guard';
        }
        const unit = await this.show();
        if (unit.dropins.indexOf(this.dropin()) < 0) { dropEnv(); return 'no-dropin'; }
        try { await this.preflight(unit); }
        catch (e) { this.disableWith('Automatisch ausgeschaltet: ' + String(e.message || e)); dropEnv(); return 'preflight'; }
        this.state.bootAttempts++; this.save();
        this.writeEnv(unit);
        return 'armed';
    }
    // DSP service start: report what the boot step did, watch from now on.
    async boot() {
        if (!this.state.enabled) {
            if (fs.existsSync(this.envFile()) || fs.existsSync(this.dropin())) {
                const unit = await this.show();
                if (!this.mapped(unit.pid)) await this.removeFiles();
            }
            return this.schedule();
        }
        const unit = await this.show();
        if (unit.pid > 0 && this.mapped(unit.pid)) {
            if (fs.existsSync(this.envFile())) this.writeEnv(unit);
            this.phase = 'active'; this.pid = this.filterPid = unit.pid; this.pidSince = Date.now();
            this.watchWaze();
        } else {
            this.phase = 'pending';
            this.error = 'CarPlay läuft ohne Filter · im Stand „Jetzt aktivieren“ (kurzer Neustart)';
        }
        return this.schedule();
    }
    activateNow() {
        if (!this.state.enabled) return Promise.reject(new Error('CarPlay-EQ ist ausgeschaltet'));
        return this.exclusive(() => this.activate('manual'));
    }
    disableWith(reason) {
        this.state.enabled = false; this.state.reason = reason; this.save();
        this.phase = 'off'; this.error = reason; this.log(reason);
    }
    watchWaze() {
        if (this.watcher || !this.o.watch) return;
        const dir = path.dirname(this.o.wazeEnv);
        try { this.watcher = fs.watch(fs.existsSync(dir) ? dir : path.dirname(dir), () => this.syncWaze()); } catch (_) { this.watcher = null; }
    }
    unwatchWaze() { if (this.watcher) { this.watcher.close(); this.watcher = null; } }
    // Waze rewrites its env and restarts CarPlay on its own; our env (loaded
    // later) must carry its current LD_PRELOAD before that restart happens.
    syncWaze() {
        if (!this.state.enabled || !fs.existsSync(this.envFile())) return;
        if (readText(this.o.wazeEnv) === this.wazeText) return;
        this.show().then((unit) => { if (this.writeEnv(unit)) this.log('CarPlay EQ env follows Waze change'); }).catch(() => {});
    }
    schedule() {
        clearTimeout(this.timer);
        if (this.stopped) return;
        this.timer = setTimeout(() => this.poll().catch((e) => { this.error = String(e.message || e); }).then(() => this.schedule()), this.o.pollMs);
        if (this.timer.unref) this.timer.unref();
    }
    async poll() {
        if (this.busy || !this.state.enabled) return;
        this.syncWaze();
        if (!fs.existsSync(this.envFile())) return;
        const unit = await this.show();
        if (unit.pid !== this.pid) { this.pid = unit.pid; this.pidSince = Date.now(); }
        const loaded = unit.pid > 0 && this.mapped(unit.pid);
        if (loaded) {
            this.filterPid = unit.pid; this.phase = 'active';
            if (this.state.bootAttempts && Date.now() - this.pidSince >= this.o.confirmMs) {
                this.state.bootAttempts = 0; this.state.confirmedAt = new Date().toISOString(); this.save();
            }
            return;
        }
        // The CarPlay process that had the filter is gone. A crash switches the
        // feature off at once (OnFailure may reboot the head unit right after).
        if (this.filterPid && FAIL_RESULTS.indexOf(unit.result) >= 0 && unit.pid !== this.filterPid) {
            this.disableWith('Automatisch ausgeschaltet: CarPlay wurde mit Filter beendet (' + unit.result + ').');
            this.filterPid = 0;
            await this.deactivate().catch(() => {});
            return;
        }
        if (unit.pid > 0 && unit.active === 'active' && Date.now() - this.pidSince > 15000) {
            // Restarted by someone else with an outdated env, or the library was
            // rejected. Never restart on our own: the app offers "Jetzt aktivieren".
            this.phase = 'pending';
            this.error = 'CarPlay läuft ohne Filter · im Stand „Jetzt aktivieren“ (kurzer Neustart)';
        }
    }
    filterStatus() {
        const pid = this.filterPid || this.pid;
        if (!pid) return null;
        return parseStatus(readText(path.join(this.procRoot, String(pid), 'root', 'tmp', this.o.statusName)));
    }
    status() {
        return { enabled: this.state.enabled, phase: this.phase, active: this.phase === 'active', busy: !!this.busy,
            pid: this.filterPid || 0, reason: this.state.reason || '', error: this.error || '',
            bootAttempts: this.state.bootAttempts, confirmedAt: this.state.confirmedAt || null,
            library: this.libPath, libraryPresent: !!this.libPath && fs.existsSync(this.libPath), filter: this.filterStatus() };
    }
    stop() { this.stopped = true; clearTimeout(this.timer); this.unwatchWaze(); }
}
// `node carplay.js prepare`: the boot step. Always exits 0 so CarPlay starts
// in any case (the unit also uses ExecStart=-).
if (require.main === module && process.argv[2] === 'prepare') {
    const cp = new CarPlay({ dataDir: process.env.MGU_DSP_DATA || '/var/opt/mgu-equalizer-dsp/data',
        libPath: process.env.MGU_DSP_CARPLAY_LIB || '/var/opt/mgu-equalizer-dsp/current/libmgu_cp_live.so',
        watch: false, log: (m) => console.log(m) });
    cp.prepare().then((r) => { console.log('CarPlay EQ boot: ' + r); process.exit(0); },
        (e) => { console.log('CarPlay EQ boot: error ' + (e && e.message || e)); process.exit(0); });
}
module.exports = { CarPlay, envValue, unitEnvValue, parseStatus, LIB_NAME };
