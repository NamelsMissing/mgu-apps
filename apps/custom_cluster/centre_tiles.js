'use strict';
/**
 * Full-resolution centre animation on the KOMBI (0.10.0). Same interface as
 * CentreLayer (centre_layer.js, the fallback for an old cluster-render).
 *
 * One effect layer. For each pixel: which tile of frame N is here (index
 * texture), then that tile's pixel from an ETC2 atlas or the lossless page. All
 * textures are uploaded once; while the engine speed changes one vec4 is sent
 * (frame, next frame, mix, visibility) and nothing at a steady speed.
 *
 * Neighbouring frames are mixed premultiplied, AFTER decoding (never palette
 * numbers), and only when the picture moves at most BLEND_MAX_MOVE pixels per
 * frame: then the mix looks like a step in between. Larger steps would show
 * double contours, so there the nearest frame is drawn.
 */
const { RpmFollower } = require('./centre_motion.js');
const BLEND_MAX_MOVE = 2.5;

const num = (n) => { const s = String(Math.round(n * 1e9) / 1e9); return /[.e]/.test(s) ? s : s + '.0'; };
const vec2 = (a, b) => 'vec2(' + num(a) + ',' + num(b) + ')';

/** The picture inside the layer, in KOMBI pixels: centred, standing on the bottom edge. */
function place(box, m) { return { x: Math.floor((box.w - m.showW) / 2), y: box.h - m.showH, w: m.showW, h: m.showH }; }

function shader(box, m) {
    const p = place(box, m), exact = m.showW === m.width && m.showH === m.height, n = m.pages.length + (m.exact ? 1 : 0);
    const sizes = m.pages.concat(m.exact ? [m.exact] : []);
    const fetch = sizes.map((s, i) => (i < n - 1 ? '  if(e.z<' + num(i + 1.5) + ')' : ' ') + ' return texture2D(u_p' + i + ',t*' + vec2(1 / s[0], 1 / s[1]) + ');').join('\n');
    // Pixel for pixel: the middle of the stored pixel. Otherwise scaled by the GPU's filter; pixel art with hard steps.
    const map = exact ? 'floor(p)+0.5' : m.sharp ?
        'floor(p*k+0.5)+clamp((p*k-floor(p*k+0.5))/k,-0.5,0.5)' : 'p*k';
    return `#version 100
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform sampler2D u_index;
${sizes.map((s, i) => 'uniform sampler2D u_p' + i + ';').join('\n')}
uniform vec4 u_sel;
uniform vec4 u_glow;
vec4 frame(float f,vec2 q){
  vec2 tile=floor(q*${num(1 / m.tile)});
  float row=floor((f+0.5)*${num(1 / m.per)});
  vec2 cell=vec2(f-row*${num(m.per)},row)*${vec2(m.cols, m.rows)}+tile+0.5;
  vec4 e=floor(texture2D(u_index,cell*${vec2(1 / m.indexW, 1 / m.indexH)})*255.0+0.5);
  if(e.z<0.5) return vec4(0.0);
  vec2 t=e.xy*${num(m.size)}+${num(m.gutter)}+q-tile*${num(m.tile)};
${fetch}
}
void main(){
  vec2 s=v_uv*${vec2(box.w, box.h)},p=s-${vec2(p.x, p.y)};
  vec4 c=vec4(0.0);
  if(p.x>0.0&&p.y>0.0&&p.x<${num(p.w)}&&p.y<${num(p.h)}&&u_sel.w>0.0){
    ${exact ? '' : 'vec2 k=' + vec2(m.width / p.w, m.height / p.h) + ';'}
    vec2 q=min(${map},${vec2(m.width - 0.01, m.height - 0.01)});
    c=frame(u_sel.x,q);
    c.rgb*=c.a;
    if(u_sel.z>0.004){
      vec4 d=frame(u_sel.y,q);
      d.rgb*=d.a;
      c=mix(c,d,u_sel.z);
    }
    c*=u_sel.w;
  }
  vec2 g=(v_uv-${vec2((p.x + p.w / 2) / box.w, (p.y + p.h * 0.58) / box.h)})*vec2(1.25,1.0);
  float glow=u_glow.a*exp(-dot(g,g)*9.0)*(1.0-c.a);
  float a=c.a+glow;
  gl_FragColor=vec4((c.rgb+u_glow.rgb*glow)/max(a,0.001),a);
}`;
}

