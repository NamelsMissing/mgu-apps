'use strict';
// Picture brightness (0.5.0): a lookup table over the luma plane of every frame before it reaches the
// renderer (and the cluster / HUD mirror). Nothing of the car's display settings is touched.
//
//   original   the picture as decoded (the display's own automatic brightness still applies)
//   auto       dark scenes are lifted gently, bright ones stay as they are; it follows the scene slowly
//              (about half a second), so a cut does not flash
//   manual     level -5 .. +5 from the player's - / + buttons: a gamma curve (black and white stay where
//              they are, the mid-tones move), darker levels also lower the white a little
//
// Luma is limited range (16..235), as ffmpeg's yuv420p output of a TV-range video.
const MODES = ['original', 'auto', 'manual'];
const LEVEL_MIN = -5, LEVEL_MAX = 5;
const AUTO_DARK = 0.42;            // mean luma (0..1) below which a scene counts as dark
const AUTO_MAX_LIFT = 0.4;         // strongest lift: gamma 0.6 on a black scene
const AUTO_FOLLOW = 0.08;          // per frame: about 0.5 s at 25 fps
const SAMPLE_STEP = 61;            // every 61st luma byte for the scene's mean (odd: no column pattern)

function clampLevel(level) {
    const n = Math.round(Number(level) || 0);
    return Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, n));
}
/** Gamma and white gain of a manual level. */
function manualCurve(level) {
    const l = clampLevel(level);
    return {gamma: 1 - 0.1 * l, gain: l < 0 ? 1 + 0.04 * l : 1};
}
/** A 256-entry table: luma t (0..1 over 16..235) -> gain * t^gamma; below 16 unchanged, above 235 shifted. */
function buildLut(gamma, gain) {
    const lut = new Uint8Array(256);
    const top = 16 + 219 * gain;
    for (let v = 0; v < 256; v++) {
        if (v <= 16) { lut[v] = v; continue; }
        if (v >= 235) { lut[v] = Math.max(0, Math.min(255, Math.round(top + (v - 235)))); continue; }
        const t = (v - 16) / 219;
        lut[v] = Math.max(0, Math.min(255, Math.round(16 + 219 * gain * Math.pow(t, gamma))));
    }
    return lut;
}
/** Mean luma of a frame's Y plane (0..1 over 16..235), from a sample. */
function meanLuma(frame, ySize) {
    let sum = 0, n = 0;
    for (let i = 0; i < ySize; i += SAMPLE_STEP) { sum += frame[i]; n++; }
    return n ? Math.max(0, Math.min(1, (sum / n - 16) / 219)) : 0.5;
}
/** The gamma the automatic mode aims for at a scene's mean luma. */
function autoGamma(mean) {
    if (mean >= AUTO_DARK) return 1;
    return 1 - AUTO_MAX_LIFT * (AUTO_DARK - mean) / AUTO_DARK;
}

class Picture {
    constructor() {
        this.mode = 'original'; this.level = 0;
        this.lut = null; this.lutGamma = 1; this.lutGain = 1;
        this.autoNow = 1;
    }
    /** mode: 'original' | 'auto' | 'manual'; level: -5..5 (manual). */
    set(mode, level) {
        this.mode = MODES.indexOf(mode) >= 0 ? mode : 'original';
        this.level = clampLevel(level);
        if (this.mode === 'manual') { const c = manualCurve(this.level); this._use(c.gamma, c.gain); }
        else if (this.mode === 'auto') this._use(this.autoNow, 1);
        else this.lut = null;
    }
    /** Whether frames are changed at all. */
    get active() { return this.mode === 'auto' || (this.mode === 'manual' && this.level !== 0); }
    _use(gamma, gain) {
        if (this.lut && Math.abs(gamma - this.lutGamma) < 0.005 && gain === this.lutGain) return;
        this.lut = buildLut(gamma, gain); this.lutGamma = gamma; this.lutGain = gain;
    }
    /** Changes the luma plane (the first ySize bytes) of an I420 frame in place. */
    apply(frame, ySize) {
        if (!this.active) return;
        if (this.mode === 'auto') {
            this.autoNow += (autoGamma(meanLuma(frame, ySize)) - this.autoNow) * AUTO_FOLLOW;
            this._use(this.autoNow, 1);
            if (this.lutGamma > 0.995) return;          // a bright scene: nothing to do
        }
        const lut = this.lut, n = Math.min(ySize, frame.length);
        for (let i = 0; i < n; i++) frame[i] = lut[frame[i]];
    }
    /** Short text for the player: Original, Auto, or the manual level (+2, -1, 0). */
    label() {
        if (this.mode === 'original') return 'Original';
        if (this.mode === 'auto') return 'Auto';
        return (this.level > 0 ? '+' : '') + this.level;
    }
}

module.exports = { Picture, MODES, LEVEL_MIN, LEVEL_MAX, buildLut, manualCurve, autoGamma, meanLuma, clampLevel };
