'use strict';
// MODE on the steering wheel pressed twice starts the last video where it was, parked only (issue #29: idea and
// first version by DieterGoebel1, tried in his G31). The car's own source list sees the same presses.
//
// The app's process starts with the head unit for this. Until its screen is opened or MODE asks for it only the
// speed and the steering wheel are read here; the player (main.js startPlayer) starts with the first of the two.
const WHEEL = 'de.bmw.infotainment.controlelements.SteeringWheelPushButton';
const SPEED = 'de.bmw.infotainment.vehicle.Vehicle2';
const DOUBLE_MS = 600;
const REQUEST_MS = 6000;        // this long the player may take to be shown (or the HUD to be there)
const OPEN_MS = 3000;           // the HMI did not show the app by then: given up

const uptime = () => process.uptime() * 1000;

/** hit(ms) for two presses within DOUBLE_MS. Takes the field's values as they come: enum names or numbers. */
function doublePress(hit, now) {
    now = now || uptime;
    let down = false, first = null;
    return value => {
        const v = value && typeof value === 'object' ? (value.name !== undefined ? value.name : value.value) : value;
        if (v === 0 || v === 'KEINE_AKTION') { down = false; return; }
        if (down || (v !== 1 && v !== 'TASTER_GEDRUECKT')) return;      // held (the car repeats it), or no valid signal
        down = true;
        const t = now(), ms = first === null ? Infinity : Math.round(t - first);
        if (ms > DOUBLE_MS) { first = t; return; }
        first = null;
        hit(ms);
    };
}

/**
 * startPlayer(ctx, guard, link) runs once. link: what the two sides share.
 *   pending    {until, hud}: MODE was pressed twice, the player still has to start the video (main.js resumeOnMode)
 *   status     one line for the Connection page and the log;  report(text) sets it
 *   moving()   set by the player: the car moves;  track(iface, value): its track buttons
 *   onError(event, text)  set by the player for its log; what failed before it started waits in errors
 */
function boot(ctx, guard, startPlayer, options) {
    const {signals, settings, ui, log} = ctx, now = options && options.now || uptime;
    const enabled = () => settings.get('modeShortcut') === true;
    const inFront = () => ui.isVisible('MAIN') && (!ui.hasFocus || ui.hasFocus('MAIN'));
    const link = {pending: null, status: '', enabled, now, moving: null, track: null, errors: [], onError: null,
        report(text) { link.status = text; log.info('[VideoHub] MODE: ' + text); }};
    let started = false, detect = null, missing = false;
    function start() {
        if (started) return;
        started = true;
        startPlayer(ctx, guard, link);
    }
    function pressedTwice(ms) {
        if (!guard.allowed()) { link.report(guard.fresh() ? 'Pressed twice: only while parked' : 'Pressed twice: no speed signal yet'); return; }
        if (ui.isVisible('SETTINGS')) return;
        const request = link.pending = {until: now() + REQUEST_MS, hud: false};
        link.report('Pressed twice (' + ms + ' ms)');
        if (inFront()) return;
        if (['hud', 'both'].indexOf(settings.get('mirror')) >= 0 && settings.get('background') !== 'stop') {
            request.hud = true;         // the picture goes to the HUD: whatever the central display shows stays there
            start();
            return;
        }
        const giveUp = text => {
            if (link.pending !== request || inFront()) return;
            link.pending = null;
            link.report(text);
        };
        const timer = setTimeout(() => giveUp('The car did not show the app'), OPEN_MS);
        if (timer.unref) timer.unref();
        new Promise(resolve => resolve(ctx.requestMain())).catch(e => {
            log.warn('[VideoHub] MODE: ' + (e && e.message || e));
            giveUp('The car refused to show the app');
        });
    }
    function reset() {
        link.pending = null;
        link.status = !enabled() ? 'Off (Settings)' : missing ? 'This car does not report the MODE button' : 'Ready: press MODE twice while parked';
        detect = doublePress(pressedTwice, now);
    }
    reset();
    if (typeof settings.onChange === 'function') {
        let was = enabled();
        settings.onChange(() => { if (enabled() !== was) { was = enabled(); reset(); } });
    }
    ui.onVisible((name, visible) => {
        if ((name === 'MAIN' && !visible && link.pending && !link.pending.hud) || (name === 'SETTINGS' && visible)) link.pending = null;
        if (name === 'MAIN' && visible) start();
    });
    function fail(event, text) {
        log.warn('[VideoHub] ' + event + ': ' + text);
        if (link.onError) link.onError(event, text); else link.errors.push([event, text]);
    }
    function watch(iface, handlers, opts, failed) {
        signals.watch(iface, '1', handlers, log, opts).then(s => {
            if (s && s.error) failed(s.error);
        }).catch(e => failed(e && e.message || String(e)));
    }
    watch(SPEED, {
        statusCarSpeed2: v => {
            if (!guard.update(v && v.speedVehicleCentreOfGravity) || guard.allowed()) return;
            link.pending = null;
            if (link.moving) link.moving();
        },
    }, {pollMs: 2000}, error => fail('vehicle.signal_error', error));
    watch(WHEEL, {
        statusSearchSwitch1: v => {
            if (link.track) link.track(WHEEL, v && typeof v === 'object' ? v.operationPushButtonAudioAutomaticTuningSteeringWheel : v);
        },
        statusSpecialFunctionButton: v => {
            if (enabled()) detect(v && typeof v === 'object' && v.operationPushButtonSpecialFunction !== undefined ? v.operationPushButtonSpecialFunction : v);
        },
    }, undefined, error => {
        if (enabled()) link.report('No steering wheel signal');
        fail('vehicle.track_buttons', 'SteeringWheelPushButton: ' + error);
    });
    // a firmware without this button's field: the build leaves it out (kit/tools/build.py fit_to_unit)
    let config = null;
    try { config = signals.loadConfig(WHEEL); } catch (_) { /* no steering wheel interface: reported by watch */ }
    if (config && config.fields && !config.fields.statusSpecialFunctionButton) {
        missing = true;
        reset();
    }
    if (ui.isVisible('MAIN')) start();
    return link;
}

module.exports = {boot, doublePress, DOUBLE_MS, REQUEST_MS, OPEN_MS};