class TileLayer {
    constructor(cr, target, box, entry, accent, opts, track, z) {
        opts = opts || {};
        const m = entry.meta, b = entry.buffers;
        this.cr = cr; this.entry = entry; this.meta = m;
        this.atlas = { frames: m.frames, width: m.width, height: m.height };
        this.refs = []; this.glow = opts.glow !== false; this.blend = opts.blend || 'auto';
        this.follower = new RpmFollower(m.frames);
        this.frame = 0; this.pos = 0; this.playedAt = 0; this.lastTick = 0; this.sent = ''; this.sends = []; this.total = m.delays.reduce((x, y) => x + y, 0);
        this.ends = []; m.delays.reduce((x, y) => { this.ends.push(x + y); return x + y; }, 0);
        const own = (ref, what) => { if (!ref) throw Error('centre ' + what + ' refused'); this.refs.push(ref); if (track) track(ref, what); return ref; };
        const filter = m.showW === m.width && m.showH === m.height ? 'nearest' : 'bilinear', tex = [];
        const add = (name, format, w, h, sampling, px) => {
            const ref = own(cr.asset({ target, format, w, h, sampling }), name);
            if (!cr.pixels(ref, null, px)) throw Error('centre ' + name + ' pixels refused');
            tex.push([name, ref]);
        };
        add('index', 'rgba8', m.indexW, m.indexH, 'nearest', b.index);
        m.pages.forEach((s, i) => add('p' + i, 'etc2rgba', s[0], s[1], filter, b.pages[i]));
        if (m.exact) add('p' + m.pages.length, 'rgba8', m.exact[0], m.exact[1], filter, b.exact);
        this.ref = own(cr.effect({ target, klass: 'overlay', z: z || 1, contend: false, guide_hold: false, visible: false,
            x: box.x, y: box.y, w: box.w, h: box.h, fs: shader(box, m) }), 'layer');
        tex.forEach((t) => cr.bind(this.ref, 'u_' + t[0], t[1]));
        this.setColor(accent);
        this.send(0, 0, 0, 1, 0);
    }
    layerRef() { return this.ref; }
    setColor(accent) { const c = accent || [1, 0.2, 0.2, 1]; this.cr.uniform(this.ref, 'u_glow', [c[0], c[1], c[2], this.glow ? 0.55 : 0]); }
    blending() { return this.blend === 'on' || (this.blend !== 'off' && this.meta.move <= BLEND_MAX_MOVE); }
    send(a, b, mix, alpha, now) {
        const v = [a, b, Math.round(mix * 200) / 200, alpha], key = v.join();
        if (key === this.sent) return;
        this.sent = key; this.cr.uniform(this.ref, 'u_sel', v);
        this.sends.push(now); if (this.sends.length > 130) this.sends.shift();
    }
    /** Changes sent to the renderer within the last second. */
    rate(now) { let n = 0; for (let i = this.sends.length - 1; i >= 0 && now - this.sends[i] < 1000; i--) n++; return n; }
    /**
     * mode 'play' | 'freeze' | 'hide'; fraction 0..1 of the engine speed range or null
     * for the file's own timing; opts { tau, band }. Returns the frame shown.
     */
    tick(now, mode, fraction, opts) {
        const dt = this.lastTick ? Math.max(0, Math.min(1000, now - this.lastTick)) : 0, last = this.meta.frames - 1, alpha = mode === 'hide' ? 0 : 1;
        this.lastTick = now;
        let mix = 0, a;
        if (typeof fraction === 'number' && Number.isFinite(fraction)) {
            if (mode === 'play') this.pos = this.follower.step(now, fraction, opts && opts.tau || 60, opts && opts.band || 0);
            else this.follower.at = now;
            if (this.blending()) { a = Math.min(last, Math.floor(this.pos)); mix = this.pos - a; if (mix > 0.995) { a++; mix = 0; } } else a = Math.round(this.pos);
        } else {
            if (mode === 'play') this.playedAt = this.total ? (this.playedAt + dt) % this.total : 0;
            let lo = 0, hi = last;
            while (lo < hi) { const c = (lo + hi) >> 1; if (this.playedAt < this.ends[c]) hi = c; else lo = c + 1; }
            a = this.pos = lo;
        }
        this.frame = mix > 0.5 ? a + 1 : a;
        this.send(a, mix ? Math.min(last, a + 1) : a, mix, alpha, now);
        return this.frame;
    }
}
module.exports = { TileLayer, shader, place, BLEND_MAX_MOVE };
