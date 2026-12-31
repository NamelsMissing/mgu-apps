'use strict';
/**
 * Engine speed -> position in the animation (0.10.0), a fractional frame number.
 *   - eased by time, not by calls, forwards and backwards alike;
 *   - while the speed changes the position follows continuously;
 *   - at a steady speed it settles on one whole frame (sharp) and stays there:
 *     idle speed wanders by some 20 rpm, which must not make the picture tremble.
 */
const HOLD_RPM = 45;          // wander (rpm, peak to peak) that does not move a resting picture
const CATCH_UP_MS = 180;      // leaving a resting frame: the distance held back is caught up softly
const SETTLE_MS = 700;        // this long within HOLD_RPM: steady

class RpmFollower {
    constructor(frames) { this.last = Math.max(0, frames - 1); this.pos = null; this.goal = 0; this.anchor = 0; this.anchorAt = 0; this.moving = false; this.at = 0; this.offset = 0; }
    /** fraction 0..1 of the way; tau ms of easing; band: HOLD_RPM as a fraction of the way. */
    step(now, fraction, tau, band) {
        const raw = Math.max(0, Math.min(1, fraction)) * this.last, hold = Math.max(0.5, band * this.last);
        if (this.pos === null) { this.pos = this.goal = Math.round(raw); this.anchor = raw; this.anchorAt = now; this.at = now; return this.pos; }
        const dt = Math.max(0, Math.min(250, now - this.at)); this.at = now;
        if (raw <= 0 || raw >= this.last) { this.goal = raw; this.moving = false; this.anchor = raw; this.anchorAt = now; }
        else if (this.moving) {
            if (Math.abs(raw - this.anchor) > hold) { this.anchor = raw; this.anchorAt = now; }
            if (now - this.anchorAt > SETTLE_MS) { this.moving = false; this.goal = Math.round(raw); }
            else { this.offset *= Math.exp(-dt / CATCH_UP_MS); this.goal = raw + this.offset; }
        } else if (Math.abs(raw - this.goal) > hold + 0.5) { this.moving = true; this.offset = this.goal - raw; this.anchor = raw; this.anchorAt = now; }
        this.pos += (this.goal - this.pos) * (1 - Math.exp(-dt / Math.max(1, tau)));
        if (Math.abs(this.goal - this.pos) < 0.02) this.pos = this.goal;
        return this.pos;
    }
}
module.exports = { RpmFollower, HOLD_RPM, SETTLE_MS };
