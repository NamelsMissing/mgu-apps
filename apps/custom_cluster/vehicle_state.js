'use strict';
/**
 * Switch-off guard (0.9.0), the same rule as Cluster Themes / Cluster Layouts
 * use (ideas only): when the car switches off, the KOMBI's display service
 * goes away. cluster-render's loss guard counts an app that put something on
 * the display within 10 s before that as a suspect, and two strikes keep the
 * app off the cluster until the next ignition cycle. So:
 *   - no NEW layout while BMW's vehicle state is "off / parked / living"
 *     (5 or lower), drive readiness starting (8) or ending (12);
 *   - a shown layout is released at 12 or 5 and lower;
 *   - back at 7 (ignition, checking) or 10 (driving) everything is allowed.
 * A car that never sends the state is not held back (logged once).
 *
 * de.bmw.infrastructure.VehicleCondition / VehicleCondition.statusConditionVehicle:
 * names or wire numbers.
 */
const NAMES = { PARKEN_BN_NIO: 1, PARKEN_BN_IO: 2, STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG: 3, WOHNEN: 5,
    PRUEFEN_ANALYSE_DIAGNOSE: 7, FAHRBEREITSCHAFT_HERSTELLEN: 8, FAHREN: 10, FAHRBEREITSCHAFT_BEENDEN: 12 };
const TEXT = { 1: 'parked (bus off)', 2: 'parked', 3: 'standby, driver away', 5: 'living', 7: 'ignition on',
    8: 'starting', 10: 'driving ready', 12: 'switching off' };

function conditionOf(x) {
    const n = typeof x === 'number' ? x : NAMES[x];
    return typeof n === 'number' && n >= 1 && n <= 12 ? n : undefined;
}

class VehicleState {
    constructor(log) {
        this.log = log || { info() {} };
        this.state = undefined;
        this.raw = null;
        this.seen = [];
    }
    /** One VehicleCondition value; returns true when hold()/drop() changed. */
    feed(v) {
        const raw = v && typeof v === 'object' ? v.statusConditionVehicle : v;
        if (raw === undefined || raw === null) return false;
        if (this.seen.length < 16 && this.seen.indexOf(String(raw)) < 0) {
            this.seen.push(String(raw));
            this.log.info('vehicle state: ' + JSON.stringify(raw) + (conditionOf(raw) === undefined ? ' (unknown, ignored)' : ''));
        }
        const n = conditionOf(raw);
        if (n === undefined) return false;
        const before = this.key();
        this.raw = raw;
        this.state = n;
        return this.key() !== before;
    }
    key() { return (this.hold() ? 'H' : '-') + (this.drop() ? 'D' : '-'); }
    /** No new layout now. */
    hold() { const c = this.state; return typeof c === 'number' && (c <= 5 || c === 8 || c === 12); }
    /** Release what is shown now (the car is switching off). */
    drop() { const c = this.state; return typeof c === 'number' && (c <= 5 || c === 12); }
    text() { return this.state === undefined ? 'not reported' : this.state + ' ' + (TEXT[this.state] || ''); }
}

module.exports = { VehicleState, conditionOf, NAMES };
