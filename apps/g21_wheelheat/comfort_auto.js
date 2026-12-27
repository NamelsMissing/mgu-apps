'use strict';

/**
 * Pure, deterministic comfort planner. No ECU access here.
 * Its intents must pass a separately authorized, fail-closed ECU controller.
 * One cycle per verified vehicle-on session. The host never re-arms this
 * planner based on elapsed time while the car stays on.
 */
const COLD_DWELL_MS = 15000;
const SENSOR_AGE_MS = 120000;
// UDS 2E D074 / E432 / E430 carries one duration byte (0..255s).
// Extend only by an additional authorized BDC request while parked.
const SEGMENT_SECONDS = 240;
// Leaves a minute to repeat a renewal that got lost before the BDC timer ends.
const RENEW_EARLY_MS = 60000;
const LAST_RENEW_MS = 12000; // no renewal this shortly before the end
const RENEW_RETRY_MS = 12000;
const SEAT_MODULE_RENEW_MS = 60000;
// Renew only while the previous command should still be active. The SMFA
// observed timeout is about 120 s. D714 has no duration field.
const SEAT_MODULE_MAX_RENEW_AGE_MS = 90000;
const START_WINDOW_MS = 120000;
// A heater planned inside the start window may keep trying this long after
// ignition ON when the diagnostic channel loses its requests.
const START_RETRY_MS = 240000;
const START_RETRY_DELAYS = [2000, 5000, 10000, 20000, 30000];
const START_MAX_ATTEMPTS = START_RETRY_DELAYS.length + 1;
// Nothing was sent (head-unit transport busy, a guard not ready for a moment):
// ask again soon without using up an attempt. The start window still limits it.
const UNSENT_RETRY_MS = 1000;

