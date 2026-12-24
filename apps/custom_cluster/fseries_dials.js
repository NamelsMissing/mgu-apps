'use strict';
/**
 * Layout "Round dials + centre animation" (0.9.0), after the owner's
 * reference video: an F-series-style cluster with two large round dials, the
 * sector up to the needle lit in the instrument colour (red in Sport), the
 * digital speed in the speedometer, gear and driving mode in the rev counter,
 * a small fuel gauge far left, a small oil-temperature gauge far right, and
 * an animated picture between the dials (centre_layer.js).
 * Original artwork drawn here; no BMW images, logos or fonts.
 *
 * Layers (all built hidden, released together like every other layout):
 *   backdrop (layout_panels.buildBackdrop, centre closed)       1
 *   per dial: face image, needle+sector effect, readout image   6
 *   per small gauge: one image (face and needle, repainted
 *   only when the shown value changes)                          2
 * The centre animation adds one effect layer (+ 2 assets).
 * Bottom strip (y >= 600) stays BMW's: range, time, outside temperature,
 * gear and Check Control remain visible, as in the video.
 */
const FACE_TEX = 400, FACE_DRAW = 480, R_TEX = 196;
const A0 = -135, A1 = 135;
const READ_W = 220, READ_H = 120, READ_DRAW_W = 264, READ_DRAW_H = 144;
const SMALL_TEX = 176;
const DIALS = [
    { key: 'speed', cx: 470, cy: 322, max: 260, unit: 'km/h' },
    { key: 'rpm', cx: 1450, cy: 322, max: 5000, unit: '1/min x1000' },
];
const SMALL = [
    { key: 'fuel', cx: 122, cy: 396 },
    { key: 'oil', cx: 1798, cy: 396 },
];
// The picture sits between the dials; its layer is wider so the glow reaches under them.
const CENTRE = { x: 620, y: 52, w: 680, h: 544, picW: 520, picH: 540 };
const NEEDLE_RGB = [1.0, 0.27, 0.12];
const MODE_TEXT = { sport: 'SPORT', comfort: 'COMFORT', eco: 'ECO PRO', adaptive: 'ADAPTIVE' };

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const valid = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const glsl = (n) => { const s = (Math.round(n * 100000) / 100000).toString(); return s.indexOf('.') < 0 && s.indexOf('e') < 0 ? s + '.0' : s; };
const rad = (d) => d * Math.PI / 180;

/** The dials with the rev-counter scale for this engine ({max, red} from rpm_scale.js). */
function dialsFor(rpm) {
    return DIALS.map((d) => d.key === 'rpm' ? Object.assign({}, d, { max: rpm && rpm.max || d.max, red: rpm && rpm.red || 4500 }) : Object.assign({}, d));
}
function fraction(dial, data) {
    const v = data[dial.key];
    if (!valid(v)) throw Error('Invalid live ' + dial.key);
    return clamp(v / dial.max, 0, 1);
}

/** Needle and lit sector up to it; one atan, no loops (cheap for the KOMBI GPU). */
function needleShader(dial) {
    const red = dial.key === 'rpm' ? clamp((dial.red || dial.max) / dial.max, 0, 1) : 2.0;
    return `#version 100
precision mediump float;
varying vec2 v_uv;
uniform float u_fraction;
uniform vec4 u_color;
void main(){
  vec2 p=v_uv-vec2(0.5);
  float r=length(p);
  float ang=degrees(atan(p.x,-p.y));
  float span=${glsl(A1 - A0)};
  float t=(ang-(${glsl(A0)}))/span;
  float f=clamp(u_fraction,0.0,1.0);
  float inScale=step(0.0,t)*step(t,1.0);
  float lit=inScale*step(t,f)*step(0.003,f);
  float band=(1.0-smoothstep(0.004,0.008,abs(r-0.392)))*lit;
  float sector=lit*smoothstep(0.08,0.39,r)*(1.0-smoothstep(0.388,0.398,r))*0.30;
  float redz=inScale*step(${glsl(red)},t)*(1.0-smoothstep(0.004,0.007,abs(r-0.418)));
  float a=radians(${glsl(A0)}+span*f);
  vec2 axis=vec2(sin(a),-cos(a));
  float along=dot(p,axis);
  float side=abs(p.x*axis.y-p.y*axis.x);
  float needle=(1.0-smoothstep(0.0045,0.0085,side*(1.0+along*2.0)))*smoothstep(-0.05,-0.03,along)*(1.0-smoothstep(0.385,0.4,along));
  float cap=1.0-smoothstep(0.042,0.048,r);
  float capRim=(1.0-smoothstep(0.003,0.006,abs(r-0.046)));
  vec3 col=u_color.rgb*max(band,sector*1.4);
  col=mix(col,vec3(0.84,0.12,0.12),redz);
  col=mix(col,vec3(${glsl(NEEDLE_RGB[0])},${glsl(NEEDLE_RGB[1])},${glsl(NEEDLE_RGB[2])}),needle);
  col=mix(col,vec3(0.10,0.11,0.12),cap);
  col=mix(col,vec3(0.62,0.65,0.68),capRim);
  float alpha=max(max(band,sector),max(redz,max(needle,max(cap,capRim))));
  gl_FragColor=vec4(col,alpha*u_color.a);
}`;
}

