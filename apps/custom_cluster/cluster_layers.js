'use strict';
// One client in the existing shared cluster-render service. No binary patch,
// no second RAMSES participant and no reconfiguration of Waze on cluster.
const { ClusterRender } = require('./cluster_render_client.js');
const probeShader = require('./panel_probe_shader.js');
const { PALETTE, resolveColor, resolve6WBColor, colorHex, sixwbThemeOf, followsDriveMode, followsAmbient } = require('./cluster_colors.js');
const { GaugeMotion } = require('./gauge_motion.js');
const Intro = require('./intro_shader.js');
const Panels = require('./layout_panels.js');
const Dials = require('./sixwb_dials.js');
const FSeries = require('./fseries_dials.js');
const { CentreLayer, rpmFraction, fullRpm } = require('./centre_layer.js');
const { TileLayer } = require('./centre_tiles.js');
const { HOLD_RPM } = require('./centre_motion.js');
const { VehicleState } = require('./vehicle_state.js');
const INTRO_LAB = false;   // see startShow(): intro disabled after the 0.7.1 KOMBI restart
const ANIM_MS = 33;   // ~30 Hz: intro clock and gauge easing, only while shown
const COLORS = Object.keys(PALETTE).reduce((m, k) => { m[k] = PALETTE[k].concat([1]); return m; }, {});
const { gearText } = require('./layout_panels.js');
// Independent tiny effects: inspired by the architecture (not the code) of
// Cluster Layouts and Cluster Themes. No full-screen fragment shader here.
const PIECE_FS = `#version 100
precision mediump float;
varying vec2 v_uv;
uniform vec4 u_color;
uniform float u_kind;
void main() {
    vec2 p = v_uv - vec2(0.5);
    float a = step(abs(p.x),0.46)*step(abs(p.y),0.39);
    if (u_kind > 0.5) a = 1.0-smoothstep(0.035,0.055,abs(length(p)-0.34));
    gl_FragColor = vec4(u_color.rgb, a*u_color.a);
}`;
const MODES = { stock: 0, sport: 1, classic: 2, minimal: 3, g80: 4, oem: 5, sixwb: 6, cockpit: 7, fseries: 8 };
/** 0.9.0: what the centre of the KOMBI shows: 'map' window, 'animation' (GIF) or 'closed'. */
function centreModeOf(o) {
    const v = o && o.centreView;
    if (v === 'map' || v === 'animation' || v === 'closed') return v;
    return o && o.layout === 'fseries' ? 'animation' : 'map';   // 'auto': the layout's own default
}
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const PANEL_TEST_MS = 12000;
const SIGNAL_MAX_AGE_MS = 15000;
// While driving (kombiAuto 'always', 0.8.0) the speedometer comes from us, so
// speed and RPM must be much fresher: otherwise BMW's own cluster comes back.
const DRIVE_MAX_AGE_MS = 4500;
const PANEL_TARGETS = { panel: true, panel201: true, panel202: true };
const PANEL_SLOTS = { panel: '203', panel201: '201', panel202: '202' };

// Both the current renderer ("target panel: slot ...") and older test
// fixtures ("target panel slot ...") are supported. Match the *released*
// target, not another target which happens to be idle.
function panelReleaseStatus(text, target) {
    const slot = PANEL_SLOTS[target];
    if (!slot) return null;
    const lines = String(text || '').split('\n');
    const pattern = new RegExp('^\\s*target\\s+' + target +
        '\\s*:?\\s+slot\\s+0x0*' + slot + '\\b', 'i');
    const line = lines.find(v => pattern.test(v));
    if (!line) return null;
    // The state follows the dimensions, e.g. "1920x720: idle; scene published".
    const state = /\b\d+x\d+\s*:\s*([a-z_-]+)/i.exec(line);
    if (!state) return null;
    const row = lines.find(v => new RegExp('^\\s*slot\\s+0x0*'+slot+'\\s+status\\b','i').test(v));
    const scene = /\bscene\s+(0x[0-9a-f]+)/i.exec(line);
    const mapped = !!(row && scene && row.split(',').some(part => {
        const m = /(0x[0-9a-f]+)\s+class\s+\d+\s+map\s+(\d+)/i.exec(part);
        return m && parseInt(m[1],16) === parseInt(scene[1],16) && Number(m[2]) !== 0;
    }));
    return { line, state: state[1].toLowerCase(), mapped,
        idle: state[1].toLowerCase() === 'idle' && !mapped };
}