class ComfortAuto {
    constructor() {
        this.fired = false;
        this.coldSince = null;
        this.active = new Map();
        this.lastEvent = 'Automation not started yet';
        this.events = [];
    }
    step({ now, tempC, tempAt, cfg }) {
        if (!Number.isFinite(now)) throw new TypeError('Time missing');
        const out = [];
        const publish = (type, device, data) => {
            const e = { type, device, data, at: now };
            out.push(e);
            this.events.push(e);
            this.lastEvent = device + ' ' + type + ' requested (not ECU-confirmed)';
        };
        const enabled = !!cfg.autoEnabled;
        // Complete previously started sessions even if the sensor falls silent.
        // Disable switch stops the preview immediately and never arms it again.
        for (const [device, s] of this.active) {
            if (s.pending) {
                const selected = device === 'Steering wheel' ? cfg.wheelAuto :
                    device === 'Driver seat' ? cfg.seatDriver : cfg.seatPassenger;
                if (!enabled || !selected || now >= s.startUntil || s.attempts >= START_MAX_ATTEMPTS) {
                    this.active.delete(device);
                } else if (!s.inFlight && now >= s.nextAttemptAt &&
                    Number.isFinite(tempC) && Number.isFinite(tempAt) &&
                    tempAt <= now && now - tempAt <= SENSOR_AGE_MS &&
                    tempC <= Number(cfg.belowTemp)) {
                    this.issueStart(device, s, now, out, cfg);
                }
                continue;
            }
            if (!enabled || now >= s.deadline) {
                publish('OFF', device, s.off);
                this.active.delete(device);
            } else if (now >= s.nextRenewAt && now < s.deadline - LAST_RENEW_MS) {
                // Not a confirmation: request an extension and retry if it is
                // blocked. The ECU may already have expired while moving.
                const remainingS = Math.ceil((s.deadline - now) / 1000);
                publish('EXTEND', device, Object.assign({}, s.on,
                    { seconds: Math.min(SEGMENT_SECONDS, remainingS) }));
                s.nextRenewAt = now + RENEW_RETRY_MS;
            }
        }
        if (!enabled || this.fired) { this.coldSince = null; return out; }
        if (!Number.isFinite(tempC) || !Number.isFinite(tempAt) || now - tempAt > SENSOR_AGE_MS || tempAt > now) {
            this.coldSince = null;
            return out;
        }
        const threshold = Number(cfg.belowTemp);
        if (!Number.isFinite(threshold) || tempC > threshold) { this.coldSince = null; return out; }
        const dwellS = cfg.coldDwell === undefined ? COLD_DWELL_MS / 1000 : Number(cfg.coldDwell);
        if (!Number.isInteger(dwellS) || dwellS < 0 || dwellS > 60) throw new RangeError('Dwell time must be 0..60 seconds');
        if (this.coldSince === null) this.coldSince = now;
        if (now - this.coldSince < dwellS * 1000) return out;

        const startUntil = Number.isFinite(cfg.startUntil) ? cfg.startUntil : now + START_WINDOW_MS;
        if (now >= startUntil) { this.fired = true; this.coldSince = null; return out; }
        const retryUntil = Number.isFinite(cfg.retryUntil) ? Math.max(startUntil, cfg.retryUntil) : startUntil;
        const plan = [];
        const secs = (minutes) => {
            if (!Number.isInteger(minutes) || minutes < 1 || minutes > 20) throw new RangeError('Duration must be 1..20 minutes');
            return minutes * 60;
        };
        if (cfg.wheelAuto) plan.push(['Steering wheel', secs(cfg.wheelMins), { seconds: secs(cfg.wheelMins) }, { seconds: 0 }]);
        const level = Number(cfg.seatLevel);
        if (cfg.seatDriver) plan.push(['Driver seat', secs(cfg.seatMins),
            { side: 'driver', level }, { side: 'driver', level: 0 }]);
        if (cfg.seatPassenger) plan.push(['Passenger seat', secs(cfg.seatMins),
            { side: 'passenger', level }, { side: 'passenger', level: 0 }]);
        // Validate all parameter values before emitting any action.
        for (const [device, sec, value] of plan) {
            if (sec < 1 || sec > 1200 || ((device !== 'Steering wheel') && (!Number.isInteger(value.level) || value.level < 1 || value.level > 3))) {
                throw new RangeError('Invalid heating value');
            }
        }
        this.fired = true;
        this.coldSince = null;
        for (const [device, seconds, data, off] of plan) {
            const s = { duration: seconds, deadline: 0, off, on: data,
                pending: true, startUntil: retryUntil, attempts: 0, nextAttemptAt: now,
                inFlight: null, nextRenewAt: Infinity };
            this.active.set(device, s);
            this.issueStart(device, s, now, out, cfg);
        }
        if (!plan.length) this.lastEvent = 'No heating selected';
        return out;
    }
    issueStart(device, s, now, out, cfg) {
        const side = s.on.side;
        if (side && cfg.pendingSeatRoutes && cfg.pendingSeatRoutes[side]) return;
        if (side) s.on.viaSeatModule = !!(cfg.seatModuleRoutes && cfg.seatModuleRoutes[side]);
        const intent = { type: 'ON', device, data: Object.assign({}, s.on,
            { seconds: Math.min(s.duration, SEGMENT_SECONDS) }), at: now,
            startUntil: s.startUntil, attempt: ++s.attempts };
        s.inFlight = intent;
        out.push(intent);
        this.events.push(intent);
        this.lastEvent = device + ' ON attempt ' + s.attempts + ' (pending ACK)';
    }
    rearm() {
        if (this.active.size > 0) return false;
        this.fired = false;
        this.coldSince = null;
        this.lastEvent = 'New eligible ignition cycle; waiting for cold dwell';
        return true;
    }
    cancel() {
        const names = Array.from(this.active.keys());
        this.active.clear();
        this.fired = true;
        this.coldSince = null;
        this.lastEvent = 'Automatic heating cancelled by user';
        return names;
    }
    remaining(device, now) {
        const a = this.active.get(device);
        return a && !a.pending ? Math.max(0, Math.ceil((a.deadline - now) / 1000)) : 0;
    }
    /** Feed the ECU acknowledgement back into the scheduling decision. */
    acknowledge(intent, ok, now, retryable, unsent) {
        const s = this.active.get(intent.device);
        if (!s) return;
        if (intent.type === 'ON') {
            if (!s.pending || s.inFlight !== intent) return;
            s.inFlight = null;
            if (ok) {
                s.pending = false;
                s.deadline = now + s.duration * 1000;
                s.nextRenewAt = s.on.viaSeatModule ?
                    (s.deadline > now + SEAT_MODULE_MAX_RENEW_AGE_MS ? now + SEAT_MODULE_RENEW_MS : Infinity) :
                    (s.duration > SEGMENT_SECONDS ? now + intent.data.seconds * 1000 - RENEW_EARLY_MS : Infinity);
            } else if (retryable && unsent && now + UNSENT_RETRY_MS < s.startUntil) {
                s.attempts--;
                s.nextAttemptAt = now + UNSENT_RETRY_MS;
            } else if (retryable && s.attempts < START_MAX_ATTEMPTS &&
                now + START_RETRY_DELAYS[s.attempts - 1] < s.startUntil) {
                s.nextAttemptAt = now + START_RETRY_DELAYS[s.attempts - 1];
            } else {
                this.active.delete(intent.device);
            }
            return;
        }
        if (intent.type === 'EXTEND') {
            if (s.on.viaSeatModule) {
                // retryable: the seat still runs on the previous command and no
                // renewal was sent; ask again before that command expires.
                if (!ok && retryable) s.nextRenewAt = now + UNSENT_RETRY_MS;
                else if (!ok) this.active.delete(intent.device);
                else s.nextRenewAt = s.deadline > now + SEAT_MODULE_MAX_RENEW_AGE_MS ? now + SEAT_MODULE_RENEW_MS : Infinity;
                return;
            }
            // A renewal that already lasts until the end needs no successor.
            s.nextRenewAt = ok && now + intent.data.seconds * 1000 >= s.deadline - 2000 ? Infinity : ok
                ? now + intent.data.seconds * 1000 - RENEW_EARLY_MS
                : now + (unsent ? UNSENT_RETRY_MS : RENEW_RETRY_MS);
        }
    }
}
module.exports = { ComfortAuto, COLD_DWELL_MS, SENSOR_AGE_MS, SEGMENT_SECONDS, START_WINDOW_MS, START_RETRY_MS,
    START_MAX_ATTEMPTS, SEAT_MODULE_MAX_RENEW_AGE_MS };
