'use strict';

// Runs Video Hub's main.js against a stand-in for the kit's context: page changes, the
// HMI's bar buttons, and above all that playback stops when the car moves, the speed
// value goes stale, the screen is hidden or another page is opened.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const Module = require('module');

const APP = path.join(__dirname, '..', 'apps', 'mgu_video_hub');
const KIT = path.join(__dirname, '..', 'kit', 'runtime');
const { Recorder } = require(path.join(KIT, 'record'));
const { THEMES } = require(path.join(KIT, 'themes'));
const bridge = require(path.join(APP, 'video_bridge'));
const { ScreenMirror } = require(path.join(APP, 'screen_mirror'));
const { PORT } = require(path.join(APP, 'companion'));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (test()) return; await sleep(25); }
    assert.fail('Timed out waiting for ' + what);
}

async function run() {
    const ffmpeg = bridge.executable('ffmpeg');
    if (!ffmpeg) { console.log('Skipping Video Hub app test: ffmpeg missing'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vhub-app-'));
    fs.mkdirSync(path.join(dir, 'videos'));
    cp.execFileSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15', '-t', '4', '-c:v', 'mpeg4', '-y',
        path.join(dir, 'videos', 'Clip.mp4')]);
    fs.writeFileSync(path.join(dir, 'youtube.json'), JSON.stringify(['dQw4w9WgXcQ']));

    // main.js asks for the kit next to it (as installed); here the kit comes from kit/runtime
    let spec = null, video = null;
    const Original = bridge.VideoBridge;
    bridge.VideoBridge = class extends Original { constructor(log, opts) { super(log, opts); video = this; } };
    let mirror;
    const load = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === path.join(APP, 'main.js') && request === './screen_mirror') {
            return {ScreenMirror: class extends ScreenMirror {
                constructor(opts) {
                    super(opts);
                    mirror = this;
                }
                _connect() {}
            }};
        }
        if (parent && path.dirname(parent.filename) === APP && request.indexOf('./kit/') === 0) {
            if (request === './kit/mgu') return {run(s) { spec = s; }};
            return load.call(this, path.join(KIT, request.slice(6)), parent);
        }
        return load.apply(this, arguments);
    };
    const exitListeners = process.listeners('exit').slice();
    require(path.join(APP, 'main.js'));
    Module._load = load;

    const clicks = {}, hooks = {}, settings = {resolution:'640', audio:'off', renderer:'auto'};
    let frame = null, tick = null, visible = true, focus = true, speed = null, writes = 0;
    const watched = {};
    const ctx = {
        log:{info() {}, warn() {}, error() {}}, dataDir:dir, spec:{version:'0.2.0'},
        settings:{get:key => settings[key], set:(key, value) => { settings[key] = value; }, setMany:o => Object.assign(settings, o)},
        theme:() => THEMES.ice,
        signals:{watch:(iface, instance, handlers) => { Object.assign(watched, handlers); if (handlers.statusCarSpeed2) speed = handlers.statusCarSpeed2; return Promise.resolve({}); }},
        display:{gpu:{ready:true, native:true, info:{video:true}, _write:() => { writes++; return true; }}, active:name => name === 'MAIN' && visible},
        ui:{onClick:(id, fn) => { clicks[id] = fn; }, onVisible:fn => { hooks.visible = fn; }, onFocus:fn => { hooks.focus = fn; },
            hasFocus:() => focus, isVisible:name => name === 'MAIN' && visible, image:(name, cv) => { frame = cv; return Promise.resolve(); }},
        onTab:fn => { hooks.tab = fn; },
        canvas:(w, h) => { const r = new Recorder(w, h, {textScale:1}); r.reset(); return r; },
        loop:(name, fps, fn) => { tick = fn; },
        sheet:() => false,
    };
    const keys = () => { tick(); return frame.targets.map(t => t.key); };
    const press = key => { tick(); frame.targets.find(t => t.key === key).run(); };
    const hasVideoOp = () => { tick(); return Array.prototype.indexOf.call(frame.u.subarray(0, frame.n), bridge.ID) >= 0 && writes > 0; };
    const parked = () => speed({speedVehicleCentreOfGravity:0});
    const playing = () => video.playing && !video.paused;
    const realNow = Date.now;

    try {
        await spec.start(ctx);
        assert.deepStrictEqual(Object.keys(clicks).sort(), ['BTN_ACTION', 'BTN_AUDIO_EQ', 'BTN_BACK', 'BTN_PAGE']);
        const manifest = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8'));
        const declared = manifest.screens[0].buttons.map(b => b[0]).filter(id => id !== 'BTN_SETTINGS').sort();
        assert.deepStrictEqual(declared, Object.keys(clicks).sort(), 'every bar button in app.json has a handler, and the other way round');
        const option = key => manifest.settings.find(x => x.key === key).default;
        assert.strictEqual(option('audio'), 'car', 'sound is on out of the box (car speakers)');
        assert.strictEqual(option('driveAudio'), 'sound', 'and goes on when the picture must stop');

        // library: the uploaded clip is listed; without a speed value nothing plays
        assert.deepStrictEqual(keys(), ['ITEM_0', 'RESCAN']);
        press('ITEM_0');
        assert.strictEqual(video.active, false, 'no speed signal: locked');
        assert.deepStrictEqual(keys(), ['ITEM_0', 'RESCAN'], 'still on the library page');
        hooks.tab(2);
        assert.ok(!keys().includes('PLAY_PAUSE'), 'the player page needs a chosen video');

        // parked: plays, the picture is handed to the renderer once frames exist
        parked();
        press('ITEM_0');
        assert.ok(playing());
        assert.deepStrictEqual(keys(), ['BRIGHT_DOWN', 'BRIGHT_MODE', 'BRIGHT_UP', 'STOP', 'FULL_SCREEN', 'END_MODE', 'TO_LIST'], 'starting: nothing to pause yet');
        await until(() => video.frames > 3 && video.duration !== null, 5000, 'frames and length');
        assert.deepStrictEqual(keys(), ['SEEK_BACK', 'PLAY_PAUSE', 'BRIGHT_DOWN', 'BRIGHT_MODE', 'BRIGHT_UP', 'STOP', 'FULL_SCREEN', 'END_MODE', 'TO_LIST'], '+15 s is not offered 15 s before the end (4 s clip)');
        assert.ok(hasVideoOp(), 'video rectangle drawn and the frame buffer registered');
        await until(() => video.position > 1, 3000, 'one second played');
        press('SEEK_BACK');
        assert.ok(playing() && video.position === 0, '-15 s near the start begins again');
        await until(() => video.frames > 3, 5000, 'frames after seek');
        press('PLAY_PAUSE'); assert.strictEqual(video.paused, true);
        clicks.BTN_ACTION(); assert.strictEqual(video.paused, false, 'the bar\'s Play / Pause does the same');

        // moving: stops at once, and cannot be started again
        speed({speedVehicleCentreOfGravity:640});
        assert.strictEqual(video.active, false, 'moving car: playback stopped');
        assert.strictEqual(fs.existsSync(video.path), false, 'and the picture is gone');
        clicks.BTN_ACTION();
        assert.strictEqual(video.active, false);
        speed({speedVehicleCentreOfGravity:65535});
        clicks.BTN_ACTION();
        assert.strictEqual(video.active, false, 'an invalid value does not unlock');

        // parked again: resumes where it was; a stale speed value stops it
        parked(); clicks.BTN_ACTION();
        assert.ok(playing());
        Date.now = () => realNow() + 6000;
        tick();
        Date.now = realNow;
        assert.strictEqual(video.active, false, 'no fresh speed value for 5 s: stopped');

        // Opt-in: central display playback may continue or start with fresh moving speed.
        settings.drivingPlayback = 'on';
        settings.mirror = 'both';
        parked(); clicks.BTN_ACTION();
        tick();
        assert.ok(mirror.active, 'parked playback can mirror to the cluster and HUD');
        speed({speedVehicleCentreOfGravity:640});
        assert.ok(playing(), 'driving playback continues on moving off');
        assert.strictEqual(mirror.active, false, 'moving off immediately drops mirrors');
        tick();
        assert.strictEqual(mirror.active, false, 'mirrors remain off while moving');
        clicks.BTN_ACTION(); clicks.BTN_ACTION();
        assert.ok(playing(), 'driving playback can be resumed while moving');
        settings.drivingPlayback = 'off';
        tick();
        assert.strictEqual(video.active, false, 'turning off the setting while moving stops playback');
        settings.drivingPlayback = 'on';
        clicks.BTN_ACTION();
        assert.ok(playing(), 'driving playback can start while moving');
        Date.now = () => realNow() + 6000;
        tick();
        Date.now = realNow;
        assert.strictEqual(video.active, false, 'opt-in still requires fresh speed data');
        settings.drivingPlayback = 'off';
        settings.mirror = 'off';

        // hidden screen, lost focus, leaving the player page
        parked(); clicks.BTN_ACTION(); assert.ok(playing());
        visible = false; hooks.visible('MAIN', false); visible = true;
        assert.strictEqual(video.active, false, 'hidden screen: stopped');
        parked(); clicks.BTN_ACTION(); assert.ok(playing());
        focus = false; hooks.focus(); focus = true;
        assert.strictEqual(video.active, false, 'focus lost: stopped');
        parked(); clicks.BTN_ACTION(); assert.ok(playing());
        hooks.tab(1);
        assert.strictEqual(video.active, false, 'another page: stopped');
        assert.deepStrictEqual(keys(), ['ITEM_0'], 'the saved 0.1.x YouTube link is listed');
        parked(); clicks.BTN_ACTION(); assert.ok(playing());
        clicks.BTN_BACK();
        assert.strictEqual(video.active, false);
        assert.deepStrictEqual(keys(), ['ITEM_0', 'RESCAN'], 'Back returns to the list the video came from');

        // renderer without video support: refused with a reason, nothing is decoded
        ctx.display.gpu.info.video = false;
        parked(); press('ITEM_0');
        assert.strictEqual(video.active, false);
        ctx.display.gpu.info.video = true;

        // the bar's Next page walks Library -> YouTube -> Player -> Connection -> Library
        clicks.BTN_PAGE(); assert.deepStrictEqual(keys(), ['ITEM_0']);
        clicks.BTN_PAGE(); assert.ok(keys().includes('TO_LIST'));
        const buttons = () => keys().filter(k => k.indexOf('ROW_') !== 0);
        clicks.BTN_PAGE(); assert.deepStrictEqual(buttons(), ['RECHECK', 'LOGS']);
        // a status row that is not ready answers a tap (issue #24: the Fix chip did nothing)
        assert.ok(keys().includes('ROW_AUDIO'), 'Audio (off) offers to turn the car speakers on');
        assert.ok(!keys().includes('ROW_VEHICLE'), 'a ready row is no button');
        press('ROW_AUDIO');
        assert.strictEqual(settings.audio, 'car', 'Audio row switches to the car speakers');
        assert.ok(keys().includes('ROW_AUDIO'), 'without the audio service the row stays a Fix button (Check again)');
        settings.audio = 'off';
        press('LOGS'); assert.deepStrictEqual(keys(), ['LOGS_BACK']);
        clicks.BTN_BACK(); assert.deepStrictEqual(buttons(), ['RECHECK', 'LOGS']);
        press('RECHECK');
        clicks.BTN_AUDIO_EQ();                                  // no DSP service here: a notice, no crash
        await sleep(50);
        clicks.BTN_PAGE(); assert.deepStrictEqual(keys(), ['ITEM_0', 'RESCAN']);

        // While driving (default "Picture off, sound goes on"): the sound goes on, the picture does not
        const sink = path.join(dir, 'fake-aplay');
        fs.writeFileSync(sink, '#!/bin/sh\ncat > /dev/null\n', {mode:0o755});
        video.aplay = sink; settings.audio = 'alsa';
        video.dspClient = {PcmFilter:require('stream').PassThrough};   // the kit's DSP client is not next to the app here
        hooks.tab(0); parked(); press('ITEM_0');
        await until(() => video.frames > 3, 5000, 'frames before driving');
        await until(() => video.position > 0.5, 3000, 'some playback');
        const at = video.position;
        speed({speedVehicleCentreOfGravity:640});
        assert.ok(video.playing && video.audioOnly, 'moving: sound only');
        assert.ok(video.audioDec && video.audioOut, 'the sound pipeline runs');
        assert.ok(!video.child && video.fd === null, 'no picture decoder, no frame buffer');
        assert.ok(Math.abs(video.position - at) < 0.5, 'the sound starts where the picture was');
        assert.ok(!hasVideoOp(), 'nothing drawn in the video rectangle');
        tick(); tick();
        assert.ok(video.audioOnly, 'the stale / moving checks of every frame leave the sound alone');
        assert.ok(keys().includes('PLAY_PAUSE'), 'Play / Pause stays usable for the sound');
        press('PLAY_PAUSE'); assert.ok(video.paused && video.audioOnly, 'pause while driving');
        press('PLAY_PAUSE'); assert.ok(!video.paused && video.audioOnly, 'and on again');
        hooks.tab(0); assert.ok(video.audioOnly, 'another page keeps the sound');
        press('ITEM_0'); assert.ok(video.audioOnly, 'no other video starts while driving');
        hooks.tab(2);
        parked(); tick();
        assert.ok(video.audioOnly, 'parked: the picture does not come back by itself');
        press('PLAY_PAUSE');
        assert.ok(video.playing && !video.audioOnly, 'Play while parked brings the picture back');
        await until(() => video.frames > 0, 5000, 'picture again');

        // 0.5.0: full screen and brightness from the player
        press('FULL_SCREEN');
        assert.strictEqual(settings.view, 'full');
        assert.ok(keys().includes('EXIT_FULL') && keys().includes('PLAY_PAUSE'), 'full screen starts with its controls up');
        assert.ok(hasVideoOp(), 'the picture is drawn in full screen');
        press('BRIGHT_UP'); press('BRIGHT_UP');
        assert.deepStrictEqual([settings.brightness, settings.brightnessLevel], ['manual', 2]);
        assert.strictEqual(video.picture.label(), '+2', 'the frames get the new brightness');
        press('BRIGHT_MODE');
        assert.strictEqual(settings.brightness, 'original');
        clicks.BTN_BACK();
        assert.strictEqual(settings.view, 'window', 'Back leaves full screen first');
        assert.ok(keys().includes('FULL_SCREEN'), 'and stays on the player');

        // 0.5.0: another app in front: the sound goes on; back in front, the picture returns where the sound is
        focus = false; hooks.focus();
        assert.ok(video.playing && video.audioOnly, 'in the background: sound only');
        const away = video.position;
        focus = true; hooks.focus(); tick();
        assert.ok(video.playing && !video.audioOnly, 'back in front: the picture again');
        assert.ok(Math.abs(video.startedAt - away) < 1, 'from where the sound was');
        await until(() => video.frames > 0, 5000, 'picture after the background');
        visible = false; hooks.visible('MAIN', false);
        assert.ok(video.playing && video.audioOnly, 'the screen closed: sound only');
        visible = true; hooks.visible('MAIN', true); tick();
        assert.ok(!video.audioOnly && video.playing, 'opened again: the picture');
        // 0.7.0 (issue #29): holding a track button seeks where the video plays, also with the app not shown
        const wheelHold = async (what, moved) => {
            const generation = video.generation;
            watched.statusSearchSwitch1({operationPushButtonAudioAutomaticTuningSteeringWheel:'SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS'});
            await until(() => video.generation !== generation, 3000, what);
            watched.statusSearchSwitch1({operationPushButtonAudioAutomaticTuningSteeringWheel:'KEINE_AKTION'});
            moved();
        };
        settings.mirror = 'hud';
        parked(); tick();
        assert.ok(mirror.active, 'the picture is on the HUD too');
        visible = false; hooks.visible('MAIN', false);
        assert.ok(video.playing && !video.audioOnly && mirror.active, 'another app in front: the picture goes on, on the HUD');
        await until(() => video.position > 0.3, 3000, 'HUD only playback');
        parked();
        await wheelHold('a seek with the picture on the HUD only', () => {
            assert.ok(video.playing && !video.audioOnly && mirror.active, 'the picture stays on the HUD');
            assert.ok(video.position < 0.3, 'from where it seeked to: ' + video.position);
        });
        await until(() => video.frames > 2, 5000, 'frames after the HUD seek');
        settings.mirror = 'off';
        visible = true; hooks.visible('MAIN', true); parked(); tick();
        settings.background = 'stop';
        focus = false; hooks.focus(); focus = true;
        assert.strictEqual(video.active, false, 'In the background: Stop playback stops as before 0.5.0');
        settings.background = undefined;
        parked(); press('PLAY_PAUSE');
        await until(() => video.frames > 0, 5000, 'picture before driving off');

        settings.driveAudio = 'stop';
        speed({speedVehicleCentreOfGravity:640});
        assert.strictEqual(video.active, false, '"Stop playback" stops as before');
        settings.driveAudio = undefined; settings.audio = 'off'; video.aplay = null;
        parked();

        // 0.6.0 (issue #29): previous / next, the steering wheel's track buttons, repeat and autoplay
        assert.ok(watched.statusSearchSwitch1 && watched.statusPushButtonSkip, 'the track buttons are watched');
        cp.execFileSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15', '-t', '2', '-c:v', 'mpeg4', '-y',
            path.join(dir, 'videos', 'Second.mp4')]);
        hooks.tab(0); clicks.BTN_PAGE(); clicks.BTN_PAGE(); hooks.tab(0);
        assert.deepStrictEqual(keys().filter(k => k.indexOf('ITEM_') === 0), ['ITEM_0', 'ITEM_1'], 'Clip and Second listed');
        const fresh = setInterval(parked, 1000);          // the speed stays fresh while the videos play to their end
        parked(); press('ITEM_0');
        await until(() => video.frames > 0, 5000, 'Clip plays');
        assert.ok(keys().includes('PREV_VIDEO') && keys().includes('NEXT_VIDEO'), 'two videos: previous / next offered');
        press('NEXT_VIDEO');
        assert.ok(playing() && /Second/.test(video.source.path), 'Next plays the next video');
        await until(() => video.frames > 0, 5000, 'Second plays');
        press('NEXT_VIDEO');
        assert.ok(/Clip/.test(video.source.path), 'past the last one comes the first');
        await until(() => video.frames > 0, 5000, 'Clip again');
        const wheel = v => watched.statusSearchSwitch1({operationPushButtonAudioAutomaticTuningSteeringWheel:v});
        const stack = v => watched.statusPushButtonSkip({statusPushButtonSkip:v});
        wheel('SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS');
        wheel('SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS');
        stack('KEINE_AKTION');
        assert.ok(/Clip/.test(video.source.path), 'a repeat or an idle update from the other control does not skip');
        wheel(0);
        assert.ok(/Second/.test(video.source.path), 'the named right wheel button switches on release');
        stack('TASTE_SKIP_MINUS_LINKS_BETAETIGT');
        stack('KEINE_AKTION');
        assert.ok(/Clip/.test(video.source.path), 'the named left console button returns to the previous video');
        wheel(2); wheel(0);
        assert.ok(/Second/.test(video.source.path), 'a numeric right wheel button still works');
        wheel(1); wheel(0);
        assert.ok(/Clip/.test(video.source.path), 'a numeric left wheel button still works');
        await until(() => video.frames > 0, 5000, 'Clip after the wheel');
        // held: -15 s each second (here back to the start), and no skip when it is let go
        await until(() => video.position > 1.2, 5000, 'Clip past 1 s');
        const held = video.generation;
        wheel(1);
        await until(() => video.generation !== held, 2500, 'the held left button seeks back');
        assert.ok(/Clip/.test(video.source.path) && video.position < 1, 'held: -15 s, the same video');
        await sleep(200);
        wheel(0);
        assert.ok(/Clip/.test(video.source.path), 'letting go after a hold does not skip');
        await until(() => video.frames > 0, 5000, 'Clip after the hold');
        // Repeat: the video starts again by itself
        assert.strictEqual(settings.afterEnd, undefined);
        press('END_MODE');
        assert.strictEqual(settings.afterEnd, 'repeat');
        await until(() => video.ended || video.position > 3, 8000, 'Clip near its end');
        const first = video.generation;
        await until(() => video.generation !== first && video.playing, 8000, 'Clip repeated');
        assert.ok(/Clip/.test(video.source.path) && video.position < 2, 'Repeat: the same video from the start');
        // Autoplay next: Second follows Clip; after the last one of the list playback ends
        press('END_MODE');
        assert.strictEqual(settings.afterEnd, 'next');
        await until(() => /Second/.test(video.source.path) && video.playing, 10000, 'autoplay of Second');
        await until(() => video.ended, 8000, 'Second finished');
        tick(); tick();
        assert.ok(!video.playing && /Second/.test(video.source.path), 'the last video of the list: autoplay stops');
        // driving with the sound only: Next goes on with the sound of the next video, no picture
        settings.audio = 'alsa'; video.aplay = sink;
        press('PLAY_PAUSE');
        await until(() => video.frames > 0, 5000, 'Second again');
        clearInterval(fresh);
        speed({speedVehicleCentreOfGravity:640});
        assert.ok(video.audioOnly, 'driving: sound only');
        wheel(1); wheel(0);
        assert.ok(video.playing && video.audioOnly && /Clip/.test(video.source.path), 'previous while driving: the sound of Clip');
        assert.ok(!video.child && video.fd === null, 'and no picture');
        settings.afterEnd = 'stop'; settings.audio = 'off'; video.aplay = null;
        video.stop(); parked();

        // YouTube without yt-dlp: a clear state instead of an endless "resolving"
        hooks.tab(1); parked(); press('ITEM_0');
        if (!video.resolver) { assert.strictEqual(video.active, false); assert.ok(/yt-dlp/.test(video.error)); }
        video.stop();
    } finally {
        Date.now = realNow;
        bridge.VideoBridge = Original;
        process.listeners('exit').filter(fn => exitListeners.indexOf(fn) < 0).forEach(fn => { fn(); process.removeListener('exit', fn); });
        const rm = d => { fs.readdirSync(d).forEach(n => { const f = path.join(d, n); if (fs.lstatSync(f).isDirectory()) rm(f); else fs.unlinkSync(f); }); fs.rmdirSync(d); };
        rm(dir);
    }
    console.log('Video Hub app test passed: pages, bar buttons, playback settings and stop conditions (port ' + PORT + ')');
    // the uplink poller and the phone server keep timers; the test is done
    setTimeout(() => process.exit(process.exitCode || 0), 50);
}
run().catch(e => { console.error(e); process.exit(1); });
