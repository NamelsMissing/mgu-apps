'use strict';

/**
 * Rear window heating (HHS) and windscreen defrost through the climate panel.
 * (0.6.0-0.6.6 pressed the HFS key for an electrically heated windscreen;
 * cars without one did nothing. 0.6.7 uses the defrost program, key 0x03:
 * maximum air to the windscreen, available on every car.)
 *
 * IHKA_G05.prg (docs/sgbd-seat-heating.md, md5 818700eb...):
 *   status  22 D8DB  byte 5 STAT_KLIMA_VORN_PRG_HHS_EIN (TAB_KLIMA_SCHEIBENHEIZUNG
 *                    0 AUS, 1 EIN, 2 getaktet, 255 invalid), byte 7
 *                    STAT_KLIMA_VORN_PRG_DEFROST_EIN (0 AUS, 1 EIN)
 *   button  31 01 A126 TASTE AKTION  (TAB_TASTEN_KLIMA: 0x02 HHS, 0x03 ENTFROSTUNG;
 *                    AKTION 1 pressed, 0 released). The reply carries the key
 *                    states; byte 1 STAT_TASTE_HHS_EIN, byte 2 STAT_TASTE_ENTFROSTUNG_EIN,
 *                    2 = not installed.
 *
 * A press is a virtual button press: it TOGGLES the heater through the normal
 * vehicle logic, so the physical buttons keep working. Therefore a press is
 * only ever sent after a fresh status read that shows the opposite state, and
 * an unreadable state never leads to a press. The app keeps its own timer and
 * switches the heater off with a second press, again only after reading ON.
 *
 * Byte positions and key codes: IHKA_G05.prg and IHKA_G11.prg have identical
 * RES_0xD8DB_D, TAB_KLIMA_SCHEIBENHEIZUNG and TAB_TASTEN_KLIMA, and the same
 * positions for STAT_TASTE_HHS_EIN (1) / STAT_TASTE_ENTFROSTUNG_EIN (2) in
 * RES_0xA126_R (IHKA_G11 only lacks the six trailing reserve bytes). Before the
 * first press of a drive the app reads the IHKA identification (22 F150) and
 * works only with these two variants; IHKA_G09 and unknown variants are
 * skipped, because their layout is not verified.
 */
const { sgbdName } = require('./ecu_profile');

const IHKA = 0x78;
const DID_ID = 0xF150;
const VERIFIED_IHKA = { '0F2830': 'IHKA_G05', '0F21B0': 'IHKA_G11' };
const DID_STATUS = 0xD8DB;
const ROUTINE = 0xA126;
const WINDOWS = {
    rear: { name: 'Rear window', key: 0x02, statusByte: 5, keyByte: 1,
        enable: 'rearWindowAuto', mins: 'rearWindowMins' },
    front: { name: 'Windscreen defrost', key: 0x03, statusByte: 7, keyByte: 2,
        enable: 'frontWindowAuto', mins: 'frontWindowMins' },
};
const COLD_DWELL_MS = 15000;
const VERIFY_MS = 2000;
const MONITOR_MS = 30000;
const READ_RETRY_MS = 5000;
const MAX_READ_FAILS = 3;
const MAX_PRESSES = 2;
// Busy channel / transport not accepting yet: retry soon, not a failed read.
const TRANSIENT_RE = /busy|TEMPORARILY_NOT_ACCEPTED|transport refused/i;
const TRANSIENT_RETRY_MS = 2000;
const MAX_TRANSIENT = 10;
// A virtual key press whose release is not confirmed may leave the key "held"
// in the IHKA. Such a key is released again before any other press.
const RELEASE_RETRY_MS = 3000;
// Switching OFF: keep reading this long when the IHKA is unreadable. A press is
// still only sent after a fresh reading that shows ON.
const STOP_GIVE_UP_MS = 180000;

/** Positive D8DB payload (after 62 D8 DB) -> { rear, front } with
 * 0 off, 1 on, 2 pulsed, null = invalid / missing. */
function decodeStatus(payload) {
    const value = n => Array.isArray(payload) && payload.length > n &&
        [0, 1, 2].includes(payload[n]) ? payload[n] : null;
    return { rear: value(WINDOWS.rear.statusByte), front: value(WINDOWS.front.statusByte) };
}
const isOn = v => v === 1 || v === 2;
const label = v => v === 0 ? 'OFF' : v === 1 ? 'ON' : v === 2 ? 'ON (pulsed)' : 'unknown';