function sixwbOutlines() {
    // Round 6WB faces: a circle per side for the intro to draw in.
    return Dials.POSITIONS.map(p => {
        const c = [p.x + Dials.DRAW_SIZE / 2, p.y + Dials.DRAW_SIZE / 2], r = Dials.DRAW_SIZE * 0.47, pts = [];
        for (let i = 0; i <= 28; i++) { const a = (-145 + 290 * i / 28) * Math.PI / 180; pts.push([c[0] + Math.sin(a) * r, c[1] - Math.cos(a) * r]); }
        return pts;
    });
}
class ClusterLayers {
    constructor(log, socket, client) {
        this.log = log;
        this.cr = client || new ClusterRender('custom_cluster', socket);
        this.effectRef = 0;
        this.panelRef = 0;
        this.panelRefs = [];
        this.dialNeedles = [];
        this.layoutParts = [];
        this.layoutAccent = null;
        this.ready = false;
        this.layerState = 'inactive';
        this.targetState = 'unknown';
        this.panelLayerState = 'inactive';
        this.panelLayerReason = '';
        this.panelTargetState = 'unknown';
        this.panelTargetReason = '';
        this.lastRefusal = '';
        this.rendererStatusText = '';
        this.rendererStatusAt = 0;
        this.lastStatusRequestAt = 0;
        this.activePanelTarget = 'panel';
        this.activeTestMode = '';
        this.lastSample = 0;
        this.data = {};
        this.latestSignalTimes = {};
        this.lastIncompleteTraceAt = 0;
        this.panelEvents = [];
        this.traceSink = null;
        this.suspended = false;
        this.recoveryState = 'not requested';
        this.recoveryRequestedAt = 0;
        this.recoveryStatusAt = 0;
        this.recoveryTarget = null;
        this.releaseConfirmed = false;
        this.lastRecoveryReport = '';
        this.lastTestStatusReport = '';
        this.options = { layout: 'stock', accent: 'm', wazeMap: 'auto',
            sixwbTheme: 'comfort', sixwbColorSource: 'original',
            colorMode: 'palette', colorBrightness: 100,
            panelTestMode: 'probe', panelTarget: 'panel', coverOriginal: true };
        // Automatic KOMBI display (setting kombiAuto): only while parked, never after a failure.
        this.autoRun = false;
        this.autoSuppressed = false;
        this.parkedSince = 0;
        this.lastAutoTry = 0;
        this.autoReason = 'off';
        this.lastSent = 0;
        this.armedUntil = 0;
        // 0.7.0: start-up intro, needle sweep, eased gauges, driving-mode colours.
        this.motion = null;
        this.introRef = 0;
        this.introStart = 0;
        this.introPlayed = false;   // per app process = per head-unit/car start
        this.animTimer = null;
        this.driveMode = null;
        this.ambientSlot = null;
        // 0.9.0: round-dial layout, centre animation, switch-off guard, loss-guard quarantine.
        this.fseriesParts = null;
        this.assetRefs = [];
        this.centre = null;
        this.centreSource = null;     // () => CentreMedia cache entry or null
        this.centreError = '';
        this.centreFailedKey = '';
        this.centreFault = null;      // fn(reason): the renderer could not take the animation
        this.centreSince = 0;
        this.centreFailedAt = 0;
        this.centreRetries = 0;
        this.rpmTimes = [];           // arrival of changed engine speeds, for the diagnostics
        this.lastRpmAt = 0;
        this.extra = {};              // fuelL (KombiIF), not part of the speed/RPM freshness
        this.vehicle = new VehicleState(log);
        this.quarantine = '';
        this.disarmReason = 'Off by default';
        this.cr.on('ready', () => {
            this.ready = true;
            this.tracePanel('renderer ready: ' + (this.cr.backend || 'unknown') + ', targets ' + (this.cr.targets || '-'));
            this.lastStatusRequestAt = 0;
            this.apply();
            this.pollStatus(true);
            this.log.info('cluster renderer connected backend=' + this.cr.backend + ' targets=' + this.cr.targets);
        });
        this.cr.on('disconnected', () => {
            this.tracePanel('renderer disconnected');
            this.ready = false;
            this.layerState = 'disconnected';
            this.panelLayerState = 'disconnected';
            // Do not replay an experimental parked panel after a socket loss.
            if (this.panelRefs.length || this.armedUntil) {
                this.armedUntil = 0;
                this.suspended = true;
                const owned = this.panelRefs.slice();
                this.panelRefs = []; this.panelRef = 0; this.dialNeedles = [];
                this.layoutParts = []; this.layoutAccent = null; this.fseriesParts = null; this.centre = null;
                this.stopAnimation();
                this.activeTestMode = '';
                owned.forEach(ref => this.cr.drop(ref));
                this.dropAssets();
                this.recoveryRequestedAt = Date.now();
                this.recoveryTarget = this.activePanelTarget;
                this.recoveryStatusAt = 0;
                this.releaseConfirmed = false;
                this.lastRecoveryReport = '';
                this.recoveryState = 'connection lost; release pending';
                this.disarmReason = 'Renderer connection lost; parked test stopped';
                this.tracePanel('test ended: renderer disconnected; own refs dropped; no replay');
            }
        });
        this.cr.on('layer', (ref, state, reason) => {
            if (this.panelRefs.indexOf(ref) >= 0 || ref === this.panelRef && ref !== 0) {
                this.tracePanel('panel layer ref=' + ref + ' ' + state + (reason ? ': ' + reason : ''));
                this.panelLayerState = state;
                this.panelLayerReason = reason || '';
                this.log.info('panel layer ' + state + (reason ? ': ' + reason : ''));
                if (state === 'error' && this.centre && ref === this.centre.layerRef()) {
                    this.centreRefused(reason || 'layer error');
                    return;
                }
                if (state === 'error' && this.armedUntil) {
                    this.disarm('Panel layer error: ' + (reason || 'unknown'));
                    return;
                }
            } else if (ref === this.effectRef) {
                this.layerState = state;
            }
            if (state === 'error') this.log.warn('cluster layer: ' + reason);
        });
        this.cr.on('target', (target, state, holder, reason) => {
            if (target === 'map') this.targetState = target + ': ' + state;
            if (target === this.activePanelTarget) {
                this.tracePanel('target ' + target + ': ' + state + (holder ? ' (' + holder + ')' : '') +
                    (reason ? ' - ' + reason : ''));
                this.panelTargetState = state + (holder ? ' (' + holder + ')' : '');
                this.panelTargetReason = reason || '';
                this.log.info('panel target ' + target + ': ' + this.panelTargetState +
                    (reason ? ' ' + reason : ''));
                // 0.7.2 crash guard: the KOMBI display service vanished while our
                // layers were shown (a KOMBI restart, seen in 0.7.1 with the intro).
                // Release at once and keep the automatic mode off for this run.
                if (state === 'unavailable' && (this.panelRef || this.armedUntil)) {
                    // A KOMBI restart soon after a new animation: the next start uses a smaller one.
                    if (this.centre && Date.now() - this.centreSince < 30000 && this.centreFault) this.centreFault('KOMBI restarted', true);
                    this.kombiFault = new Date().toISOString().slice(11, 19) + ' ' + (reason || 'target unavailable');
                    this.autoSuppressed = true;
                    this.log.warn('KOMBI display service lost during custom layout: ' + this.kombiFault);
                    this.disarm('KOMBI display restarted during the test - released; automatic mode paused until app restart');
                    this.disarmReason = 'KOMBI display restarted during the test - released; automatic mode paused until app restart';
                }
                // An idle event is a prompt to request fresh renderer status,
                // not proof of restored factory graphics by itself.
                if (target === this.recoveryTarget && this.recoveryRequestedAt &&
                    !this.panelRef && !this.armedUntil && state === 'idle')
                    this.pollStatus(true);
            }
        });
        this.cr.on('status', (value) => {
            this.rendererStatusText = String(value || '').slice(0, 24000);
            if (this.recoveryRequestedAt && !this.panelRef && !this.armedUntil) {
                const report = panelReleaseStatus(this.rendererStatusText, this.recoveryTarget);
                const before = this.releaseConfirmed;
                this.releaseConfirmed = !!(report && report.idle);
                this.recoveryStatusAt = report ? Date.now() : 0;
                this.recoveryState = this.releaseConfirmed ? 'panel idle (BMW media NOT verified)' :
                    report ? 'panel ' + report.state + (report.mapped ? ' (scene still mapped)' : '') +
                        ' (release pending)' : 'release pending: no matching target status';
                const summary = this.recoveryState + (report ? ' | ' + report.line.slice(0,170) : '');
                if (summary !== this.lastRecoveryReport || before !== this.releaseConfirmed) {
                    this.lastRecoveryReport = summary;
                    this.tracePanel('post-release: ' + summary);
                }
            }
            this.rendererStatusAt = Date.now();
            if (this.armedUntil) {
                // Preserve the renderer's *during-test* state; a QR export
                // made after 12 seconds otherwise sees only the idle slot.
                const lines = this.rendererStatusText.split('\n')
                    .filter((line) => /^(target (panel|map)|slot 0x(100|200|203)|renderer:)/i.test(line)).slice(0, 6);
                const summary = lines.join(' | ');
                if (summary && summary !== this.lastTestStatusReport) {
                    this.lastTestStatusReport = summary;
                    // Separate changes into readable single lines, not a
                    // repeating six-line paragraph every 1.5 seconds.
                    lines.forEach(line => this.tracePanel('during test: ' + line));
                }
            }
        });
        // cluster-render's loss guard keeps an app off the display until the next
        // ignition cycle after two KOMBI restarts it was suspected of.
        this.cr.on('quarantine', (reason) => {
            this.quarantine = String(reason || '');
            this.tracePanel(this.quarantine ? 'renderer quarantine: ' + this.quarantine : 'renderer quarantine ended');
            if (this.quarantine) {
                this.autoSuppressed = true;
                if (this.panelRef || this.armedUntil) this.disarm('cluster-render keeps this app off the KOMBI until the next ignition: ' + this.quarantine);
                this.disarmReason = 'cluster-render quarantine until next ignition: ' + this.quarantine;
            }
        });
        this.cr.on('refused', (op, ref, reason) => {
            this.tracePanel('renderer refused ' + op + ' ref=' + ref + ': ' + reason);
            this.lastRefusal = op + ' ref=' + ref + ': ' + reason;
            this.log.warn('cluster ' + this.lastRefusal);
            if (this.centre && this.centre.refs.indexOf(ref) >= 0) { this.centreRefused(reason); return; }
            if (this.armedUntil && this.panelRefs.indexOf(ref) >= 0)
                this.disarm('Renderer refused owned layer: ' + this.lastRefusal);
        });
        this.cr.connect();
    }

