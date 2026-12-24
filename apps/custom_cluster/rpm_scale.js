'use strict';
/**
 * Rev-counter scale for diesel AND petrol engines (0.9.0).
 *
 * Until 0.8.1 the scales were fixed (6000 rpm, 6WB 5000 rpm, red zone from
 * 4500): right for the B47 diesel of the test car, wrong for a petrol engine
 * that revs to 7000. Setting rpmScale:
 *   auto    the layout's diesel scale until the engine has been seen above
 *           5300 rpm (then petrol, above 7100 rpm high-revving); the highest
 *           value seen is kept in data/rpm-learned.json, so it is learned once;
 *   diesel  0-5000, red from 4500  (B47 / B57)
 *   petrol  0-7000, red from 6500  (B48 / B58)
 *   high    0-8000, red from 7200  (S58 and similar)
 */
const fs = require('fs');
const path = require('path');

const SCALES = {
    diesel: { max: 5000, red: 4500, name: 'diesel' },
    petrol: { max: 7000, red: 6500, name: 'petrol' },
    high: { max: 8000, red: 7200, name: 'high-revving' },
};
const PETROL_FROM = 5300, HIGH_FROM = 7100;

/** { max, red, name } for a setting, the learned maximum and the layout's own diesel scale. */
function resolveRpm(choice, learnedMax, layoutDefault) {
    if (SCALES[choice]) return Object.assign({ source: 'setting' }, SCALES[choice]);
    const learned = typeof learnedMax === 'number' && Number.isFinite(learnedMax) ? learnedMax : 0;
    if (learned >= HIGH_FROM) return Object.assign({ source: 'learned' }, SCALES.high);
    if (learned >= PETROL_FROM) return Object.assign({ source: 'learned' }, SCALES.petrol);
    const max = layoutDefault || SCALES.diesel.max;
    return { max, red: Math.min(max, 4500), name: 'diesel', source: 'default' };
}

/** Highest engine speed seen, kept across app starts. Only plausible live values count. */
class RpmLearner {
    constructor(dir, log) {
        this.file = dir ? path.join(dir, 'rpm-learned.json') : '';
        this.log = log || { info() {} };
        this.max = 0;
        this.savedClass = '';
        try {
            const doc = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (typeof doc.max === 'number' && doc.max > 0 && doc.max < 9500) this.max = doc.max;
        } catch (_) { /* first start */ }
        this.savedClass = this.classOf(this.max);
    }
    classOf(v) { return v >= HIGH_FROM ? 'high' : v >= PETROL_FROM ? 'petrol' : 'diesel'; }
    /** Feed a live sample; returns true when the scale class changed. */
    feed(rpm) {
        if (!(typeof rpm === 'number' && Number.isFinite(rpm) && rpm > this.max && rpm < 9500)) return false;
        this.max = rpm;
        const cls = this.classOf(rpm);
        if (cls === this.savedClass) return false;
        this.savedClass = cls;
        this.log.info('rev counter: engine seen at ' + Math.round(rpm) + ' rpm, automatic scale now ' + cls);
        if (this.file) {
            try {
                fs.writeFileSync(this.file + '.tmp', JSON.stringify({ max: Math.round(rpm), at: new Date().toISOString() }));
                fs.renameSync(this.file + '.tmp', this.file);
            } catch (_) { /* read-only: learned again next time */ }
        }
        return true;
    }
}

module.exports = { resolveRpm, RpmLearner, SCALES, PETROL_FROM, HIGH_FROM };