function pressRequest(key, pressed) {
    return [0x01, ROUTINE >> 8, ROUTINE & 255, key, pressed ? 1 : 0];
}
function acceptRoutine(uds) {
    return Array.isArray(uds) && uds.length >= 3 && (
        (uds[0] === 0x71 && uds[1] === 0x01 && uds[2] === (ROUTINE >> 8) && uds[3] === (ROUTINE & 255)) ||
        (uds[0] === 0x7F && uds[1] === 0x31));
}
function acceptRead(did) {
    return uds => Array.isArray(uds) && uds.length >= 3 && (
        (uds[0] === 0x62 && uds[1] === (did >> 8) && uds[2] === (did & 255)) || (uds[0] === 0x7F && uds[1] === 0x22));
}
const acceptStatus = acceptRead(DID_STATUS);
/** Identification payload (after 62 F1 50) -> variant index like "0F2830". */
function indexOf(payload) {
    return Array.isArray(payload) && payload.length >= 3 ?
        payload.slice(0, 3).map(n => n.toString(16).toUpperCase().padStart(2, '0')).join('') : null;
}

/**
 * One controller per ignition. io:
 *   readIdentity() -> { ok, index, raw, error }
 *   readStatus() -> { ok, status: {rear, front}, raw, error }
 *   press(key)   -> { ok, keyStates: [..] | null, raw, error, releaseOk }
 *                   releaseOk undefined: the press never reached the car
 *   record(kind, message)
 *   owned(name, now) / claim(name, at, until) / disown(name)   optional: remembers
 *                   a window this app switched ON across ignition changes
 */
