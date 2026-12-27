'use strict';

// WheelHeat BDC diagnostic gate. Automatic comfort commands may be sent
// while moving only with a recent speed signal and a positive BDC readback.
const { Diag, hex, NRC, replyTo } = require('./kit/diag');
const E = require('./ecu_profile');
const W = require('./window_heat');
// The head unit's transport turned the request away: it was NOT sent to the
// car, so asking again is not a repeated command (same rule as Light Show).
const REFUSED_RE = /transport refused: .*(TEMPORARILY_NOT_ACCEPTED|BUSY)/i;
// After an unanswered request the transport stayed busy for 2-4 s (logs in #30).
const REFUSED_PAUSES = [250, 500, 500, 500, 500, 500, 500];
const MODULE_OK_MS = 30 * 60000;
const LATE_MS = 30000;
const refused = e => REFUSED_RE.test(String(e && e.message || e));
const pause = ms => new Promise(r => setTimeout(r, ms));
class SafeDiag {
    constructor(ctx, target, probeDid) {
        this.ctx = ctx;
        this.target = target;
        this.probeDid = probeDid;
        this.diag = new Diag(ctx.signals, ctx.log);
        this.moduleOk = Object.create(null); // side -> { id, coded } times of live checks this ignition
        this.current = null;                 // own request waiting for its reply
        this.lost = [];                      // own requests that got no reply in time
        this.resetTraffic();
        // TASU broadcasts every reply, also those to other apps.
        if (typeof this.diag.on === 'function') {
            this.diag.on('frame', f => this.onFrame(f));
            this.diag.on('tasError', e => this.countError(String(e)));
            this.diag.on('tasReject', c => this.countError('reject 0x' + hex(c)));
        }
        this.speed = null;
        this.speedAt = 0;
        this.verifiedAt = Object.create(null);
        this.lastReadNrc = null;
        this.readText = 'not read yet';
        this.info = 'Live ECU commands disabled until explicitly enabled.';
        this.pending = null;
        this.busy = false;
        this.lastWriteAt = 0;
        this.lastWriteAttempted = false;
        this.lastNrc = null; // diagnostic reason from the latest attempted 0x2E write
        this.readbacks = Object.create(null); // actual 0x22 replies, NEVER app-command state
    }
    async init() {
        this.ctx.signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: (v) => {
                const raw = v && v.speedVehicleCentreOfGravity;
                if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw < 65535) {
                    this.speed = raw * 0.015625;
                    this.speedAt = Date.now();
                    if (this.speed > 0.5) this.pending = null;
                }
            },
        }, this.ctx.log, { pollMs: 2000 }).catch(e => this.ctx.log.warn('Vehicle speed: ' + e));
        await this.retryConnection();
    }
    async retryConnection() {
        if (this.diag.p || this.connecting) return;
        this.connecting = true;
        try { await this.diag.init(); }
        catch (e) { this.info = 'TASU unavailable: ' + e; }
        finally { this.connecting = false; }
    }
    get online() { return !!(this.diag.p && this.diag.available); }
    get parked() { return this.speed !== null && this.speed <= 0.5 && Date.now() - this.speedAt < 5000; }
    get motionKnown() { return this.speed !== null && this.speed >= 0 && this.speed < 350 &&
        Date.now() - this.speedAt < 5000; }
    verifiedFor(did) {
        const at = this.verifiedAt[did];
        return Number.isFinite(at) && at > 0 && Date.now() >= at && Date.now() - at < 60000;
    }
    // Summary only; not a write authorization.
    get verified() { return Object.keys(this.verifiedAt).some(did => this.verifiedFor(did)); }
    invalidate(did) { delete this.verifiedAt[did]; }
    get readRetryable() {
        return [0x21, 0x22, 0x25].includes(this.lastReadNrc) ||
            /timeout|temporarily_not_accepted|busy|unavailable|no ecu response|cooldown/i.test(this.info);
    }
    writeReady(did) {
        if (this.ctx.settings.get('autoEnabled') !== true) return 'Automatic heating disabled in Settings';
        if (!this.online) return 'TASU/ECU unavailable';
        if (!this.verifiedFor(did)) return 'Read target DID first (max. 60s)';
        if (!this.parked) return 'Vehicle standstill not confirmed';
        if (this.sinceWrite() < 3000) return '3s cooldown active';
        return '';
    }
    /** off: switching OFF stays allowed after AutoHeat was disabled. */
    autoWriteReady(did, off = false) {
        if (!off && this.ctx.settings.get('autoEnabled') !== true) return 'Automatic heating disabled in Settings';
        if (!this.online) return 'TASU/ECU unavailable';
        if (!this.motionKnown) return 'Vehicle speed unavailable or stale';
        if (!this.verifiedFor(did)) return 'Read target BDC DID first';
        if (this.sinceWrite() < 3000) return '3s cooldown active';
        return '';
    }
    cancel() { this.pending = null; }
    /** Milliseconds since the last write. The MGU clock may be set back after
     * boot; a write "in the future" must not block or delay anything. */
    sinceWrite() {
        const ms = Date.now() - this.lastWriteAt;
        if (ms >= 0) return ms;
        this.lastWriteAt = 0;
        return Infinity;
    }
    resetTraffic() {
        this.traffic = { sent: 0, answered: 0, noReply: 0, refused: 0, late: 0, lateMs: 0,
            others: new Map(), errors: new Map() };
    }
    countError(text) { this.traffic.errors.set(text, (this.traffic.errors.get(text) || 0) + 1); }
    /** Read-only bookkeeping: whose reply is this? Never stores reply data. */
    onFrame(f) {
        const u = f && f.uds;
        if (!u || !u.length || (u[0] === 0x7F && u[2] === 0x78)) return;
        const mine = r => r && f.ecu === r.target && (u[0] === 0x7F ? u[1] === r.sid :
            u[0] === r.sid + 0x40 && r.data.slice(0, 2).every((b, i) => u[i + 1] === b));
        if (mine(this.current)) return;
        const now = Date.now();
        this.lost = this.lost.filter(r => now - r.at < LATE_MS && now >= r.at);
        const late = this.lost.findIndex(mine);
        if (late >= 0) {
            this.traffic.late++;
            this.traffic.lateMs = Math.max(this.traffic.lateMs, now - this.lost[late].at);
            this.lost.splice(late, 1);
            return;
        }
        const key = '0x' + hex(f.ecu) + ' ' + bytes(u.slice(0, 3));
        const others = this.traffic.others;
        if (others.has(key) || others.size < 40) others.set(key, (others.get(key) || 0) + 1);
    }
    /** One line for the log, or '' if there was nothing unusual. Resets the counters. */
    trafficLine() {
        const t = this.traffic;
        this.resetTraffic();
        if (!t.noReply && !t.refused && !t.late && !t.others.size && !t.errors.size) return '';
        const top = map => Array.from(map).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => k + ' x' + n).join(', ');
        const count = Array.from(t.others.values()).reduce((a, b) => a + b, 0);
        return 'own requests ' + t.sent + ': answered ' + t.answered + ', no reply ' + t.noReply +
            ' (late ' + t.late + (t.late ? ', up to ' + t.lateMs + ' ms' : '') + '), turned away ' + t.refused +
            ' | replies to other apps ' + count + (count ? ': ' + top(t.others) : '') +
            (t.errors.size ? ' | transport events ' + top(t.errors) : '');
    }
    /** Forget the live seat-module checks (new ignition, re-detection). */
    resetModules() { this.moduleOk = Object.create(null); }

    async exchange(target, sid, data, timeoutMs, accept, options) {
        const own = this.current = { target, sid, data: Array.from(data), at: Date.now() };
        this.traffic.sent++;
        try {
            const reply = await this.diag.physical(target, sid, data, timeoutMs, accept, options);
            if (reply) this.traffic.answered++;
            else { this.traffic.noReply++; this.lost.push(own); }
            return reply;
        } catch (e) {
            if (refused(e)) { this.traffic.sent--; this.traffic.refused++; }
            throw e;
        } finally { if (this.current === own) this.current = null; }
    }
    /** A read that got no reply is asked once more; reading twice is harmless. */
    async readRequest(target, data, timeoutMs, accept, options, allowed) {
        const reply = await this.request(target, 0x22, data, timeoutMs, accept, options, allowed);
        if (reply || !this.online || (allowed && !allowed())) return reply;
        return this.request(target, 0x22, data, timeoutMs, accept, options, allowed);
    }
    /** One physical request. Only a request the transport refused is repeated
     * (bounded, about 3 s); `allowed` is checked again before each repeat. A
     * request that may have reached the car is never repeated here. */
    async request(target, sid, data, timeoutMs, accept, options, allowed) {
        for (let i = 0; ; i++) {
            try { return await this.exchange(target, sid, data, timeoutMs, accept, options); }
            catch (e) {
                if (!refused(e) || i >= REFUSED_PAUSES.length) throw e;
                await pause(REFUSED_PAUSES[i]);
                if (!this.online || (allowed && !allowed())) throw e;
            }
        }
    }
    async read(did, options) {
        this.cancel();
        this.lastReadNrc = null;
        if (this.busy) { this.info = 'Diagnostics busy'; return false; }
        if (!this.online) { this.invalidate(did); this.info = 'TASU unavailable (expected in emulator)'; return false; }
        this.invalidate(did);
        this.busy = true;
        const data = [did >> 8, did & 255];
        try {
            const u = await this.readRequest(this.target, data, 2300, replyTo(0x22, data),
                Object.assign({}, options, { maxRetries: 0 }));
            if (u && u.length > 3 && u[0] === 0x62 && u[1] === data[0] && u[2] === data[1]) {
                this.verifiedAt[did] = Date.now();
                this.readText = bytes(u);
                this.readbacks[did] = { ok: true, at: Date.now(), payload: Array.from(u).slice(3),
                    raw: bytes(u), error: '' };
                this.info = 'Read OK: 0x' + hex(did, 4) + ' (raw reply)';
                return true;
            } else {
                if (u && u[0] === 0x7F && u[1] === 0x22) this.lastReadNrc = u[2];
                this.readText = u ? bytes(u) : 'Timeout';
                this.info = errorFor(u);
                this.readbacks[did] = { ok: false, at: Date.now(), raw: this.readText,
                    payload: null, error: this.info, nrc: this.lastReadNrc };
            }
        } catch (e) {
            this.info = 'Read error: ' + String(e.message || e);
            this.readbacks[did] = { ok: false, at: Date.now(), raw: '', payload: null, error: this.info };
        }
        finally { this.busy = false; }
        return false;
    }
    /** Read-only identification probe of ANY address (control-unit
     * detection). Never marks a DID as verified, so it cannot authorize a
     * write. Resolves to the raw UDS reply, or null on timeout. */
    async probe(addr, did) {
        // Busy/offline is NOT a timeout: throw so detection never counts it
        // as evidence that a control unit is missing.
        if (!this.online) throw new Error('TASU offline');
        if (this.busy) throw new Error('diagnostic channel busy');
        this.busy = true;
        const data = [did >> 8, did & 255];
        try {
            // null = no reply within 1.5 s; transport errors are thrown.
            return await this.request(addr, 0x22, data, 1500, replyTo(0x22, data), { maxRetries: 0 });
        } finally { this.busy = false; }
    }
    /** IHKA 22 F150 identification for the window heaters. Read-only. */
    async readIhkaIdentity() {
        if (!this.online) return { ok: false, error: 'TASU unavailable' };
        if (this.busy) return { ok: false, error: 'diagnostic channel busy' };
        this.busy = true;
        const data = [W.DID_ID >> 8, W.DID_ID & 255];
        try {
            const u = await this.readRequest(W.IHKA, data, 2300, W.acceptRead(W.DID_ID),
                { maxRetries: 0, callTimeoutMs: 2300, hardTimeoutMs: 3000 });
            const index = u && u[0] === 0x62 ? W.indexOf(Array.from(u).slice(3)) : null;
            if (index) return { ok: true, index, raw: bytes(u) };
            return { ok: false, raw: u ? bytes(u) : 'Timeout', error: errorFor(u) };
        } catch (e) { return { ok: false, raw: '', error: String(e.message || e) }; }
        finally { this.busy = false; }
    }
    /** IHKA 22 D8DB for the window heaters. Read-only; never verifies a BDC DID. */
    async readIhkaStatus() {
        if (!this.online) return { ok: false, error: 'TASU unavailable' };
        if (this.busy) return { ok: false, error: 'diagnostic channel busy' };
        this.busy = true;
        const data = [W.DID_STATUS >> 8, W.DID_STATUS & 255];
        try {
            const u = await this.readRequest(W.IHKA, data, 2300, W.acceptStatus,
                { maxRetries: 0, callTimeoutMs: 2300, hardTimeoutMs: 3000 });
            if (u && u[0] === 0x62 && u.length > 3)
                return { ok: true, status: W.decodeStatus(Array.from(u).slice(3)), raw: bytes(u) };
            return { ok: false, raw: u ? bytes(u) : 'Timeout', error: errorFor(u) };
        } catch (e) { return { ok: false, raw: '', error: String(e.message || e) }; }
        finally { this.busy = false; }
    }
    /** Virtual climate-panel button: 31 01 A126 KEY 01, then always KEY 00.
     * Requires the AutoHeat opt-in. Returns the key states of the press reply.
     * releaseOk is only set when the press may have reached the car. */
    async pressIhkaKey(key, mode = {}) {
        // Switching OFF is always allowed, also after AutoHeat was disabled.
        if (!mode.off && this.ctx.settings.get('autoEnabled') !== true)
            return { ok: false, error: 'Automatic heating disabled in Settings' };
        if (!this.online) return { ok: false, error: 'TASU unavailable' };
        if (this.busy) return { ok: false, error: 'diagnostic channel busy' };
        if (![W.WINDOWS.rear.key, W.WINDOWS.front.key].includes(key)) throw new RangeError('Unsupported climate key');
        this.busy = true;
        const opts = { maxRetries: 0, callTimeoutMs: 2300, hardTimeoutMs: 3000 };
        const send = pressed => this.request(W.IHKA, 0x31, W.pressRequest(key, pressed), 2300, W.acceptRoutine, opts);
        let pressed = null, released = null, error = '', attempts = 0;
        try {
            try { pressed = await send(true); } catch (e) {
                error = String(e.message || e);
                // Never sent: nothing to release and no attempt used up.
                if (refused(e)) return { ok: false, error };
            }
            // A key that is never released stays "held" in the IHKA and blocks the
            // physical button too: release up to three times until it is confirmed.
            for (const gap of [250, 500, 1000]) {
                await new Promise(r => setTimeout(r, gap));
                attempts++;
                try { released = await send(false); } catch (e) { released = null; }
                if (released && released[0] === 0x71) break;
            }
        } finally { this.busy = false; }
        const ok = !!(pressed && pressed[0] === 0x71);
        const releaseOk = !!(released && released[0] === 0x71);
        // Release first: the press reply is long and the log line is capped.
        const raw = 'release ' + (released ? bytes(released.slice(0, 4)) : 'Timeout') +
            (attempts > 1 ? ' (' + attempts + ' attempts)' : '') + ' / press ' + (pressed ? bytes(pressed) : 'Timeout');
        if (!ok) return { ok: false, raw, releaseOk, error: error || errorFor(pressed) };
        return { ok: true, raw, releaseOk, keyStates: Array.from(pressed).slice(4) };
    }

    /** Release a climate key (AKTION 0) without pressing it. Always allowed:
     * it only ends a virtual key press. ok only with a positive 71 reply. */
    async releaseIhkaKey(key) {
        if (!this.online) return { ok: false, error: 'TASU unavailable' };
        if (this.busy) return { ok: false, error: 'diagnostic channel busy' };
        if (![W.WINDOWS.rear.key, W.WINDOWS.front.key].includes(key)) throw new RangeError('Unsupported climate key');
        this.busy = true;
        let reply = null, error = '';
        try {
            reply = await this.request(W.IHKA, 0x31, W.pressRequest(key, false), 2300, W.acceptRoutine,
                { maxRetries: 0, callTimeoutMs: 2300, hardTimeoutMs: 3000 });
        } catch (e) { error = String(e.message || e); }
        finally { this.busy = false; }
        const raw = 'release ' + (reply ? bytes(reply) : 'Timeout');
        return reply && reply[0] === 0x71 ? { ok: true, raw } : { ok: false, raw, error: error || errorFor(reply) };
    }
    async write(data, label) {
        if (this.busy) { this.info = 'Diagnostics busy'; return; }
        const did = (data[0] << 8) | data[1];
        const reason = this.writeReady(did);
        if (reason) { this.cancel(); this.info = reason; return; }
        const signature = bytes(data);
        if (!this.pending || this.pending.signature !== signature || Date.now() > this.pending.until) {
            this.pending = { signature, until: Date.now() + 8000 };
            this.info = 'Press SEND AGAIN to confirm: ' + label + ' (8s)';
            return;
        }
        this.cancel();
        this.busy = true;
        this.invalidate(did);
        try {
            const u = await this.diag.physical(this.target, 0x2E, data, 2300, replyTo(0x2E, data), { maxRetries: 0 });
            if (u && u[0] === 0x6E && u[1] === data[0] && u[2] === data[1]) {
                this.info = 'ECU acknowledged 0x2E; vehicle effect UNVERIFIED';
                this.lastWriteAt = Date.now();
            } else this.info = errorFor(u);
        } catch (e) { this.info = 'Write error: ' + String(e.message || e); }
        finally { this.busy = false; }
    }
    /** Automation-specific write: the Settings opt-in authorizes commands,
     * but each command STILL requires a fresh 22 read and fresh speed data.
     * Movement no longer blocks comfort heating; an ECU refusal still does.
     * No simulator or unknown-speed command is ever sent to the vehicle.
     * Returns true only on a positive 0x6E reply (not proof of physical heat).
     */
    async autoWrite(data, label, beforeWrite = () => true, allowed = () => true) {
        // Never carry an older ECU NRC into a new attempt that is rejected
        // locally by the readiness gate (e.g. a stale speed signal).
        this.lastNrc = null;
        this.lastWriteAttempted = false;
        if (this.busy) { this.info = 'BDC busy'; return false; }
        const did = (data[0] << 8) | data[1];
        // OFF is recognised by the payload itself (seconds or level 0), so an ON
        // can never pass as OFF.
        const off = data[2] === 0;
        const reason = this.autoWriteReady(did, off);
        if (reason) { this.info = reason; return false; }
        this.busy = true;
        this.info = 'Sending ' + label + ' to BDC ...';
        try {
            if (!beforeWrite()) { this.info = "Could not persist command reservation"; return false; }
            this.lastWriteAttempted = true;
            this.invalidate(did);
            const u = await this.request(this.target, 0x2E, data, 2300,
                replyTo(0x2E, data), { maxRetries: 0 }, () => this.motionKnown &&
                    (off || this.ctx.settings.get('autoEnabled') === true) && allowed());
            if (u && u[0] === 0x6E && u[1] === data[0] && u[2] === data[1]) {
                this.info = label + ': BDC acknowledged (physical result unverified)';
                this.lastWriteAt = Date.now();
                return true;
            }
            if (u && u[0] === 0x7F && u[1] === 0x2E) this.lastNrc = u[2];
            this.info = label + ': ' + errorFor(u);
        } catch (e) {
            this.info = label + ': ' + String(e.message || e);
            if (refused(e)) this.lastWriteAttempted = false; // turned away, not sent
        }
        finally { this.busy = false; }
        return false;
    }

    /** Live identity and coding of a seat module. Neither can change during a
     * drive: once confirmed they are not asked again this ignition, so a lost
     * reply does not throw away what is already known. Null = confirmed. */
    async checkModule(side, needCoding, request) {
        const module = E.SEAT_MODULES[side];
        const known = this.moduleOk[side] = this.moduleOk[side] || { id: 0, coded: 0 };
        const fresh = at => at > 0 && Date.now() >= at && Date.now() - at < MODULE_OK_MS;
        if (!fresh(known.id)) {
            const id = E.classify(E.ID_DID, await request(0x22, [E.ID_DID >> 8, E.ID_DID & 255]));
            if (id.state !== 'ok' || bytes(id.payload.slice(0, 3)).replace(/ /g, '') !== module.index)
                return { state: id.state === 'ok' ? 'unsupported' : 'unreadable',
                    detail: 'Live ' + module.sgbd + ' identification unavailable' + (id.state === 'timeout' ? ' (no reply)' : ''),
                    nrc: id.nrc, noReply: id.state === 'timeout' };
            known.id = Date.now();
        }
        if (needCoding && !fresh(known.coded)) {
            const codedDid = E.MODULE_DID.coded;
            const coded = E.classify(codedDid, await request(0x22, [codedDid >> 8, codedDid & 255]));
            if (coded.state !== 'ok' || E.codedSeatHeating(coded.payload) !== '2-circuit')
                return { state: coded.state === 'ok' ? 'unsupported' : 'unreadable',
                    detail: coded.state === 'timeout' ? 'D701 coding: no reply' : 'D701 does not confirm 2-circuit seat heating',
                    nrc: coded.nrc, noReply: coded.state === 'timeout' };
            known.coded = Date.now();
        }
        return null;
    }
    /** Read-only: do the checks above before the start, while the app waits anyway. */
    async prepareSeatModule(side, allowed) {
        const known = this.moduleOk[side];
        if (this.busy || !this.online || (known && known.id && known.coded)) return;
        this.busy = true;
        const options = { maxRetries: 0, callTimeoutMs: 2300, hardTimeoutMs: 3000 };
        try {
            await this.checkModule(side, true, (sid, data) =>
                this.readRequest(E.SEAT_MODULES[side].addr, data, 1500, replyTo(sid, data), options, allowed));
        } catch (_) { /* busy transport: the start itself asks again */ }
        finally { this.busy = false; }
    }

    /** Use the documented seat-module heating levels and OFF. Keep the live
     * identity, readback and write in one diagnostic operation. */
    async autoWriteSeatModule(side, action, expectedLevel, allowed, beforeWrite = () => true) {
        const module = E.SEAT_MODULES[side];
        const valid = action === 0 ? E.isModuleHeatLevel(expectedLevel) :
            E.isModuleHeatLevel(action) && (expectedLevel === 0 || expectedLevel === action);
        if (!module || !valid) throw new RangeError('Unsupported seat module, action or readback level');
        const starting = action !== 0 && expectedLevel === 0;
        const notReady = () => !this.online ? 'TASU unavailable' :
            !this.motionKnown ? 'vehicle speed unavailable or stale' :
            !allowed() || (action !== 0 && (this.ctx.settings.get(module.seatSetting) !== true ||
                this.ctx.settings.get('autoEnabled') !== true)) ? 'start conditions or settings changed' :
            this.sinceWrite() < 3000 ? '3s cooldown active' : '';
        const ready = () => !notReady();
        if (this.busy || !ready()) return { state: 'blocked',
            detail: 'Diagnostic guards not ready (' + (this.busy ? 'diagnostic channel busy' : notReady()) + ')' };

        this.busy = true;
        const options = { maxRetries: 0, callTimeoutMs: 2300, hardTimeoutMs: 3000 };
        const request = (sid, data) =>
            this.readRequest(module.addr, data, 1500, replyTo(sid, data), options, ready);
        const did = [E.MODULE_DID.seat >> 8, E.MODULE_DID.seat & 255];
        let sentAt = null;
        try {
            const problem = await this.checkModule(side, starting, request);
            if (problem) return problem;
            for (let round = 0; ; round++) {
                if (!ready()) return { state: 'blocked', detail: 'Conditions changed during identification' };
                const reply = await request(0x22, did);
                const read = E.classify(E.MODULE_DID.seat, reply);
                const decoded = read.state === 'ok' ? E.decodeModuleSeat(read.payload) : null;
                if (!decoded || !decoded.complete || read.length !== E.D714_LENGTH)
                    return { state: 'unreadable', detail: 'D714 ' + (read.state === 'ok' ?
                        'invalid seat readback ' + bytes(reply) : errorFor(reply)), nrc: read.nrc, noReply: read.state === 'timeout' };
                if (decoded.level !== expectedLevel)
                    return { state: 'different', level: decoded.level, detail: 'D714 reports level ' + decoded.level };
                if (!ready()) return { state: 'blocked', detail: 'Conditions changed during seat readback' };

                // Action byte and six zeros. The level-2 and OFF frames were
                // confirmed on the vehicle in #2.
                if (!beforeWrite()) return { state: "blocked", detail: "Could not persist command reservation" };
                const previousWriteAt = this.lastWriteAt;
                sentAt = this.lastWriteAt = Date.now();
                let ack;
                try {
                    ack = await this.exchange(module.addr, 0x2E, [...did, action, 0, 0, 0, 0, 0, 0], 1500,
                        replyTo(0x2E, did), options);
                } catch (e) {
                    if (!refused(e)) throw e;
                    // Not sent. Read the seat again before the next try, so a
                    // level set by hand in the meantime is never overwritten.
                    sentAt = null;
                    this.lastWriteAt = previousWriteAt;
                    if (round >= REFUSED_PAUSES.length) throw e;
                    await pause(REFUSED_PAUSES[round]);
                    continue;
                }
                if (ack && ack[0] === 0x6E && ack[1] === did[0] && ack[2] === did[1])
                    return { state: 'acknowledged', detail: bytes(ack), sentAt };
                const rejected = ack && ack[0] === 0x7F && ack[1] === 0x2E && ack.length >= 3;
                return { state: rejected ? 'rejected' : 'unconfirmed', detail: errorFor(ack),
                    nrc: rejected ? ack[2] : null, sentAt };
            }
        } catch (e) {
            return { state: sentAt === null ? 'unreadable' : 'unconfirmed',
                detail: String(e.message || e), sentAt };
        } finally {
            this.busy = false;
        }
    }
}
function bytes(b) { return Array.from(b || []).map(n => hex(n)).join(' '); }
function errorFor(u) {
    if (!u) return 'No ECU response (timeout)';
    if (u[0] === 0x7F) return 'ECU rejected: NRC 0x' + hex(u[2]) + ' (' + (u[2] === 0x25 ? 'no response from subnet component' : NRC[u[2]] || 'unknown') + ')';
    return 'Unexpected ECU reply: ' + bytes(u);
}
module.exports = { SafeDiag, bytes, refused };