    tracePanel(event) {
        const line = new Date().toISOString() + ' ' + String(event).replace(/\s+/g, ' ').slice(0, 600);
        this.panelEvents.push(line);
        if (this.panelEvents.length > 80) this.panelEvents.shift();
        // Preserve transitions immediately on disk, not only when QR is opened.
        if (this.traceSink) {
            try { this.traceSink(line); } catch (_) { /* logging must not stop rendering */ }
        }
    }
    setTraceSink(fn) {
        this.traceSink = typeof fn === 'function' ? fn : null;
        if (this.traceSink) this.tracePanel('automatic session logging enabled');
    }
    history() { return this.panelEvents.join('\n') || '(no panel events yet)'; }
    // This only releases OUR client layers; it cannot command the BMW HMI to
    // re-open its music widget. Never claim OEM graphics have been restored.
    restoreOriginal() {
        this.armedUntil = 0;
        this.activeTestMode = '';
        this.suspended = true;
        const owned = this.panelRefs.length ? this.panelRefs.slice() :
            (this.panelRef ? [this.panelRef] : []);
        this.panelRefs = [];
        this.panelRef = 0;
        this.dialNeedles = [];
        this.layoutParts = []; this.layoutAccent = null; this.fseriesParts = null; this.centre = null;
        this.stopAnimation();
        owned.forEach(ref => this.cr.drop(ref));
        this.dropAssets();   // after the layers: an asset still sampled is refused
        if (this.effectRef) { this.cr.drop(this.effectRef); this.effectRef = 0; }
        this.recoveryRequestedAt = Date.now();
        this.recoveryStatusAt = 0;
        this.recoveryTarget = this.activePanelTarget;
        this.releaseConfirmed = false;
        this.lastRecoveryReport = '';
        this.recoveryState = 'release requested; BMW music unverified';
        this.disarmReason = 'All Custom Cluster graphics released (BMW media unverified)';
        this.tracePanel('restore requested: drop own layers, disconnect renderer client');
        this.ready = false;
        // A socket disconnect also releases the renderer-side ownership if a
        // previous drop got lost. Never restart the shared renderer/Waze tool.
        try {
            this.cr.close();
            this.cr.connect();
        } catch (e) {
            this.recoveryState = 'renderer reconnect failed: ' + String(e.message || e);
            this.tracePanel(this.recoveryState);
        }
        return this.recoveryState;
    }
    clearHistory() { this.panelEvents.length = 0; }
    dropAssets() {
        const assets = this.assetRefs.slice();
        this.assetRefs = [];
        assets.forEach(ref => this.cr.drop(ref));
    }
    /** fn() -> CentreMedia cache entry ({key, atlas, name}) or null while loading. */
    setCentreSource(fn) { this.centreSource = typeof fn === 'function' ? fn : null; }
    /** Fuel in litres from KombiIF (or null); repainted with the next update. */
    setFuel(litres) { this.extra.fuelL = typeof litres === 'number' && Number.isFinite(litres) ? litres : null; }
    /** BMW vehicle state (switch-off guard). */
    setVehicleState(v) {
        if (!this.vehicle.feed(v)) return;
        this.tracePanel('vehicle state ' + this.vehicle.text() + (this.vehicle.drop() ? ': releasing (car switching off)' :
            this.vehicle.hold() ? ': no new layout' : ': layouts allowed'));
        if (this.vehicle.drop() && (this.panelRef || this.armedUntil)) {
            const why = 'Car switching off (vehicle state ' + this.vehicle.text() + ') - released';
            this.disarm(why);
            this.disarmReason = why;   // restoreOriginal() writes its generic text
        }
    }
    centreMode() { return centreModeOf(this.options); }