class WindowHeat {
    constructor(io) {
        this.io = io;
        this.ignition = null;
        this.coldSince = null;
        this.channels = {};
        this.held = new Set();
        this.releaseAt = 0;
        this.reset(null);
    }
    reset(ignition) {
        this.ignition = ignition;
        this.coldSince = null;
        this.fired = false;
        this.identity = { state: 'unknown', note: '', nextAt: 0, fails: 0, transient: 0 };
        for (const id of Object.keys(WINDOWS))
            this.channels[id] = { id, state: 'idle', note: 'no command', nextAt: 0,
                fails: 0, transient: 0, presses: 0, sent: false, stopUntil: 0, deadline: 0, actual: null };
    }
    /** New ignition while our own timer still runs: keep that timer, or nobody
     * would switch the window OFF again. */
    resume(now) {
        for (const [id, w] of Object.entries(WINDOWS)) {
            const o = this.io.owned && this.io.owned(w.name, now);
            if (!o) continue;
            Object.assign(this.channels[id], { state: 'running', sent: true, deadline: o.until, nextAt: now,
                note: 'ON (app timer)' });
            this.io.record('WINDOW RESUMED', w.name + ' was switched ON by the app before the ignition change; OFF in ' +
                Math.ceil((o.until - now) / 1000) + ' s');
        }
    }
    /** Once per drive, before the first press: only verified IHKA variants. */
    async ensureIdentity(now, until = 0) {
        const idt = this.identity;
        if (idt.state !== 'unknown') return idt.state === 'ok';
        if (now < idt.nextAt) return false;
        const r = await this.io.readIdentity();
        if (r.ok && VERIFIED_IHKA[r.index]) {
            idt.state = 'ok';
            this.io.record('WINDOW IHKA', VERIFIED_IHKA[r.index] + ' (' + r.index + ') verified for window heating | ' + r.raw);
            return true;
        }
        const block = (note, message) => {
            Object.assign(idt, { state: 'blocked', note });
            this.io.record('WINDOW SKIP', message);
            return false;
        };
        if (r.ok) {
            const name = sgbdName(IHKA, r.index) || 'unknown variant';
            return block('IHKA ' + name + ' not verified', 'IHKA ' + name + ' (' + r.index + ') is not ' +
                Object.values(VERIFIED_IHKA).join(' / ') + '; its status bytes and button codes are not verified, nothing sent | ' + r.raw);
        }
        if (TRANSIENT_RE.test(r.error || '') && ++idt.transient < MAX_TRANSIENT) {
            idt.nextAt = now + TRANSIENT_RETRY_MS;
            return false;
        }
        idt.fails++;
        idt.nextAt = now + READ_RETRY_MS;
        if (idt.fails >= MAX_READ_FAILS && now >= until)
            return block('IHKA identity unreadable', 'IHKA identification (22 F150) unreadable: ' +
                (r.error || 'no reply') + '; nothing sent | ' + (r.raw || '-'));
        return false;
    }
    remaining(id, now) {
        const c = this.channels[id];
        return c.state === 'running' ? Math.max(0, Math.ceil((c.deadline - now) / 1000)) : 0;
    }
    get active() {
        return Object.values(this.channels).some(c => !['idle', 'done'].includes(c.state));
    }
    get stopping() {
        return Object.values(this.channels).some(c => c.state === 'stopping' || c.state === 'stopVerify');
    }
    /** Called once a second. ctx: { now, ignition, vehicleOn, startAllowed,
     * mayContinue, tempC, tempAt, cfg }. Returns after at most one diagnostic
     * exchange per channel. */
    async step(ctx) {
        const { now, cfg } = ctx;
        // Unanswered reads are repeated until the start window ends.
        this.startUntil = Number.isFinite(ctx.startUntil) ? ctx.startUntil : 0;
        if (ctx.ignition !== this.ignition) {
            this.reset(ctx.ignition);
            this.resume(now);
        }
        if (!ctx.vehicleOn) return;
        if (!(await this.releaseHeld(ctx))) return;
        const stopAll = !ctx.mayContinue || !cfg.autoEnabled;
        if (!this.fired && !stopAll && ctx.startAllowed) {
            const cold = Number.isFinite(ctx.tempC) && Number.isFinite(ctx.tempAt) &&
                ctx.tempAt <= now && now - ctx.tempAt <= 120000 && ctx.tempC <= Number(cfg.belowTemp);
            if (!cold) this.coldSince = null;
            else {
                if (this.coldSince === null) this.coldSince = now;
                if (now - this.coldSince >= COLD_DWELL_MS) {
                    this.fired = true;
                    for (const [id, w] of Object.entries(WINDOWS)) {
                        if (!cfg[w.enable]) continue;
                        const mins = Number(cfg[w.mins]);
                        if (!Number.isInteger(mins) || mins < 1 || mins > 30) {
                            this.finish(id, 'invalid duration ' + cfg[w.mins]);
                            continue;
                        }
                        Object.assign(this.channels[id], { state: 'starting', nextAt: now, durationMs: mins * 60000,
                            presses: 0, fails: 0, transient: 0,
                            note: 'start pending' });
                        this.io.record('PLAN', w.name + ' ON planned for ' + mins + ' min (climate panel button)');
                    }
                }
            }
        }
        for (const id of Object.keys(WINDOWS)) {
            if (this.held.size) break; // no further press while a key is held
            await this.stepChannel(id, ctx, stopAll);
        }
    }
    /** Release keys whose release was not confirmed before anything else.
     * Returns true when no key is held any more. */
    async releaseHeld(ctx) {
        if (!this.io.release || !this.held.size) return true;
        const { now } = ctx;
        if (now < this.releaseAt) return false;
        this.releaseAt = now + RELEASE_RETRY_MS;
        for (const key of Array.from(this.held)) {
            const w = Object.values(WINDOWS).find(x => x.key === key);
            const r = await this.io.release(key);
            if (r.ok) {
                this.held.delete(key);
                this.io.record('WINDOW KEY RELEASED', w.name + ' button released | ' + r.raw);
            } else if (TRANSIENT_RE.test(r.error || '')) {
                this.releaseAt = now + TRANSIENT_RETRY_MS;
            } else {
                this.io.record('WINDOW KEY HELD', w.name + ' button release not confirmed (' + (r.error || 'no reply') +
                    '); retry in ' + RELEASE_RETRY_MS / 1000 + ' s, no press meanwhile | ' + (r.raw || '-'));
            }
        }
        return this.held.size === 0;
    }
    finish(id, note) {
        Object.assign(this.channels[id], { state: 'done', note, sent: false });
        if (this.io.disown) this.io.disown(WINDOWS[id].name);
    }
    async read(id, c, now) {
        const r = await this.io.readStatus();
        const value = r.ok ? r.status[id] : null;
        if (r.ok) { c.actual = value; c.fails = 0; c.transient = 0; return { value, raw: r.raw }; }
        if (TRANSIENT_RE.test(r.error || '') && ++c.transient < MAX_TRANSIENT) {
            c.nextAt = now + TRANSIENT_RETRY_MS;
            return { error: r.error, raw: r.raw, transient: true };
        }
        c.fails++;
        c.nextAt = now + READ_RETRY_MS;
        return { error: r.error || 'no reply', raw: r.raw };
    }
    async press(id, c, off = false) {
        const w = WINDOWS[id];
        const r = await this.io.press(w.key, { off });
        // Busy channel: nothing was sent, so it is no attempt. releaseOk is set
        // only when the press may have reached the car.
        const unsent = !r.ok && r.releaseOk === undefined && TRANSIENT_RE.test(r.error || '');
        if (!unsent && !off) {
            c.sent = true;
            if (this.io.claim) this.io.claim(w.name, Date.now(), Date.now() + c.durationMs);
        }
        if (unsent && ++c.transient < MAX_TRANSIENT)
            return { transient: true, error: r.error };
        c.presses++;
        if (r.releaseOk === false) {
            this.held.add(w.key);
            this.releaseAt = 0;
            this.io.record('WINDOW KEY HELD', w.name + ' button release not confirmed after the press; ' +
                'releasing again before anything else | ' + (r.raw || '-'));
        }
        const keyState = r.keyStates && r.keyStates.length > w.keyByte ? r.keyStates[w.keyByte] : null;
        return { ok: r.ok, notInstalled: keyState === 2, raw: r.raw, error: r.error };
    }
    running(id, c, now, r) {
        Object.assign(c, { state: 'running', deadline: now + c.durationMs, nextAt: now + MONITOR_MS,
            note: 'ON (app timer)' });
        if (this.io.claim) this.io.claim(WINDOWS[id].name, now, c.deadline);
        this.io.record('WINDOW ON', WINDOWS[id].name + ' ' + label(r.value) + ' confirmed by IHKA; OFF in ' +
            Math.round(c.durationMs / 60000) + ' min | ' + r.raw);
    }
    async stepChannel(id, ctx, stopAll) {
        const w = WINDOWS[id], c = this.channels[id], now = ctx.now;
        if (c.state === 'idle' || c.state === 'done') return;
        const stop = () => {
            Object.assign(c, { state: 'stopping', nextAt: now, fails: 0, transient: 0,
                presses: 0, stopUntil: now + STOP_GIVE_UP_MS });
            // Still ours if the ignition changes before the OFF got through.
            if (c.sent && this.io.claim) this.io.claim(w.name, now, c.stopUntil);
        };
        if (stopAll && c.state === 'starting' && !c.sent) {
            this.finish(id, 'cancelled before ON');
            this.io.record('WINDOW CANCELLED', w.name + ': no ON sent');
            return;
        }
        if (stopAll && ['starting', 'verifying', 'running'].includes(c.state)) {
            stop();
            this.io.record('WINDOW STOP', w.name + ': OFF requested (STOP or AutoHeat disabled)');
        }
        if (c.state === 'running' && now >= c.deadline) {
            stop();
            this.io.record('WINDOW TIMER', w.name + ': app timer ended, switching OFF');
        }
        if (now < c.nextAt) return;

        if (c.state === 'starting') {
            if (!(await this.ensureIdentity(now, this.startUntil))) {
                if (this.identity.state === 'blocked') this.finish(id, this.identity.note);
                return;
            }
            const r = await this.read(id, c, now);
            if (r.error) {
                if (c.fails >= MAX_READ_FAILS && now >= this.startUntil) {
                    this.finish(id, 'IHKA status unreadable');
                    this.io.record('WINDOW START FAILED', w.name + ': IHKA D8DB unreadable (' + r.error + '); nothing sent');
                }
                return;
            }
            if (r.value === null) {
                this.finish(id, 'not available');
                this.io.record('WINDOW SKIP', w.name + ': IHKA reports no valid state | ' + r.raw);
                return;
            }
            if (isOn(r.value) && c.sent) {
                // Our own press took effect later than the verification read.
                this.running(id, c, now, r);
                return;
            }
            if (isOn(r.value)) {
                this.finish(id, 'already ON, left to driver');
                this.io.record('WINDOW SKIP', w.name + ' already ' + label(r.value) + '; not touched | ' + r.raw);
                return;
            }
            if (c.presses >= MAX_PRESSES) {
                this.finish(id, 'no effect');
                this.io.record('WINDOW START FAILED', w.name + ': still OFF after ' + c.presses + ' button presses');
                return;
            }
            const p = await this.press(id, c);
            if (p.transient) { c.nextAt = now + TRANSIENT_RETRY_MS; return; }
            this.io.record(p.ok ? 'WINDOW PRESS' : 'WINDOW PRESS FAILED', w.name + ' button press for ON | ' +
                (p.raw || p.error || '-'));
            if (p.notInstalled) {
                this.finish(id, 'not installed');
                this.io.record('WINDOW SKIP', w.name + ': IHKA reports the button as not installed');
                return;
            }
            // Even an unconfirmed press may have toggled the heater: verify by reading.
            Object.assign(c, { state: 'verifying', nextAt: Date.now() + VERIFY_MS, fails: 0 });
            return;
        }
        if (c.state === 'verifying') {
            const r = await this.read(id, c, now);
            if (r.error) {
                if (c.fails >= MAX_READ_FAILS) {
                    Object.assign(c, { state: 'running', deadline: now + c.durationMs, nextAt: now + MONITOR_MS,
                        fails: 0, transient: 0, note: 'pressed, state unconfirmed' });
                    this.io.record('WINDOW UNCONFIRMED', w.name + ': state unreadable after the press; no further ' +
                        'ON press, app timer runs and switches OFF only if it reads ON');
                }
                return;
            }
            if (isOn(r.value)) {
                this.running(id, c, now, r);
            } else {
                Object.assign(c, { state: 'starting', nextAt: now + 3000 });
                this.io.record('WINDOW RETRY', w.name + ' reads ' + label(r.value) + ' after the press | ' + r.raw);
            }
            return;
        }
        if (c.state === 'running') {
            const r = await this.read(id, c, now);
            if (r.error) { c.nextAt = now + MONITOR_MS; return; }
            if (isOn(r.value)) c.note = 'ON (app timer)';
            if (!isOn(r.value)) {
                this.finish(id, 'switched OFF by driver or vehicle');
                this.io.record('WINDOW MANUAL OFF', w.name + ' reads ' + label(r.value) +
                    ' before the app timer ended; no OFF press | ' + r.raw);
                return;
            }
            c.nextAt = now + MONITOR_MS;
            return;
        }
        if (c.state === 'stopping') {
            const r = await this.read(id, c, now);
            if (r.error) {
                c.note = 'switching OFF, waiting for IHKA';
                if (now >= c.stopUntil) {
                    this.finish(id, 'OFF unconfirmed');
                    this.io.record('WINDOW STOP UNCONFIRMED', w.name + ': state unreadable; use the button');
                }
                return;
            }
            if (!isOn(r.value)) {
                this.finish(id, 'OFF');
                this.io.record('WINDOW OFF', w.name + ' ' + label(r.value) + ' | ' + r.raw);
                return;
            }
            if (c.presses >= MAX_PRESSES) {
                this.finish(id, 'OFF unconfirmed');
                this.io.record('WINDOW STOP UNCONFIRMED', w.name + ' still ON after ' + c.presses +
                    ' presses; use the button');
                return;
            }
            // Only a window taken over from the last ignition is not identified yet.
            if (!(await this.ensureIdentity(now, c.stopUntil))) {
                if (this.identity.state === 'blocked' || now >= c.stopUntil) {
                    this.finish(id, 'OFF unconfirmed');
                    this.io.record('WINDOW STOP UNCONFIRMED', w.name + ': IHKA not identified; use the button');
                }
                return;
            }
            const p = await this.press(id, c, true);
            if (p.transient) { c.nextAt = now + TRANSIENT_RETRY_MS; return; }
            this.io.record(p.ok ? 'WINDOW PRESS' : 'WINDOW PRESS FAILED', w.name + ' button press for OFF | ' +
                (p.raw || p.error || '-'));
            Object.assign(c, { state: 'stopVerify', nextAt: Date.now() + VERIFY_MS, fails: 0 });
            return;
        }
        if (c.state === 'stopVerify') {
            const r = await this.read(id, c, now);
            if (r.error) {
                if (now >= c.stopUntil) {
                    this.finish(id, 'OFF unconfirmed');
                    this.io.record('WINDOW STOP UNCONFIRMED', w.name + ': state unreadable after OFF press; no further press');
                }
                return;
            }
            if (!isOn(r.value)) {
                this.finish(id, 'OFF');
                this.io.record('WINDOW OFF', w.name + ' OFF confirmed by IHKA | ' + r.raw);
            } else Object.assign(c, { state: 'stopping', nextAt: now + 3000 });
        }
    }
}

module.exports = { IHKA, DID_ID, DID_STATUS, VERIFIED_IHKA, ROUTINE, WINDOWS, COLD_DWELL_MS, decodeStatus,
    label, isOn, indexOf, pressRequest, acceptRoutine, acceptRead, acceptStatus, WindowHeat };