function label(dial, v) { return dial.key === 'speed' ? String(Math.round(v)) : String(Math.round(v / 1000)); }

/** Dial face in texture units (400) on any vector surface (Canvas or Recorder via layout_panels.scaled). */
function paintFace(cv, dial, accent) {
    const c = FACE_TEX / 2, white = '#eef2f6', dim = '#8a96a3';
    // Chrome rim and dark face, lit faintly in the instrument colour from inside.
    cv.circle(c, c, R_TEX, '#2a3038');
    cv.arc(c, c, R_TEX - 9, R_TEX, 0, 360, '#c7d0d9');
    cv.arc(c, c, R_TEX - 13, R_TEX - 9, 0, 360, '#59626c');
    cv.circle(c, c, R_TEX - 13, '#06080b');
    for (let i = 0; i < 6; i++) cv.circle(c, c, 150 - i * 22, accent + '0c');
    cv.arc(c, c, 156, 159, A0, A1, '#3b444e');
    const step = dial.key === 'speed' ? 10 : 250, major = dial.key === 'speed' ? 20 : 1000;
    for (let v = 0; v <= dial.max + 0.01; v += step) {
        const a = rad(A0 + (A1 - A0) * v / dial.max), sx = Math.sin(a), sy = -Math.cos(a);
        const big = Math.abs(v % major) < 0.01, mid = dial.key === 'rpm' && Math.abs(v % 500) < 0.01;
        const inner = big ? 140 : mid ? 147 : 151;
        const hot = dial.key === 'rpm' && v >= (dial.red || dial.max + 1);
        cv.line(c + sx * inner, c + sy * inner, c + sx * 158, c + sy * 158, big ? 3.2 : 1.6, hot ? '#e0302a' : big ? white : dim);
        if (big) cv.text(label(dial, v), c + sx * 118, c + sy * 118 + 8, dial.key === 'speed' ? 22 : 30,
            hot ? '#ff5a4a' : white, { align: 'center', font: 'num', literal: true });
    }
    if (dial.key === 'rpm') cv.text(dial.unit, c, 132, 15, dim, { align: 'center', literal: true });
}
function face(dial, accentHex, Canvas) {
    const cv = new Canvas(FACE_TEX, FACE_TEX).clear([0, 0, 0, 0]);
    paintFace(cv, dial, accentHex);
    return cv;
}
function gearText(data) { return require('./layout_panels.js').gearText(data); }
/** Changing part of a dial, in readout units (220 x 120). */
function paintReadout(cv, dial, data, accentHex) {
    if (dial.key === 'speed') {
        const v = valid(data.speed) ? String(Math.round(data.speed)) : '--';
        cv.text(v, 110, 66, 62, '#f4f7fa', { align: 'center', font: 'num', literal: true });
        cv.text(dial.unit, 110, 98, 18, '#aab6c2', { align: 'center', literal: true });
        return;
    }
    const g = gearText(data);
    cv.text(g, 110, 64, 58, g === '--' ? '#6d7b89' : '#f4f7fa', { align: 'center', font: 'bold', literal: true });
    const mode = MODE_TEXT[data.driveMode] || '';
    if (mode) cv.text(mode, 110, 100, 18, accentHex, { align: 'center', font: 'bold', spacing: 1.5, literal: true });
}
function readout(dial, data, accentHex, Canvas) {
    const cv = new Canvas(READ_W, READ_H).clear([0, 0, 0, 0]);
    paintReadout(cv, dial, data, accentHex);
    return cv;
}
function readoutKey(dial, data) {
    return dial.key === 'speed' ? (valid(data.speed) ? Math.round(data.speed) : '--') : gearText(data) + ':' + (data.driveMode || '');
}

