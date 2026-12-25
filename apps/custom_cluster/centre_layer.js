'use strict';
/**
 * The centre animation on the KOMBI (0.9.0): one effect layer that draws
 * frame N of the sprite atlas (centre_media.js) through its palette, with a
 * soft glow in the instrument colour behind it.
 *
 *   assets: atlas (r8, palette indices, nearest), palette (rgba8 256 x 1)
 *   uniforms: u_frame (sent only when the frame changes), u_grid, u_fit, u_glow, u_alpha
 *
 * The picture is fitted into the centre box keeping its aspect ratio,
 * standing on the bottom edge (a figure stands, a landscape is centred).
 * Playing is decided by the caller each tick: parked = play; driving =
 * freeze on the current frame (default), keep playing or hide the picture.
 */
const { frameAt } = require('./centre_media.js');
const RPM_TAU_MS = 110;   // same easing as the needles (gauge_motion.js)
const IDLE_RPM = 900, AUTO_SHARE = 0.8;
/**
 * 0.9.2: engine speed at which the last frame (100 %) is reached, setting centreFullRpm:
 * a fixed value, or 'auto' = 80 % of the usable range, i.e. of the speed where the red
 * zone of the selected rev-counter scale starts (diesel 3600, petrol 5200, high 5760).
 */
function fullRpm(choice, scale) {
    const n = Number(choice);
    if (Number.isFinite(n) && n >= 1000 && n <= 9000) return n;
    return Math.round(((scale && (scale.red || scale.max)) || 4500) * AUTO_SHARE);
}
/** Engine speed -> 0..1 for the frame: idle (900 rpm) = first frame, fullRpm() and above = last. */
function rpmFraction(rpm, scale, choice) {
    if (typeof rpm !== 'number' || !Number.isFinite(rpm) || rpm < 0) return null;
    return Math.max(0, Math.min(1, (rpm - IDLE_RPM) / Math.max(100, fullRpm(choice, scale) - IDLE_RPM)));
}

const FS = `#version 100
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform sampler2D u_atlas;
uniform sampler2D u_pal;
uniform float u_frame;
uniform vec4 u_grid;
uniform vec4 u_fit;
uniform vec4 u_glow;
uniform float u_alpha;
void main(){
  vec2 q=(v_uv-u_fit.xy)/u_fit.zw;
  vec4 pic=vec4(0.0);
  if(q.x>=0.0&&q.x<1.0&&q.y>=0.0&&q.y<1.0){
    float f=floor(u_frame+0.5);
    float row=floor((f+0.5)/u_grid.x);
    float col=f-row*u_grid.x;
    vec2 uv=(vec2(col,row)+q)*u_grid.zw;
    float idx=floor(texture2D(u_atlas,uv).r*255.0+0.5);
    if(idx>0.5) pic=texture2D(u_pal,vec2((idx+0.5)/256.0,0.5));
  }
  pic.a*=u_alpha;
  vec2 c=(v_uv-vec2(u_fit.x+u_fit.z*0.5,u_fit.y+u_fit.w*0.58))*vec2(1.25,1.0);
  float g=u_glow.a*exp(-dot(c,c)*9.0);
  vec3 rgb=mix(u_glow.rgb,pic.rgb,pic.a);
  gl_FragColor=vec4(rgb,max(pic.a,g));
}`;

/** Where the picture goes inside the layer rect, in layer uv: [x, y, w, h]. */
function fitRect(box, atlas) {
    const maxW = Math.min(box.picW || box.w, box.w), maxH = Math.min(box.picH || box.h, box.h);
    const s = Math.min(maxW / atlas.width, maxH / atlas.height);
    const w = atlas.width * s, h = atlas.height * s;
    const x = (box.w - w) / 2, y = box.h - h;           // bottom-centred
    const r = (n) => Math.round(n * 100000) / 100000;
    return [r(x / box.w), r(y / box.h), r(w / box.w), r(h / box.h)];
}

