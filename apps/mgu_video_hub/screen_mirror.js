'use strict';

// Cluster and HUD mirror: the picture the player shows on the central display
// also goes to the instrument cluster's middle (cluster-render target "map",
// 1088 x 480) and/or the head-up display (target "hud", 800 x 480), as video
// layers of the installed cluster-render service (robertnisipeanu/idrive-apps,
// PROTOCOL.md "Frames"). Nothing here decodes: every frame the player hands to
// its own renderer is repacked once into the service's 4:2:0 atlas.
//
// Parked only, like the player itself: main.js shows the mirror only while
// playback is allowed, and drops every layer the moment it is not, so the
// stock cluster and HUD content come straight back.
// fps: the most an output takes (0.5.0: the cluster follows the video up to 30 fps, it had 15 fixed and lost
// frames to timing jitter; the HUD up to 15).
const OUTPUTS = {
    cluster: {target:'map', label:'Cluster', fps:30, z:900},
    hud: {target:'hud', label:'HUD', fps:15, z:900},
};
// Handover with the other apps on the same target (a map app such as Waze on Cluster, Cluster Lyrics):
// cluster-render stacks every client's layers by class and z. Cluster Lyrics draws an exclusive 'overlay',
// which hid a 'content' video below it. The video is an exclusive overlay near the top of its class
// instead: while it is drawn, the layers below are 'suspended' (kept, not drawn); it hides nothing before
// its first frame has gone. Dropping it (Stop, moving, leaving the Player) un-suspends them, so the map
// app or the lyrics come straight back, without either app doing anything. Only 'alert' (warnings) stays above.
const LAYER = {klass:'overlay', exclusive:true, contend:true, stall_ms:6000};
const MODES = {off:[], cluster:['cluster'], hud:['hud'], both:['cluster', 'hud']};
const KEEPALIVE_MS = 2000;           // a still (paused) picture is sent again before the service's stall_ms (6 s)
const CLOSE_AFTER_MS = 8000;         // the service connection goes this long after the last layer did

/** Largest 16:9 rect inside a target of tw x th, centred, even coordinates. */
function fit(tw, th) {
    let w = tw, h = Math.round(tw * 9 / 16);
    if (h > th) { h = th; w = Math.round(th * 16 / 9); }
    w -= w % 2; h -= h % 2;
    return {x:Math.floor((tw - w) / 4) * 2, y:Math.floor((th - h) / 4) * 2, w, h};
}
/** "map:1088x480,panel:1920x720,hud:800x480" -> {map:{w,h}, ...} */
function parseTargets(text) {
    const out = {};
    String(text || '').split(',').forEach(part => {
        const m = /^\s*([a-z0-9_]+):(\d+)x(\d+)\s*$/.exec(part);
        if (m) out[m[1]] = {w:Number(m[2]), h:Number(m[3])};
    });
    return out;
}
/**
 * Planar I420 (Y, then U, then V) -> the service's atlas: Y, then U and V side by side
 * in h/2 rows of w/2 each. into: a Buffer of w*h*3/2 bytes, reused.
 */
function toAtlas(i420, w, h, into) {
    const ySize = w * h, cw = w >> 1, ch = h >> 1, cSize = cw * ch;
    const out = into && into.length === ySize + 2 * cSize ? into : Buffer.alloc(ySize + 2 * cSize);
    i420.copy(out, 0, 0, ySize);
    for (let r = 0; r < ch; r++) {
        const dst = ySize + r * w;
        i420.copy(out, dst, ySize + r * cw, ySize + r * cw + cw);
        i420.copy(out, dst + cw, ySize + cSize + r * cw, ySize + cSize + r * cw + cw);
    }
    return out;
}