    settings(options) {
        const previous = this.options;
        this.options = Object.assign({}, options, { driveMode: this.driveMode, ambientSlot: this.ambientSlot });
        if (previous.layout !== options.layout && options.layout === 'stock') {
            this.suspended = true; // stock never requests a custom display
        }
        if (previous.layout !== options.layout || previous.panelTarget !== options.panelTarget ||
            previous.panelTestMode !== options.panelTestMode ||
            (options.enablePanelTests === false && !this.autoRun) ||
            (['sixwb_dials','selected_layout','fseries'].indexOf(this.activeTestMode) >= 0 &&
                (previous.sixwbTheme !== options.sixwbTheme ||
                 previous.sixwbColorSource !== options.sixwbColorSource ||
                 previous.colorMode !== options.colorMode ||
                 previous.accent !== options.accent ||
                 previous.rgbRed !== options.rgbRed ||
                 previous.rgbGreen !== options.rgbGreen ||
                 previous.rgbBlue !== options.rgbBlue ||
                 previous.colorBrightness !== options.colorBrightness ||
                 previous.cycleSeconds !== options.cycleSeconds ||
                 previous.coverOriginal !== options.coverOriginal || previous.centreView !== options.centreView ||
                 previous.centreMotion !== options.centreMotion || previous.centreAnim !== options.centreAnim ||
                 previous.centreFollow !== options.centreFollow || previous.centreBlend !== options.centreBlend ||
                 previous.centreGlow !== options.centreGlow || previous.tankLitres !== options.tankLitres ||
                 ((previous.rpm || {}).max !== (options.rpm || {}).max) ||
                 [1,2,3,4,5,6,7,8,9,10,11,12].some(n => previous['ambient' + n] !== options['ambient' + n]))))
            this.disarm('Panel settings changed');
        // A changed setting is a new decision: an automatic display may try again.
        this.autoSuppressed = false;
        this.apply();
    }
    sample(d) {
        if (!d || d.demo || !finite(d.speed) || !finite(d.rpm) || d.speed < 0 || d.speed > 350 || d.rpm < 0 || d.rpm > 8000) {
            if (this.armedUntil) this.disarm('Invalid or unavailable live vehicle signal');
            return;
        }
        if (this.armedUntil && !this.drivingAllowed() && (d.speed >= 0.5 || d.stage !== 'P')) {
            this.disarm('Vehicle moved or selector left P');
            return;
        }
        if (d.receivedAt) {
            this.latestSignalTimes = d.receivedAt;
            const now = Date.now(), speedAt = d.receivedAt.speed, rpmAt = d.receivedAt.rpm;
            if (!finite(speedAt) || !finite(rpmAt) || now - speedAt > SIGNAL_MAX_AGE_MS ||
                now - rpmAt > SIGNAL_MAX_AGE_MS || speedAt > now + 1000 || rpmAt > now + 1000) {
                if (now - this.lastIncompleteTraceAt > 15000) {
                    this.lastIncompleteTraceAt = now;
                    this.tracePanel('read-only getter samples incomplete: speedAge=' +
                        (finite(speedAt) ? Math.round((now - speedAt) / 1000) : '?') +
                        's rpmAge=' + (finite(rpmAt) ? Math.round((now - rpmAt) / 1000) : '?') + 's');
                }
                if (this.armedUntil) this.disarm('Independent speed/RPM sample stale');
                return; // never accept a fresh RPM paired with a stale speed
            }
        }
        if (d.receivedAt ? d.receivedAt.rpm !== this.lastRpmAt : d.rpm !== this.data.rpm) {
            this.lastRpmAt = d.receivedAt ? d.receivedAt.rpm : 0;
            this.rpmTimes.push(Date.now()); if (this.rpmTimes.length > 130) this.rpmTimes.shift();
        }
        this.data = d;
        this.lastSample = Date.now();
        this.steer();
        this.apply();
    }
    // Gear selection can change without an rpm/speed notification. Observe it
    // separately, without falsely refreshing the last real telemetry sample.
    observeVehicle(d) {
        if (!d || d.demo) {
            if (this.armedUntil) { this.disarm('Non-live vehicle data'); this.apply(); }
            return;
        }
        if (this.armedUntil && (!this.drivingAllowed() || !finite(d.speed)) && (d.stage !== 'P' || !finite(d.speed) || d.speed >= 0.5)) {
            this.data.stage = d.stage;
            this.disarm('Vehicle moved, speed unavailable, or selector left P');
            return;
        }
        if (this.data.stage !== d.stage || this.data.gear !== d.gear || this.data.gearGuessed !== d.gearGuessed) {
            this.data.stage = d.stage; this.data.gear = d.gear; this.data.gearGuessed = d.gearGuessed;
            this.apply();
        }
    }
    /** Live data plus the display choice for the selector/gear text (setting gearDisplay). */
    viewData() { return Object.assign({}, this.data, this.extra, { gearMode: this.options.gearDisplay, driveMode: this.driveMode }); }
    /** Text for the selector position: P R N D, or D1..D8 depending on the setting. */
    gearLabel() { return gearText(this.viewData()); }
    live() {
        if (!this.lastSample || Date.now()-this.lastSample>=30000) return false;
        const t=this.latestSignalTimes;
        if (Object.keys(t).length) {
            const now=Date.now();
            return finite(t.speed) && finite(t.rpm) && now-t.speed<=SIGNAL_MAX_AGE_MS &&
                now-t.rpm<=SIGNAL_MAX_AGE_MS && t.speed<=now+1000 && t.rpm<=now+1000;
        }
        return true;
    }
    parked() { return this.live() && this.data.stage === 'P' && this.data.speed >= 0 && this.data.speed < 0.5; }
    /** Setting "Always (also while driving)" chosen and no KOMBI fault in this run. */
    drivingAllowed() { return this.options.kombiAuto === 'always' && !this.kombiFault; }
    /** Speed and RPM fresh enough to stand in for BMW's speedometer. */
    driveLive() {
        if (!this.live() || Date.now() - this.lastSample > DRIVE_MAX_AGE_MS) return false;
        const t = this.latestSignalTimes, now = Date.now();
        if (Object.keys(t).length) return now - t.speed <= DRIVE_MAX_AGE_MS && now - t.rpm <= DRIVE_MAX_AGE_MS;
        return true;
    }
    /** May our layout be on the KOMBI right now? Parked, or driving when allowed with fresh data. */
    allowed() { return this.parked() || (this.drivingAllowed() && this.driveLive() && this.data.speed >= 0); }
    testGuard() {
        if (!this.lastSample) return 'Waiting for real speed + RPM (no complete sample yet)';
        if (!this.live()) return 'Speed/RPM stale (' + Math.round((Date.now() - this.lastSample) / 1000) + 's)';
        if (this.data.stage !== 'P') return 'Selector ' + (this.data.stage || 'unknown') + ' - P required';
        if (this.data.speed >= 0.5) return 'Vehicle moving (' + this.data.speed.toFixed(1) + ' km/h)';
        return 'Ready: real speed/RPM, stopped, selector P';
    }
    /** Like testGuard(), but for the automatic display (driving allowed or not). */
    autoGuard() {
        if (!this.drivingAllowed() || this.parked()) return this.testGuard();
        if (!this.lastSample) return 'Waiting for real speed + RPM';
        if (!this.driveLive()) return 'Speed/RPM not fresh enough for driving (' + Math.round((Date.now() - this.lastSample) / 1000) + 's)';
        return 'Ready: live speed/RPM, driving allowed';
    }
    pollStatus(force) {
        if (!this.ready) return;
        const now = Date.now();
        const recovering = this.recoveryRequestedAt && !this.releaseConfirmed;
        const wait = recovering ? 1000 : this.panelRef ? 1500 : 8000;
        if (force || now - this.lastStatusRequestAt >= wait) {
            this.lastStatusRequestAt = now;
            this.cr.status();
        }
    }
    panelTarget() {
        const target = this.options.panelTarget;
        return PANEL_TARGETS[target] ? target : 'panel';
    }
    armPanel(auto) {
        if (this.armedUntil) { this.tracePanel('test ended: Stopped by user'); this.restoreOriginal(); return false; }
        if (!(MODES[this.options.layout] > 0)) {
            this.disarmReason = 'Choose a custom instrument design first';
            this.tracePanel('test refused: ' + this.disarmReason);
            return false;
        }
        if ((this.options.enablePanelTests === false && !auto) || this.options.panelTestMode === 'preview') {
            this.disarmReason = 'Experimental KOMBI test not enabled';
            return false;
        }
        if (this.options.panelTestMode === 'selected_layout' && this.panelTarget() !== 'panel') {
            this.disarmReason = 'Selected layout needs standard panel';
            this.tracePanel('test refused: ' + this.disarmReason);
            return false;
        }
        if (this.options.panelTestMode === 'sixwb_dials' &&
            (this.options.layout !== 'sixwb' || this.panelTarget() !== 'panel')) {
            this.disarmReason = '6WB dials need BMW 6WB layout and standard panel';
            this.tracePanel('test refused: ' + this.disarmReason);
            return false;
        }
        if (this.quarantine) {
            this.disarmReason = 'cluster-render quarantine until next ignition: ' + this.quarantine;
            this.tracePanel('test refused: ' + this.disarmReason); return false;
        }
        if (this.vehicle.hold()) {
            this.disarmReason = 'Car is switching on or off (vehicle state ' + this.vehicle.text() + ')';
            this.tracePanel('test refused: ' + this.disarmReason); return false;
        }
        // Manual test: parked only. Automatic 'always': also while driving with fresh data.
        if (!(auto && this.options.kombiAuto === 'always' ? this.allowed() : this.parked())) {
            this.disarmReason = auto ? this.autoGuard() : this.testGuard();
            this.tracePanel('test refused: ' + this.disarmReason); return false;
        }
        // Do not stack requests on top of a release with unconfirmed slot state.
        if (this.recoveryRequestedAt && (!this.releaseConfirmed || !this.recoveryStatusAt ||
            Date.now() - this.recoveryStatusAt > 10000)) {
            this.disarmReason = 'Previous panel release awaiting fresh idle status; check BMW media and retry';
            this.tracePanel('test waiting: ' + this.disarmReason);
            this.pollStatus(true);
            return false;
        }
        if (!this.ready) { this.disarmReason = 'Renderer not connected'; this.tracePanel('test refused: ' + this.disarmReason); return false; }
        const target = this.panelTarget();
        if (target !== 'panel' && !String(this.cr.targets || '').split(',').some((t) => t.trim().indexOf(target + ':') === 0)) {
            this.disarmReason = target + ' not advertised by installed renderer';
            this.tracePanel('test refused: ' + this.disarmReason);
            return false;
        }
        this.recoveryRequestedAt = 0;
        this.recoveryStatusAt = 0;
        this.recoveryTarget = null;
        this.releaseConfirmed = false;
        this.lastRecoveryReport = '';
        this.lastTestStatusReport = '';
        this.recoveryState = 'not requested';
        this.suspended = false;
        this.activePanelTarget = target;
        // Saved 'design' settings are migrated to the bounded layer probe.
        this.activeTestMode = this.options.layout === 'fseries' ? 'fseries' :
            this.options.panelTestMode === 'sixwb_dials' ||
            (this.options.panelTestMode === 'selected_layout' && this.options.layout === 'sixwb') ? 'sixwb_dials' :
            this.options.panelTestMode === 'selected_layout' ? 'selected_layout' :
            ['pieces','design'].indexOf(this.options.panelTestMode) >= 0 ? 'pieces' : 'probe';
        this.panelTargetState = 'requesting';
        this.panelTargetReason = '';
        this.panelLayerState = 'requesting';
        this.panelLayerReason = '';
        this.lastRefusal = '';
        this.rendererStatusText = '';
        this.armedUntil = Date.now() + PANEL_TEST_MS;
        this.tracePanel('test armed: ' + this.options.layout + '/' + this.activeTestMode +
            ' target=' + target + ' speed=' + this.data.speed + ' rpm=' + this.data.rpm);
        this.disarmReason = auto ? (this.options.kombiAuto === 'always' ? 'automatic KOMBI display, also while driving' :
            'automatic KOMBI display: only while parked in P') :
            this.activeTestMode + ' test: 12 seconds maximum';
        this.centreError = '';
        this.centreFailedKey = '';
        this.apply();
        this.pollStatus(true);
        return !!this.panelRef && !!this.armedUntil;
    }
    /**
     * Called every 250 ms, with or without the app window. With kombiAuto the selected
     * layout is requested by itself once the car has been parked (P, standing, fresh
     * speed + RPM) for 3 s, and kept (the 12 s test window is renewed) while that holds.
     * Leaving P / moving releases it through the normal path. Any other end (renderer
     * refusal, release, button) pauses the automatic display until the next time parked,
     * so a failure can never turn into a request loop.
     */
    autoTick() {
        const now = Date.now();
        const wanted = (this.options.kombiAuto === 'parked' || this.options.kombiAuto === 'always') && MODES[this.options.layout] > 0;
        if (!wanted) {
            if (this.autoRun && this.armedUntil) this.disarm('Automatic KOMBI switched off');
            this.autoRun = false; this.parkedSince = 0; this.autoSuppressed = false;
            this.autoReason = this.options.kombiAuto !== 'off' && this.options.kombiAuto ? 'layout is BMW original' : 'off';
            return;
        }
        if (!this.ready) { this.autoReason = 'renderer not connected'; return; }
        if (this.quarantine) { this.autoReason = 'kept off by cluster-render until next ignition'; return; }
        if (this.vehicle.hold()) {
            this.parkedSince = 0;
            if (!this.armedUntil) this.autoRun = false;
            this.autoReason = 'waiting: car switching on/off (state ' + this.vehicle.text() + ')';
            return;
        }
        if (!(this.options.kombiAuto === 'always' ? this.allowed() : this.parked())) {
            this.parkedSince = 0; this.autoSuppressed = false;
            if (!this.armedUntil) this.autoRun = false;
            this.autoReason = 'waiting: ' + this.autoGuard();
            return;
        }
        if (!this.parkedSince) this.parkedSince = now;
        if (this.armedUntil) {
            if (this.autoRun) { this.armedUntil = now + PANEL_TEST_MS; this.autoReason = this.parked() ? 'showing (parked)' : 'showing (driving)'; }
            else this.autoReason = 'manual test running';
            return;
        }
        if (this.autoRun) { // it ended without leaving P: stop trying until the next parking
            this.autoRun = false; this.autoSuppressed = true;
            this.tracePanel('automatic KOMBI paused until next parking: ' + (this.disarmReason || 'ended'));
        }
        if (this.kombiFault) { this.autoReason = 'paused: KOMBI restarted during a test (' + this.kombiFault + ')'; return; }
        if (this.autoSuppressed) { this.autoReason = 'paused until next parking'; return; }
        if (now - this.parkedSince < 3000) { this.autoReason = 'parked, starting in ' + Math.ceil((3000 - (now - this.parkedSince)) / 1000) + ' s'; return; }
        if (this.recoveryRequestedAt && (!this.releaseConfirmed || !this.recoveryStatusAt ||
            now - this.recoveryStatusAt > 10000)) {
            this.autoReason = 'waiting for BMW release confirmation';
            this.pollStatus(false);
            return;
        }
        if (now - this.lastAutoTry < 2000) return;
        this.lastAutoTry = now;
        this.autoRun = true;   // set before arming: apply() inside armPanel() checks it
        this.autoRun = this.armPanel(true);
        if (this.autoRun) { this.autoReason = 'requested'; return; }
        this.autoSuppressed = true;
        this.autoReason = 'refused: ' + String(this.disarmReason || '-').slice(0, 60) + ' (paused until next parking)';
    }
    /**
     * Called right after a layout's layers were built (still hidden): adds the
     * start-up intro above them when wanted and schedules the needle sweep.
     * The intro is the only layer that crosses the centre window, for 7.3 s
     * while parked; it is one of our own refs, so every release path drops it.
     */
    startShow(outlines, accent) {
        const now = Date.now(), o = this.options;
        // 0.7.2: the full-screen intro shader made the KOMBI display service
        // restart on the car (1-2 s after it appeared). It stays OFF until a
        // version is proven safe on the KOMBI GPU; only intro:'lab' (not in
        // the settings) can still start it, for bench tests.
        const wantIntro = INTRO_LAB && o.intro === 'lab' && !this.introPlayed;
        // No sweep while moving: it would show a wrong speed for 1.4 s.
        let sweepAt = o.needleSweep === false || !this.parked() ? 0 : now + 150;
        if (wantIntro) {
            const r = Intro.RECT;
            const ref = this.cr.effect({ target: this.activePanelTarget, klass: 'overlay', z: 30,
                contend: false, guide_hold: false, visible: false, x: r.x, y: r.y, w: r.w, h: r.h,
                fs: Intro.introShader(outlines) });
            if (ref) {
                this.panelRefs.push(ref);
                this.introRef = ref;
                this.introStart = now;
                this.introPlayed = true;
                this.cr.uniform(ref, 'u_t', [0]);
                this.cr.uniform(ref, 'u_accent', accent);
                if (sweepAt) sweepAt = now + Intro.SWEEP_AT_MS;
                this.tracePanel('start-up intro ' + Intro.DURATION_MS + ' ms (ref=' + ref + ', covers centre while parked)');
            } else this.tracePanel('start-up intro refused by renderer; layout shown without it');
        }
        if (sweepAt && this.motion) this.motion.sweep(sweepAt);
        this.startAnimation();
    }
    /** 0.10.0: needles get their new target with the sample, not with the next 250 ms readout. */
    steer() {
        if (!this.motion || !this.panelRef) return;
        const d = this.data, m = this.motion;
        if (this.fseriesParts) this.fseriesParts.dials.forEach(p => m.setTarget(p.needle, FSeries.fraction(p.dial, d)));
        else if (this.activeTestMode === 'sixwb_dials') this.dialNeedles.forEach(n => m.setTarget(n.ref, d[n.pos.key] / n.pos.max));
        else this.layoutParts.forEach(p => { if (p.progress) m.setTarget(p.progress, Panels.fraction(p.layout, p.side, d[p.side.key])); });
    }
    /** Engine speed the rev counter's needle shows right now (eased, without the start-up sweep), or null. */
    needleRpm() {
        if (!this.motion || !this.fseriesParts) return null;
        const p = this.fseriesParts.dials.find(x => x.dial.key === 'rpm'), f = p && this.motion.value(p.needle);
        return typeof f === 'number' && f < 1 ? f * p.dial.max : null;
    }
    /** Position of the centre animation: engine speed source and easing (setting centreSmooth). */
    centreInput() {
        if (this.options.centreFollow === 'time') return { fraction: null };
        const o = this.options, mode = o.centreSmooth, needle = mode === 'direct' || mode === 'soft' ? null : this.needleRpm();
        const span = Math.max(100, fullRpm(o.centreFullRpm, o.rpm) - 900);
        return { fraction: rpmFraction(needle === null ? this.data.rpm : needle, o.rpm, o.centreFullRpm), band: HOLD_RPM / span,
            tau: mode === 'direct' ? 45 : mode === 'soft' ? 220 : needle === null ? 110 : 30 };
    }
    /** Can the connected cluster-render draw ETC2 tiles? null while not connected. */
    centreCaps() { return this.ready ? !!this.cr.samplers : null; }
    startAnimation() {
        if (this.animTimer) return;
        // cluster-render hands changes to the KOMBI 30 times a second. Twice as many steps here
        // mean each of those carries a position at most 16 ms old, instead of beating against it.
        this.animMs = this.centre && this.centre.meta && this.options.centreHz !== 30 ? 16 : ANIM_MS;
        this.animTimer = setInterval(() => this.tickAnimation(Date.now()), this.animMs);
        if (this.animTimer.unref) this.animTimer.unref();
    }
    stopAnimation() {
        if (this.animTimer) clearInterval(this.animTimer);
        this.animTimer = null;
        this.motion = null;
        this.introRef = 0;
        this.introStart = 0;
    }
    /** Intro clock and eased gauges; drops the intro layer once it has played. */
    tickAnimation(now) {
        if (!this.panelRef) return;
        try {
            if (this.introRef) {
                const ms = now - this.introStart;
                if (ms >= Intro.DURATION_MS) {
                    const ref = this.introRef;
                    this.introRef = 0;
                    this.panelRefs = this.panelRefs.filter(r => r !== ref);
                    if (this.panelRef === ref) this.panelRef = this.panelRefs[0] || 0;
                    this.cr.drop(ref);
                    this.tracePanel('start-up intro finished; layer dropped');
                } else this.cr.uniform(this.introRef, 'u_t', [Math.round(ms) / 1000]);
            }
            if (this.motion && now - this.motion.last >= ANIM_MS - 6) this.motion.tick(now);      // needles: 30 a second as before
            if (this.centre) { const i = this.centreInput(); this.centre.tick(now, this.centrePlayMode(), i.fraction, i); }
        } catch (e) {
            this.disarm('Animation failed: ' + String(e && e.message || e));
        }
    }
    /**
     * Centre animation: moves while the car stands (any selector position, e.g. revving in N
     * as in the reference video); while driving as set (freeze default, play, hide).
     */
    standing() { return this.live() && finite(this.data.speed) && this.data.speed < 3; }
    centrePlayMode() {
        if (this.standing()) return 'play';
        const m = this.options.centreMotion;
        return m === 'always' ? 'play' : m === 'hide' ? 'hide' : 'freeze';
    }
    /**
     * Adds (or replaces) the centre animation while a layout is shown. A failure
     * here never takes the dials down: the centre stays empty and the reason is kept.
     */
    syncCentre(accent) {
        if (!this.panelRef || this.centreMode() !== 'animation' || !this.centreSource) return;
        let entry = null;
        try { entry = this.centreSource(); } catch (e) { this.centreError = String(e && e.message || e); return; }
        if (!entry || !entry.atlas) return;
        if (entry.hq && !this.centreCaps()) return;       // main.js then loads the small atlas
        if (this.centre && this.centre.entry.key === entry.key) return;
        if (this.centreFailedKey === entry.key) {
            // Another app may have given memory back meanwhile: a few more tries, half a minute apart.
            if (!/memory/.test(this.centreError) || this.centreRetries >= 5 || Date.now() - this.centreFailedAt < 30000) return;
            this.centreRetries++;
        } else this.centreRetries = 0;
        if (this.centre) this.removeCentre('animation changed');
        const refs = [];
        try {
            const box = FSeries.CENTRE;
            this.centre = new (entry.hq ? TileLayer : CentreLayer)(this.cr, this.activePanelTarget, box, entry, accent || this.layoutAccent,
                { glow: this.options.centreGlow !== false, blend: this.options.centreBlend }, (ref, what) => {
                    refs.push(ref);
                    if (what === 'layer') this.panelRefs.push(ref); else this.assetRefs.push(ref);
                }, 1);
            this.cr.set(this.centre.layerRef(), { visible: true });
            this.centreError = '';
            this.centreSince = Date.now();
            if (this.animTimer) { clearInterval(this.animTimer); this.animTimer = null; this.startAnimation(); }
            const m = entry.meta;
            this.tracePanel('centre animation: ' + entry.name + ', ' + entry.atlas.frames + ' frames ' +
                entry.atlas.width + 'x' + entry.atlas.height + (m ? ', ' + m.pages.length + ' ETC2 atlases' + (m.exact ? ' + lossless page' : '') + ', ' + (m.memory / 1e6).toFixed(1) + ' MB, profile ' + entry.profile :
                ', atlas ' + entry.atlas.atlasW + 'x' + entry.atlas.atlasH + ' r8 (' + Math.round(entry.atlas.atlasW * entry.atlas.atlasH / 1024) + ' KB once)'));
        } catch (e) {
            this.centreError = String(e && e.message || e);
            this.centreFailedKey = entry.key;
            this.tracePanel('centre animation not shown: ' + this.centreError);
            this.centre = null;
            const layers = refs.filter(r => this.panelRefs.indexOf(r) >= 0), assets = refs.filter(r => this.assetRefs.indexOf(r) >= 0);
            this.panelRefs = this.panelRefs.filter(r => layers.indexOf(r) < 0);
            this.assetRefs = this.assetRefs.filter(r => assets.indexOf(r) < 0);
            layers.concat(assets).forEach(r => this.cr.drop(r));
        }
    }
    /** The renderer refused a texture or the layer of the animation: only the centre goes, the dials stay. */
    centreRefused(reason) {
        const key = this.centre ? this.centre.entry.key : '';
        this.removeCentre('refused: ' + reason);
        this.centreFailedKey = key;
        this.centreFailedAt = Date.now();
        this.centreError = String(reason || 'refused');
        if (this.centreFault) this.centreFault(this.centreError, false);
    }
    removeCentre(why) {
        const c = this.centre;
        if (!c) return;
        this.centre = null;
        const layer = c.layerRef(), assets = c.refs.filter(r => r !== layer);
        this.panelRefs = this.panelRefs.filter(r => r !== layer);
        if (this.panelRef === layer) this.panelRef = this.panelRefs[0] || 0;
        this.assetRefs = this.assetRefs.filter(r => assets.indexOf(r) < 0);
        this.cr.drop(layer);
        assets.forEach(r => this.cr.drop(r));
        this.tracePanel('centre animation removed: ' + why);
    }
    /** Ambient light menu slot 1..12 (or null) from ComfortFunctionIuK. */
    setAmbientSlot(slot) {
        slot = Number.isInteger(slot) && slot >= 1 && slot <= 12 ? slot : null;
        if (slot === this.ambientSlot) return;
        this.ambientSlot = slot;
        this.options = Object.assign({}, this.options, { ambientSlot: slot });
        if (this.panelRef && followsAmbient(this.options)) this.recolor('ambient slot ' + (slot || 'unknown'));
    }
    /** Driving mode from FES (comfort / sport / eco / adaptive / null). */
    setDriveMode(mode) {
        if (mode === this.driveMode) return;
        this.driveMode = mode;
        this.options = Object.assign({}, this.options, { driveMode: mode });
        if (this.panelRef && followsDriveMode(this.options)) this.recolor('driving mode ' + (mode || 'unknown'));
    }
    /** Recolour the shown layout in place (no layers rebuilt). */
    recolor(why) {
        if (!this.panelRef) return;
        try {
            if (this.activeTestMode === 'selected_layout') {
                this.layoutAccent = resolveColor(this.options, Date.now());
                Panels.updateLayout(this.cr, this.layoutParts, this.viewData(), this.layoutAccent, colorHex(this.layoutAccent));
            } else if (this.activeTestMode === 'fseries' && this.fseriesParts) {
                this.layoutAccent = resolveColor(this.options, Date.now());
                FSeries.updateFSeries(this.cr, this.fseriesParts, this.viewData(), this.layoutAccent, colorHex(this.layoutAccent));
            } else if (this.activeTestMode === 'sixwb_dials') {
                const accent = resolve6WBColor(this.options, Date.now());
                this.layoutAccent = accent;
                Dials.recolorDials(this.cr, this.dialNeedles, accent, colorHex(accent), sixwbThemeOf(this.options));
            }
            if (this.centre) this.centre.setColor(this.layoutAccent);
            this.tracePanel(why + ': instrument colour ' + colorHex(this.layoutAccent));
        } catch (e) {
            this.disarm('Driving-mode colour update failed: ' + String(e && e.message || e));
        }
    }
    disarm(reason) {
        const hadPanel = !!this.panelRef;
        if (this.armedUntil || hadPanel) this.tracePanel('test ended: ' + (reason || 'unknown'));
        this.armedUntil = 0;
        if (reason) this.disarmReason = reason;
        if (hadPanel) this.restoreOriginal();
        else this.activeTestMode = '';
    }
    apply() {
        if (this.suspended) return; // never recreate a layer during OEM recovery
        const mode = MODES[this.options.layout] || 0;
        const ok = this.autoRun ? this.allowed() : this.parked();
        if (this.armedUntil && (!ok || Date.now() >= this.armedUntil)) {
            this.disarm(ok ? 'Test timeout — release requested' : this.autoRun ? this.autoGuard() : this.testGuard());
            return;
        }
        const panelActive = mode > 0 && this.armedUntil > Date.now() && ok;
        if (panelActive && !this.panelRef && this.activeTestMode === 'selected_layout') {
            try {
                const { buildLayout } = Panels;
                // Keep static artwork and live indicators the same colour
                // throughout this short stationary test.
                this.layoutAccent = resolveColor(this.options, Date.now());
                this.motion = new GaugeMotion(this.cr, Date.now());
                this.layoutParts = buildLayout(this.cr, this.activePanelTarget, this.viewData(),
                    this.options, this.layoutAccent, colorHex(this.layoutAccent), ref => {
                        this.panelRefs.push(ref);
                        if (!this.panelRef) this.panelRef = ref;
                    }, undefined, this.motion);
                this.startShow(Panels.outlines(this.options.layout), this.layoutAccent);
                this.panelRefs.forEach(ref => this.cr.set(ref, {visible:true}));
                this.lastSent = Date.now();
                this.tracePanel('selected artwork ' + this.options.layout +
                    ': ' + this.panelRefs.length + ' side layers' +
                    (this.options.coverOriginal !== false ? ' incl. 2 cover plates' : ', no cover plates') +
                    '; visibility requested; centre ' + this.centreMode());
                this.syncCentre(this.layoutAccent);
            } catch(e) {
                this.tracePanel('selected layout creation failed: ' + String(e.message || e));
                this.restoreOriginal();
                return;
            }
        }
        if (panelActive && this.panelRef && this.activeTestMode === 'selected_layout' &&
            Date.now() - this.lastSent >= 250) {
            try {
                Panels.updateLayout(this.cr,this.layoutParts,this.viewData(),
                    this.layoutAccent,colorHex(this.layoutAccent));
                this.lastSent = Date.now();
                this.syncCentre(this.layoutAccent);
            } catch(e) {
                this.disarm('Selected layout update failed: ' + String(e.message || e));
                return;
            }
        }
        if (panelActive && !this.panelRef && this.activeTestMode === 'fseries') {
            try {
                this.layoutAccent = resolveColor(this.options, Date.now());
                this.motion = new GaugeMotion(this.cr, Date.now());
                this.fseriesParts = FSeries.buildFSeries(this.cr, this.activePanelTarget, this.viewData(),
                    this.options, this.layoutAccent, colorHex(this.layoutAccent), ref => {
                        this.panelRefs.push(ref);
                        if (!this.panelRef) this.panelRef = ref;
                    }, undefined, this.motion, this.options.rpm);
                this.startShow(FSeries.outlines(), this.layoutAccent);
                this.panelRefs.forEach(ref => this.cr.set(ref, { visible: true }));
                this.lastSent = Date.now();
                this.tracePanel('round dials: ' + this.panelRefs.length + ' layers (rev counter 0-' +
                    FSeries.dialsFor(this.options.rpm)[1].max + '), centre ' + this.centreMode());
                this.syncCentre(this.layoutAccent);
            } catch (e) {
                this.tracePanel('round dial creation failed: ' + String(e.message || e));
                this.restoreOriginal();
                return;
            }
        }
        if (panelActive && this.panelRef && this.activeTestMode === 'fseries' && Date.now() - this.lastSent >= 250) {
            try {
                FSeries.updateFSeries(this.cr, this.fseriesParts, this.viewData(), this.layoutAccent, colorHex(this.layoutAccent));
                this.lastSent = Date.now();
                this.syncCentre(this.layoutAccent);
            } catch (e) {
                this.disarm('Round dial update failed: ' + String(e.message || e));
                return;
            }
        }
        if (panelActive && !this.panelRef && this.activeTestMode === 'sixwb_dials') {
            try {
                const accent = resolve6WBColor(this.options, Date.now());
                this.layoutAccent = accent;
                this.motion = new GaugeMotion(this.cr, Date.now());
                this.dialNeedles = Dials.buildDials(this.cr, this.activePanelTarget, this.data,
                    this.options, accent, colorHex(accent), ref => {
                        this.panelRefs.push(ref);
                        if (!this.panelRef) this.panelRef = ref;
                    }, undefined, this.motion);
                this.startShow(sixwbOutlines(), accent);
                this.panelRefs.forEach(ref => this.cr.set(ref, { visible: true }));
                this.lastSent = Date.now();
                this.tracePanel('6WB side dials: two faces + two real-value needles; visibility requested; refs=' +
                    this.panelRefs.join(',') + '; centre ' + this.centreMode() + '; OEM media unverified');
                this.syncCentre(accent);
            } catch (e) {
                this.tracePanel('6WB dial creation failed: ' + String(e.message || e));
                this.restoreOriginal();
                return;
            }
        }
        if (panelActive && this.panelRef && this.activeTestMode === 'sixwb_dials' &&
            Date.now() - this.lastSent >= 150) {
            try {
                Dials.updateDials(this.cr, this.dialNeedles, this.data);
                this.lastSent = Date.now();
                this.syncCentre(this.layoutAccent);
            } catch (e) {
                this.disarm('6WB update failed: ' + String(e.message || e));
                return;
            }
        }
        if (panelActive && !this.panelRef) {
            const multiple = this.activeTestMode === 'pieces';
            const specs = multiple ? [
                { x: 95, y: 300, w: 100, h: 100, color: [0.1, 0.9, 0.9, 1], kind: 1 },
                { x: 205, y: 300, w: 100, h: 100, color: [0.9, 0.45, 0.12, 1], kind: 0 },
                { x: 95, y: 412, w: 210, h: 36, color: [0.3, 0.85, 0.3, 1], kind: 0 },
            ] : [{ x: 86, y: 300, w: 260, h: 110 }];
            try {
                // Build hidden; initialize every shader before the first
                // visible request. All pieces stay outside the map window.
                specs.forEach((p, i) => {
                    const ref = this.cr.effect({ target: this.activePanelTarget,
                        klass: 'overlay', z: i, contend: false, guide_hold: false,
                        visible: false, x: p.x, y: p.y, w: p.w, h: p.h,
                        fs: multiple ? PIECE_FS : probeShader });
                    if (!ref) throw Error('piece ' + i + ' refused');
                    this.panelRefs.push(ref);
                    if (!this.panelRef) this.panelRef = ref;
                    if (multiple) {
                        this.cr.uniform(ref, 'u_color', p.color);
                        this.cr.uniform(ref, 'u_kind', [p.kind]);
                    } else {
                        this.cr.uniform(ref, 'u_accent', resolveColor(this.options, Date.now()));
                    }
                });
                this.panelRefs.forEach(ref => this.cr.set(ref, { visible: true }));
                this.tracePanel('small non-contending layers initialized; visibility requested: ' +
                    this.panelRefs.join(',') + '; OEM media unverified');
            } catch (e) {
                this.tracePanel('piece creation failed: ' + String(e.message || e));
                this.restoreOriginal();
                return;
            }
        }
        if (!panelActive && this.panelRef) { this.disarm('Panel release requested'); return; }
        // All six layouts now use explicit parked panel tests. Do not
        // automatically inject sport/classic/minimal artwork into the map
        // target when selected in settings. Keep independent Waze control.
        if(this.effectRef) { this.cr.drop(this.effectRef); this.effectRef=0; }
    }
    status() {
        // The last *reported* selector position is independent from the
        // stricter parked-test guard. A stationary BMW can stop publishing
        // speed/RPM changes, making telemetry stale even when P is selected.
        return { ready: this.ready, layer: this.layerState, target: this.targetState,
            live: this.live(), layout: this.options.layout, parked: this.parked(),
            gearPosition: this.data.stage || null, gearLabel: this.data.stage ? this.gearLabel() : null, gearP: this.data.stage === 'P',
            speedKmh: finite(this.data.speed) ? this.data.speed : null,
            engineRpm: finite(this.data.rpm) ? this.data.rpm : null,
            sampleAgeSeconds: this.lastSample ? Math.max(0, Math.floor((Date.now() - this.lastSample) / 1000)) : null,
            speedAgeSeconds: finite(this.latestSignalTimes.speed) ? Math.max(0, Math.floor((Date.now() - this.latestSignalTimes.speed) / 1000)) : null,
            rpmAgeSeconds: finite(this.latestSignalTimes.rpm) ? Math.max(0, Math.floor((Date.now() - this.latestSignalTimes.rpm) / 1000)) : null,
            panelActive: !!this.panelRef, panelRefs: this.panelRefs.slice(), panelLayer: this.panelLayerState,
            panelLayerReason: this.panelLayerReason,
            panelTarget: this.activePanelTarget, panelTargetState: this.panelTargetState,
            panelTargetReason: this.panelTargetReason, activeTestMode: this.activeTestMode,
            rendererBackend: this.cr.backend || 'unknown', rendererTargets: this.cr.targets || '',
            rendererStatusAt: this.rendererStatusAt,
            lastRefusal: this.lastRefusal, disarmReason: this.disarmReason,
            recoveryState: this.recoveryState, recoveryRequestedAt: this.recoveryRequestedAt,
            recoveryTarget: this.recoveryTarget, releaseConfirmed: this.releaseConfirmed,
            suspended: this.suspended,
            ambientSlot: this.ambientSlot, allowed: this.allowed(), drivingAllowed: this.drivingAllowed(),
            autoGuard: this.autoGuard(), driveMode: this.driveMode, introPlaying: !!this.introRef, kombiFault: this.kombiFault || '',
            autoMode: this.options.kombiAuto === 'parked' || this.options.kombiAuto === 'always' ? this.options.kombiAuto : 'off',
            autoRun: this.autoRun, autoReason: this.autoReason,
            centreMode: this.centreMode(), centreShown: !!this.centre,
            centreName: this.centre ? this.centre.entry.name : '', centreFrame: this.centre ? this.centre.frame : null,
            centreFrames: this.centre ? this.centre.atlas.frames : 0, centrePlay: this.centre ? this.centrePlayMode() : '',
            centreFollow: this.options.centreFollow === 'time' ? 'time' : 'rpm',
            centreFullRpm: fullRpm(this.options.centreFullRpm, this.options.rpm),
            centreError: this.centreError, assetRefs: this.assetRefs.slice(),
            centreMeta: this.centre && this.centre.meta || null, centreProfile: this.centre && this.centre.entry.profile || '',
            centrePos: this.centre && this.centre.meta ? Math.round(this.centre.pos * 100) / 100 : this.centre ? this.centre.frame : null,
            centreRate: this.centre && this.centre.rate ? this.centre.rate(Date.now()) : null, centreBlending: !!(this.centre && this.centre.blending && this.centre.blending()),
            rpmRate: this.rpmTimes.filter(t => Date.now() - t < 1000).length,
            vehicleState: this.vehicle.text(), vehicleHold: this.vehicle.hold(), quarantine: this.quarantine,
            rpmMax: (this.options.rpm && this.options.rpm.max) || null,
            testGuard: this.testGuard(),
            secondsLeft: this.panelRef ? Math.max(0, Math.ceil((this.armedUntil - Date.now()) / 1000)) : 0,
            color: colorHex(this.options.layout === 'sixwb' ? resolve6WBColor(this.options, Date.now())
                : resolveColor(this.options, Date.now())) };
    }
    rendererStatus() { return this.rendererStatusText; }
    close() {
        this.restoreOriginal();
        this.cr.close();
    }
}
module.exports = { ClusterLayers, MODES, COLORS, PANEL_TEST_MS, panelReleaseStatus, centreModeOf };