class CentreLayer {
    /**
     * cr: ClusterRender; target; box {x,y,w,h,picW,picH}; media: CentreMedia cache entry
     * ({atlas, name}); track(ref) for every layer/asset (released with the layout).
     */
    constructor(cr, target, box, entry, accent, opts, track, z) {
        opts = opts || {};
        this.cr = cr;
        this.entry = entry;
        const a = entry.atlas;
        this.atlas = a;
        this.start = 0;
        this.frame = 0;
        this.playedAt = 0;      // ms of animation time already shown (for freeze/resume)
        this.lastTick = 0;
        this.alpha = 1;
        this.glow = opts.glow !== false;
        this.refs = [];
        const own = (ref, what) => { if (!ref) throw Error('centre ' + what + ' refused'); this.refs.push(ref); if (track) track(ref, what); return ref; };
        this.atlasRef = own(cr.asset({ target, format: 'r8', w: a.atlasW, h: a.atlasH, sampling: 'nearest' }), 'atlas');
        if (!cr.pixels(this.atlasRef, null, a.indices)) throw Error('centre atlas pixels refused');
        this.palRef = own(cr.asset({ target, format: 'rgba8', w: 256, h: 1, sampling: 'nearest' }), 'palette');
        if (!cr.pixels(this.palRef, null, a.palette)) throw Error('centre palette pixels refused');
        this.ref = own(cr.effect({ target, klass: 'overlay', z: z || 1, contend: false, guide_hold: false, visible: false,
            x: box.x, y: box.y, w: box.w, h: box.h, fs: FS }), 'layer');
        cr.bind(this.ref, 'u_atlas', this.atlasRef);
        cr.bind(this.ref, 'u_pal', this.palRef);
        cr.uniform(this.ref, 'u_grid', [a.cols, a.rows, Math.round(a.width / a.atlasW * 1e6) / 1e6, Math.round(a.height / a.atlasH * 1e6) / 1e6]);
        cr.uniform(this.ref, 'u_fit', fitRect(box, a));
        cr.uniform(this.ref, 'u_frame', [0]);
        cr.uniform(this.ref, 'u_alpha', [1]);
        this.setColor(accent);
    }
    /** Layer refs first (the caller makes it visible), assets last. */
    layerRef() { return this.ref; }
    setColor(accent) {
        const c = accent || [1, 0.2, 0.2, 1];
        this.cr.uniform(this.ref, 'u_glow', [c[0], c[1], c[2], this.glow ? 0.55 : 0]);
    }
    /**
     * mode: 'play' | 'freeze' | 'hide'. rpmFraction (0..1 or null): 0.9.1, the frame
     * follows the engine speed (first frame at idle, last at fullRpm()), eased like
     * the needles; null plays the GIF by its own timing. Sends u_frame only when the
     * frame changes. Returns the frame shown.
     */
    tick(now, mode, rpmFraction) {
        const dt = this.lastTick ? Math.max(0, Math.min(1000, now - this.lastTick)) : 0;
        this.lastTick = now;
        const alpha = mode === 'hide' ? 0 : 1;
        if (alpha !== this.alpha) { this.alpha = alpha; this.cr.uniform(this.ref, 'u_alpha', [alpha]); }
        let f;
        if (typeof rpmFraction === 'number' && Number.isFinite(rpmFraction)) {
            const target = Math.max(0, Math.min(1, rpmFraction));
            if (this.rpmShown === undefined) this.rpmShown = target;
            if (mode === 'play') this.rpmShown += (target - this.rpmShown) * (1 - Math.exp(-dt / RPM_TAU_MS));
            f = Math.round(this.rpmShown * (this.atlas.frames - 1));
        } else {
            if (mode === 'play') this.playedAt += dt;
            f = frameAt(this.atlas.delays, this.playedAt);
        }
        if (f !== this.frame) { this.frame = f; this.cr.uniform(this.ref, 'u_frame', [f]); }
        return f;
    }
}

module.exports = { CentreLayer, fitRect, FS, rpmFraction, fullRpm };