/** Small side gauge: fuel (litres of the tank size) or, without a fuel signal, coolant; oil on the right. */
function smallValue(g, data, opts) {
    if (g.key === 'fuel') {
        const tank = Number(opts && opts.tankLitres) > 0 ? Number(opts.tankLitres) : 59;
        if (valid(data.fuelL)) return { label: 'FUEL', text: Math.round(data.fuelL) + ' l', f: clamp(data.fuelL / tank, 0, 1), low: data.fuelL / tank < 0.12, ends: ['E', 'F'] };
        if (typeof data.coolant === 'number' && Number.isFinite(data.coolant))
            return { label: 'H2O', text: Math.round(data.coolant) + '\u00b0C', f: clamp((data.coolant - 50) / 80, 0, 1), low: data.coolant > 118, ends: ['50', '130'] };
        return { label: 'FUEL', text: '--', f: 0, low: false, ends: ['E', 'F'], none: true };
    }
    if (typeof data.oil === 'number' && Number.isFinite(data.oil))
        return { label: 'OIL', text: Math.round(data.oil) + '\u00b0C', f: clamp((data.oil - 50) / 100, 0, 1), low: data.oil > 140, ends: ['50', '150'] };
    return { label: 'OIL', text: '--', f: 0, low: false, ends: ['50', '150'], none: true };
}
function smallKey(g, data, opts, accentHex) {
    const s = smallValue(g, data, opts);
    return [s.label, s.text, Math.round(s.f * 60), accentHex].join(':');
}
/** Small gauge in its own units (176): arc open at the bottom, needle, label and value. */
function paintSmall(cv, g, data, opts, accentHex) {
    const s = smallValue(g, data, opts), c = SMALL_TEX / 2, r = 80, a0 = -120, a1 = 120;
    cv.circle(c, c, r + 4, '#2a3038');
    cv.arc(c, c, r, r + 4, 0, 360, '#aeb8c2');
    cv.circle(c, c, r, '#06080b');
    cv.arc(c, c, r - 14, r - 11, a0, a1, '#3b444e');
    if (s.f > 0.005) cv.arc(c, c, r - 15, r - 10, a0, a0 + (a1 - a0) * s.f, s.low ? '#ff6a3a' : accentHex);
    for (let i = 0; i <= 4; i++) {
        const a = rad(a0 + (a1 - a0) * i / 4), sx = Math.sin(a), sy = -Math.cos(a);
        cv.line(c + sx * (r - 24), c + sy * (r - 24), c + sx * (r - 16), c + sy * (r - 16), i % 2 ? 1.6 : 2.6, '#dfe6ee');
    }
    const e0 = rad(a0), e1 = rad(a1);
    cv.text(s.ends[0], c + Math.sin(e0) * (r - 36), c - Math.cos(e0) * (r - 36) + 5, 14, '#9aa6b2', { align: 'center', literal: true });
    cv.text(s.ends[1], c + Math.sin(e1) * (r - 36), c - Math.cos(e1) * (r - 36) + 5, 14, '#9aa6b2', { align: 'center', literal: true });
    if (!s.none) {
        const a = rad(a0 + (a1 - a0) * s.f), sx = Math.sin(a), sy = -Math.cos(a);
        cv.line(c - sx * 8, c - sy * 8, c + sx * (r - 14), c + sy * (r - 14), 3.4, '#ff4520');
    }
    cv.circle(c, c, 8, '#1a1d21');
    cv.text(s.label, c, c + 34, 15, '#9aa6b2', { align: 'center', font: 'bold', spacing: 1.2, literal: true });
    cv.text(s.text, c, c + 56, 19, s.none ? '#6d7b89' : s.low ? '#ff6a3a' : '#eef2f6', { align: 'center', font: 'num', literal: true });
}
function small(g, data, opts, accentHex, Canvas) {
    const cv = new Canvas(SMALL_TEX, SMALL_TEX).clear([0, 0, 0, 0]);
    paintSmall(cv, g, data, opts, accentHex);
    return cv;
}

/**
 * Builds the layout (all layers hidden; the caller makes them visible).
 * options: coverOriginal, centreView, tankLitres; rpm: {max, red}; track(ref) per layer.
 */