class ScreenMirror {
    /**
     * opts: { log, onEvent(level, code, detail), client(appName) -> ClusterRender-like (tests),
     *         now() }
     */
    constructor(opts) {
        opts = opts || {};
        this.log = opts.log || console;
        this.onEvent = opts.onEvent || (() => {});
        this.makeClient = opts.client || (app => new (require('./cluster_render_client').ClusterRender)(app));
        this.now = opts.now || (() => Date.now());
        this.mode = 'off';
        this.active = false;           // main.js: playback allowed and the player is showing a video
        this.cr = null; this.ready = false; this.targets = {};
        this.layers = {};              // output -> {ref, vw, vh, sentAt, state, reason}
        this.byRef = {};               // ref -> output
        this.targetState = {};         // output -> {state, holder, reason}
        this.atlas = null; this.last = null; this.seq = 0;   // last: {w, h, fps, at} of the frame packed in atlas
        this.idleSince = 0; this.problem = '';
    }
    event(level, code, detail) { try { this.onEvent(level, code, detail || ''); } catch (_) {} }
    /** The outputs the setting asks for. */
    wanted() { return MODES[this.mode] || []; }
    /** Settings > Also show video on: 'off' | 'cluster' | 'hud' | 'both'. */
    configure(mode) {
        mode = MODES[mode] ? mode : 'off';
        if (mode === this.mode) return;
        this.mode = mode;
        this.event('INFO', 'mirror.mode', mode);
        Object.keys(this.layers).forEach(name => { if (this.wanted().indexOf(name) < 0) this._drop(name, 'turned off'); });
    }
    /** Whether the mirror may show anything now. False drops every layer at once. */
    setActive(on, reason) {
        on = !!on && this.wanted().length > 0;
        if (on === this.active) return;
        this.active = on;
        if (on) { this._connect(); this.idleSince = 0; }
        else { this.dropAll(reason || 'playback stopped'); this.last = null; this.atlas = null; }
    }
    // Connect without reserving a layer or sending a frame before playback.
    prepareHud() {
        this._connect();
        if (!this.active) this.idleSince = this.now();
        return !!(this.ready && this.targets.hud);
    }
    _connect() {
        if (this.cr) return;
        let cr;
        try { cr = this.cr = this.makeClient('mgu_video_hub'); }
        catch (e) { this.problem = 'cluster-render client failed: ' + e.message; this.event('ERROR', 'mirror.client_failed', e.message); return; }
        this.ready = false; this.problem = '';
        cr.on('ready', () => {
            this.ready = true;
            this.targets = parseTargets(cr.targets);
            this.event('INFO', 'mirror.connected', 'backend=' + cr.backend + ' targets=' + cr.targets);
            if (this.last) this._send(this.last.w, this.last.h, this.last.fps, true);
        });
        cr.on('disconnected', () => {
            this.ready = false;
            this.event('WARN', 'mirror.disconnected', 'cluster-render went away; reconnecting');
        });
        cr.on('layer', (ref, state, reason) => {
            const name = this.byRef[ref], l = name && this.layers[name];
            if (!l || (l.state === state && l.reason === (reason || ''))) return;
            l.state = state; l.reason = reason || '';
            this.event(state === 'error' ? 'ERROR' : 'INFO', 'mirror.layer', name + ' ' + state + (reason ? ': ' + reason : ''));
        });
        cr.on('target', (target, state, holder, reason) => {
            const name = Object.keys(OUTPUTS).find(k => OUTPUTS[k].target === target);
            if (!name) return;
            this.targetState[name] = {state, holder:holder || '', reason:reason || ''};
        });
        cr.on('refused', (op, ref, reason) => {
            const name = this.byRef[ref];
            this.problem = (name ? OUTPUTS[name].label + ': ' : '') + (reason || 'refused');
            this.event('ERROR', 'mirror.refused', op + ' ' + this.problem);
            // A refused layer is gone on the service side: forget it, it is not made again for this video.
            if (name && this.layers[name] && this.layers[name].ref === ref) {
                delete this.byRef[ref]; this.layers[name].refused = true;
            }
        });
        cr.connect();
    }
    /** The rate an output gets for a video of fps: its own, up to the output's most. */
    rate(name, fps) { return Math.min(OUTPUTS[name].fps, fps > 0 ? fps : 15); }
    _make(name, w, h, fps) {
        const out = OUTPUTS[name], size = this.targets[out.target], rate = this.rate(name, fps);
        if (!size) {
            if (!this.layers[name]) {
                this.layers[name] = {ref:0, refused:true, state:'error', reason:'no ' + out.target + ' target on this car'};
                this.event('WARN', 'mirror.no_target', out.target + ' not offered (targets=' + (this.cr && this.cr.targets) + ')');
            }
            return null;
        }
        const r = fit(size.w, size.h);
        const ref = this.cr.video(Object.assign({target:out.target, z:out.z, x:r.x, y:r.y, w:r.w, h:r.h,
            vw:w, vh:h, fps:Math.round(rate)}, LAYER));
        if (!ref) { this.layers[name] = {ref:0, refused:true, state:'error', reason:'refused by the client'}; return null; }
        this.byRef[ref] = name;
        this.layers[name] = {ref, vw:w, vh:h, rate, sentAt:0, due:0, state:'waiting', reason:'', rect:r};
        this.event('INFO', 'mirror.layer_made', name + ' ' + out.target + ' ' + r.w + 'x' + r.h + '+' + r.x + '+' + r.y + ' from ' + w + 'x' + h +
            ' at ' + Math.round(rate * 100) / 100 + ' fps');
        return this.layers[name];
    }
    _drop(name, reason) {
        const l = this.layers[name];
        if (!l) return;
        if (l.ref && this.cr) { try { this.cr.drop(l.ref); } catch (_) {} delete this.byRef[l.ref]; }
        delete this.layers[name];
        delete this.targetState[name];
        this.event('INFO', 'mirror.layer_dropped', name + (reason ? ': ' + reason : ''));
    }
    dropAll(reason) {
        Object.keys(this.layers).forEach(name => this._drop(name, reason));
        this.idleSince = this.now();
    }
    /**
     * Every frame the player shows (I420, w x h, at fps). It is packed at once: the player reuses the buffer
     * for a later frame (a paused picture is sent again from the packed copy).
     */
    frame(i420, w, h, fps) {
        if (!this.active) return;
        if (w % 4 || h % 2) return;
        this.atlas = toAtlas(i420, w, h, this.atlas);
        this.last = {w, h, fps:fps || 15, at:this.now()};
        this._send(w, h, fps || 15, false);
    }
    /** The packed frame (atlas) to every wanted output: made when missing, at the output's rate. */
    _send(w, h, fps, force) {
        if (!this.cr || !this.ready || !this.atlas) return;
        const now = this.now();
        this.wanted().forEach(name => {
            let l = this.layers[name];
            if (l && l.refused) return;
            if (l && (l.vw !== w || l.vh !== h)) { this._drop(name, 'frame size changed'); l = null; }
            else if (l && Math.abs(l.rate - this.rate(name, fps)) > 0.5) { this._drop(name, 'frame rate changed'); l = null; }
            if (!l) l = this._make(name, w, h, fps);
            if (!l) return;
            // An output that takes the video's rate gets every frame. One that takes fewer (the HUD at 15 of
            // 25) runs a schedule, so the frames it gets are spread evenly; half a frame of slack, so the
            // player's timing jitter does not cost it frames.
            const every = 1000 / l.rate, all = l.rate >= fps - 0.5;
            if (!force && !all && l.due && now < l.due - every / 2) return;
            if (this.cr.frame(l.ref, this.atlas, ++this.seq)) {
                l.sentAt = now;
                l.due = l.due && now - l.due < every ? l.due + every : now + every;
            }
        });
    }
    /** Call every UI frame: keeps a paused picture from stalling, closes an unused connection. */
    tick() {
        const now = this.now();
        if (this.active && this.last && this.atlas && now - this.last.at > KEEPALIVE_MS && this.ready) {
            this.last.at = now;
            this._send(this.last.w, this.last.h, this.last.fps, true);
        }
        if (!this.active && this.cr && !Object.keys(this.layers).length && this.idleSince && now - this.idleSince > CLOSE_AFTER_MS) {
            try { this.cr.close(); } catch (_) {}
            this.cr = null; this.ready = false; this.idleSince = 0;
        }
    }
    /** One row per wanted output for the Connection page, and a short state for the player. */
    rows() {
        return Object.keys(OUTPUTS).map(name => {
            const out = OUTPUTS[name], on = this.wanted().indexOf(name) >= 0, l = this.layers[name];
            const t = this.targetState[name];
            let state, value;
            if (!on) { state = 'off'; value = 'Off (Settings > Also show video on)'; }
            else if (!this.active) { state = 'wait'; value = 'Shows while a video plays (parked)'; }
            else if (!this.cr || !this.ready) { state = 'bad'; value = 'cluster-render is not running (comes with Waze on Cluster, Custom Cluster or Cluster Lyrics)'; }
            else if (!l) { state = 'wait'; value = 'Waiting for the first frame'; }
            else if (l.refused || l.state === 'error') { state = 'bad'; value = l.reason || this.problem || 'Refused by cluster-render'; }
            else if (l.state === 'shown') { state = 'ok'; value = 'Shown  ·  ' + l.rect.w + ' x ' + l.rect.h + ' on ' + out.target; }
            else {
                state = 'wait';
                value = (t && t.holder ? 'Slot held by ' + t.holder : l.reason || 'Waiting for the ' + out.label.toLowerCase() + ' slot') +
                    (t && t.state ? '  ·  ' + t.state : '');
            }
            return {name:out.label, key:name, state, value, on};
        });
    }
    close() {
        this.setActive(false, 'app exit');
        if (this.cr) { try { this.cr.close(); } catch (_) {} this.cr = null; }
    }
}
module.exports = { ScreenMirror, OUTPUTS, MODES, LAYER, fit, parseTargets, toAtlas };