function buildFSeries(cr, target, data, options, accent, accentHex, track, CanvasOverride, motion, rpm) {
    const Canvas = CanvasOverride || require('./kit/canvas').Canvas;
    const common = { target, klass: 'overlay', contend: false, guide_hold: false, visible: false };
    const parts = { dials: [], small: [], backdrop: 0, Canvas, options, motion: motion || null, color: accentHex };
    // The centre stays closed under the animation; the map window would show BMW's own graphics.
    if (options.coverOriginal !== false)
        parts.backdrop = require('./layout_panels.js').buildBackdrop(cr, target,
            Object.assign({}, options, { centreView: options.centreView === 'map' ? 'map' : 'closed' }), accent, track);
    dialsFor(rpm).forEach((dial, i) => {
        const x = dial.cx - FACE_DRAW / 2, y = dial.cy - FACE_DRAW / 2, z = 2 + i * 4;
        const faceRef = cr.image(Object.assign({}, common, { x, y, w: FACE_DRAW, h: FACE_DRAW, z, iw: FACE_TEX, ih: FACE_TEX, sampling: 'bilinear' }));
        if (!faceRef) throw Error('round dial ' + dial.key + ' face refused');
        track(faceRef);
        if (!cr.pixels(faceRef, null, Buffer.from(face(dial, accentHex, Canvas).d))) throw Error('round dial face pixels refused');
        const needle = cr.effect(Object.assign({}, common, { x, y, w: FACE_DRAW, h: FACE_DRAW, z: z + 1, fs: needleShader(dial) }));
        if (!needle) throw Error('round dial ' + dial.key + ' needle refused');
        track(needle);
        const f = fraction(dial, data);
        cr.uniform(needle, 'u_color', accent);
        cr.uniform(needle, 'u_fraction', [f]);
        if (motion) motion.add(needle, f);
        const rx = dial.cx - READ_DRAW_W / 2, ry = dial.cy + 18;
        const read = cr.image(Object.assign({}, common, { x: rx, y: ry, w: READ_DRAW_W, h: READ_DRAW_H, z: z + 2, iw: READ_W, ih: READ_H, sampling: 'bilinear' }));
        if (!read) throw Error('round dial ' + dial.key + ' readout refused');
        track(read);
        if (!cr.pixels(read, null, Buffer.from(readout(dial, data, accentHex, Canvas).d))) throw Error('round dial readout pixels refused');
        parts.dials.push({ dial, face: faceRef, needle, read, last: f, key: readoutKey(dial, data) });
    });
    SMALL.forEach((g, i) => {
        const ref = cr.image(Object.assign({}, common, { x: g.cx - SMALL_TEX / 2, y: g.cy - SMALL_TEX / 2, w: SMALL_TEX, h: SMALL_TEX,
            z: 12 + i, iw: SMALL_TEX, ih: SMALL_TEX }));
        if (!ref) throw Error('small gauge ' + g.key + ' refused');
        track(ref);
        if (!cr.pixels(ref, null, Buffer.from(small(g, data, options, accentHex, Canvas).d))) throw Error('small gauge pixels refused');
        parts.small.push({ g, ref, key: smallKey(g, data, options, accentHex) });
    });
    return parts;
}

function updateFSeries(cr, parts, data, accent, accentHex) {
    const recolor = accentHex !== parts.color;
    parts.dials.forEach((p) => {
        const f = fraction(p.dial, data);
        if (Math.abs(f - p.last) > 0.0001) {
            if (parts.motion) parts.motion.setTarget(p.needle, f);
            else cr.uniform(p.needle, 'u_fraction', [f]);
            p.last = f;
        }
        const k = readoutKey(p.dial, data);
        if (k !== p.key || recolor) {
            if (!cr.pixels(p.read, null, Buffer.from(readout(p.dial, data, accentHex, parts.Canvas).d))) throw Error('round dial readout update refused');
            p.key = k;
        }
        if (recolor) {
            if (!cr.pixels(p.face, null, Buffer.from(face(p.dial, accentHex, parts.Canvas).d))) throw Error('round dial face update refused');
            cr.uniform(p.needle, 'u_color', accent);
        }
    });
    parts.small.forEach((s) => {
        const k = smallKey(s.g, data, parts.options, accentHex);
        if (k === s.key) return;
        if (!cr.pixels(s.ref, null, Buffer.from(small(s.g, data, parts.options, accentHex, parts.Canvas).d))) throw Error('small gauge update refused');
        s.key = k;
    });
    if (recolor && parts.backdrop) cr.uniform(parts.backdrop, 'u_accent', require('./layout_panels.js').edgeColor(accent));
    parts.color = accentHex;
}

/** Dial outlines in panel pixels (start-up intro, unused while the intro is off). */
function outlines() {
    return DIALS.map((d) => {
        const pts = [], r = FACE_DRAW / 2 * 0.8;
        for (let i = 0; i <= 28; i++) { const a = rad(A0 + (A1 - A0) * i / 28); pts.push([d.cx + Math.sin(a) * r, d.cy - Math.cos(a) * r]); }
        return pts;
    });
}

module.exports = { DIALS, SMALL, CENTRE, FACE_TEX, FACE_DRAW, READ_W, READ_H, READ_DRAW_W, READ_DRAW_H, SMALL_TEX, A0, A1, MODE_TEXT,
    dialsFor, fraction, needleShader, paintFace, paintReadout, paintSmall, smallValue, face, readout, small,
    buildFSeries, updateFSeries, outlines };
