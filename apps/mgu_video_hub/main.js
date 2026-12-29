'use strict';

// Video Hub: wiring. What is drawn lives in ui.js, the decoder in video_bridge.js,
// the phone page's server in companion.js, the vehicle speed check in safety.js.
const path = require('path');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const kitCanvas = require('./kit/canvas');
const media = require('./media');
const { VideoBridge, rendererRegister, videoOp, sweepStale, ID } = require('./video_bridge');
const { Companion } = require('./companion');
const { readNetworkStatus } = require('./network_status');
const { StoreUplink } = require('./uplink');
const { Diagnostics, safeText } = require('./diagnostics');
const { ParkedGuard } = require('./safety');
const { LinkStore } = require('./links');
const { openEq } = require('./audio_eq');
const { ScreenMirror } = require('./screen_mirror');
const { AudioRoute } = require('./car_route');
const carSocket = require('./car_socket');
const { Picture, LEVEL_MIN, LEVEL_MAX } = require('./picture');
const { boot } = require('./mode_shortcut');
const { watchSources } = require('./media_switch');
const resumeStore = require('./resume');
const { makeUi, clock, megabytes, PAGE, PAGE_SIZE, W, H } = require('./ui');

const NOTICE_MS = {info:6000, warn:8000, error:10000};
const CONTROLS_MS = 5000;             // full screen: the controls go this long after the last touch or press
const HOUSEKEEPING_MS = 500;          // safety, mirror and background checks also while the screen is hidden
const RESTART_S = 3;                  // Previous after this far into a video starts it again (as a car's media player)
const TRACK_HOLD_MS = 1000;           // first seek after one second, then one seek per second
const TRACK_HOLD_LIMIT_MS = 15000;    // stop seeking if the release signal is lost
const TRACK_SEEK_S = 15;
const TRACK_DIRECTIONS = new Map([
    [1, -1],
    [2, 1],
    ['SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS', -1],
    ['SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS', 1],
    ['TASTE_SKIP_MINUS_LINKS_BETAETIGT', -1],
    ['TASTE_SKIP_MINUS_RECHTS_BETAETIGT', 1],
]);
const END_MODES = ['stop', 'repeat', 'next'];
const END_LABEL = {stop:'Repeat off', repeat:'Repeat video', next:'Autoplay next'};

mgu.run({
    // The process starts with the head unit (MODE pressed twice); the player only once it is asked for.
    start(ctx) { boot(ctx, new ParkedGuard(), startPlayer); },
});

/** guard: the vehicle speed; wheel: the steering wheel's side (mode_shortcut.js boot, its `link`). */
function startPlayer(ctx, guard, wheel) {
        const log = ctx.log;
        const ui = makeUi(G, kitCanvas);
        const diagnostics = new Diagnostics(ctx.dataDir, ctx.spec && ctx.spec.version || '0.7.0');
        const record = (level, event, detail) => diagnostics.add(level, event, detail);
        const links = new LinkStore(ctx.dataDir);
        const uplink = new StoreUplink(ctx.dataDir, log);
        uplink.start();
        const mirror = new ScreenMirror({log, onEvent:record});
        const picture = new Picture();
        const syncPicture = () => picture.set(ctx.settings.get('brightness'), ctx.settings.get('brightnessLevel'));
        syncPicture();
        /* ---------------- car speakers: the BMW route, one job at a time ---------------- */
        const route = new AudioRoute(ctx.signals);
        let routeJob = Promise.resolve(), routeError = '';
        function routeTask(work) {
            const job = routeJob.then(work);
            routeJob = job.catch(() => {});
            return job;
        }
        function carSink() {
            return routeTask(async () => {
                if (!carSocket.serviceUp()) throw new Error('the audio service mgu-gamestation-audio is not running (update Video Hub in the MGU Store)');
                if (route.owner) {
                    try { if (await route.check(true)) return route.info.device; } catch (_) { /* reconnect below */ }
                    await route.release();
                }
                const device = await route.acquire(() => video.playing || !!video.resolving,
                    device => carSocket.probeService(device, undefined, 5000))   // SmartX may take seconds to open;
                routeError = '';
                return device;
            }).catch(e => { routeError = e.message; throw e; });
        }
        function releaseCar() {
            if (!route.owner && route.advertised === null) return;
            routeTask(() => route.release()).catch(e => { routeError = e.message; record('WARN', 'audio.car_release_failed', e.message); });
        }
        const video = new VideoBridge(log, {
            onFrame: (frame, w, h, fps) => { if (guard.allowed()) mirror.frame(frame, w, h, fps); },
            picture,
            // The Store tools mgu-video-ffmpeg and mgu-video-ytdlp (both installed with Video Hub)
            // after PATH and the app's own data/bin.
            toolDirs: [path.join(ctx.dataDir, 'bin'), '/var/opt/mgu-video-ffmpeg/current', '/var/opt/mgu-video-ytdlp/current'],
            proxyProvider: () => uplink.ownLease() ? uplink.proxyUrl : null,
            mediaProxyProvider: () => uplink.ownLease() ? uplink.mediaProxyUrl : null,
            onEvent: record,
            carSink,
            onMeta: meta => { try { links.describe(meta.id, meta); } catch (e) { record('WARN', 'youtube.meta_failed', e.message); }
                if (current && current.id === meta.id && meta.title) current.name = meta.title; },
        });

        let page = PAGE.LIBRARY, origin = PAGE.LIBRARY, files = [], current = null, importCount = 0;
        const listPage = {};                  // page -> index of the list page shown
        let notice = null, lastScan = 0, lastVideoBind = 0, boundGpu = null;
        let network = {ready:false, error:'Network tool not responding'};
        let lastNetworkPoll = 0, lastNetworkReply = 0, networkPollPending = false;
        let lastStatePoll = 0, lastPhoneRetry = 0;
        const seen = {};                      // last logged value per diagnostic state

        const swept = sweepStale();
        record('INFO', 'app.started', 'Node ' + process.version + ' / ' + process.arch +
            '; ffmpeg=' + !!video.ffmpeg + '; yt-dlp=' + !!video.resolver + '; aplay=' + !!video.aplay +
            (swept ? '; removed ' + swept + ' stale frame buffer(s)' : ''));
        if (!video.ffmpeg) record('WARN', 'decoder.missing', 'ffmpeg not installed or not executable for OAP user');
        if (!video.resolver) record('WARN', 'youtube.resolver_missing', 'yt-dlp not installed or not executable for OAP user');

        /** A message in the footer (the player shows it in its panel) that goes away by itself. */
        function say(text, level) {
            level = level || 'info';
            notice = text ? {text:String(text), level, until:Date.now() + NOTICE_MS[level]} : null;
        }
        function changed(key, value) {
            if (seen[key] === value) return false;
            seen[key] = value;
            return true;
        }

        /* ---------------- playback: vehicle speed, screen visibility and focus ---------------- */
        const playbackAllowed = () => guard.allowed() ||
            (guard.fresh() && ctx.settings.get('drivingPlayback') === 'on');
        const speedStatus = () => guard.allowed() ? 'Parked  ·  playback allowed' :
            playbackAllowed() ? 'Moving  ·  central display only' : guard.hint();
        const busy = () => video.playing || !!video.resolving;
        /**
         * The picture must go (moving, no fresh speed, screen hidden, focus lost). With Settings > While driving:
         * Keep the sound and an audio output on, a playing video goes on as sound only: the picture's decoder,
         * the frame buffer and the cluster / HUD layers are gone, the sound goes on from where the picture was.
         * Sound only is already what is allowed, so it is not stopped again.
         */
        function halt(text, event) {
            if (!busy() || video.audioOnly) return;
            if (DRIVING.indexOf(event) >= 0) {
                // a YouTube link still being looked up: let it finish, the next frame's check turns it into sound only
                // (that check runs before anything is drawn, so no picture is shown while moving)
                if (video.resolving && soundWanted()) return;
                if (soundOnly(event)) return;
            }
            stop(); say(text, 'warn');
            record('WARN', event, text);
        }
        const DRIVING = ['safety.playback_stopped', 'safety.signal_stale'];   // the car moves, or no fresh speed
        const soundWanted = () => ctx.settings.get('driveAudio') !== 'stop' && audioMode() !== 'off' && !!current;
        /** The picture goes, the sound goes on from where it is. background: Settings > While driving does not apply. */
        function soundOnly(event, text, background) {
            const audio = audioMode();
            if (!(background ? audio !== 'off' && !!current : soundWanted()) || !video.playing || video.resolving) return false;
            lastVideoBind = 0; mirror.setActive(false, 'sound only');
            const wasPaused = video.paused;
            if (!video.startAudioOnly(video.position, audio)) return false;
            if (wasPaused) video.pause();
            say(text || 'Picture off while driving. The sound goes on.', 'info');
            record('INFO', 'playback.sound_only', 'reason=' + event);
            return true;
        }
        wheel.onError = (event, text) => record('WARN', event, text);
        wheel.errors.splice(0).forEach(e => wheel.onError(e[0], e[1]));
        wheel.moving = () => {
            mirror.setActive(false, 'vehicle moving');
            if (!playbackAllowed()) halt('Playback stopped: the car is moving.', 'safety.playback_stopped');
        };
        /*
         * In the background (another app in front, the app's screen closed): Settings > In the background
         * "Keep playing" goes on with the sound, and parked with the cluster / HUD mirror on with the picture
         * there; back in front, the picture returns on the central display where the sound is. "Stop" stops
         * as before 0.5.0.
         */
        let front = foreground(), pictureBack = false;
        const keepInBackground = () => ctx.settings.get('background') !== 'stop';
        function foreground() { return ctx.ui.isVisible('MAIN') && (!ctx.ui.hasFocus || ctx.ui.hasFocus('MAIN')); }
        function toBackground(text, event) {
            front = false;
            if (!keepInBackground()) { halt(text, event); return; }
            if (busy()) record('INFO', 'playback.background', 'reason=' + event);
            background();
        }
        /** In the background: the picture goes on only for the cluster / HUD (parked), else sound only. */
        function background() {
            if (front || !keepInBackground() || !busy() || video.audioOnly || video.resolving || !video.playing) return;
            const mirrored = ['cluster', 'hud', 'both'].indexOf(ctx.settings.get('mirror')) >= 0;
            if (guard.allowed() && mirrored && current) return;                    // the picture goes on there
            if (soundOnly('safety.background', 'In the background: the sound goes on.', true)) pictureBack = true;
            else if (audioMode() === 'off') { stop(); record('INFO', 'playback.background_stopped', 'audio output off'); }
        }
        /** Back in front: the picture comes back where the sound is (parked, or allowed while driving). */
        function backInFront() {
            if (!pictureBack || !front) return;
            if (!video.audioOnly || !video.playing) { pictureBack = false; return; }
            if (video.paused || !playbackAllowed() || !gpuReady() || !current) return;
            pictureBack = false;
            route.taken = false;
            record('INFO', 'playback.foreground', 'picture back at ' + Math.round(video.position) + 's');
            begin(current, video.position);
        }
        ctx.ui.onVisible((name, visible) => {
            if (name !== 'MAIN') return;
            if (!visible) toBackground('Playback stopped when the app was closed.', 'safety.screen_hidden');
            else if (foreground()) front = true;
        });
        if (ctx.ui.onFocus) ctx.ui.onFocus(() => {
            if (!ctx.ui.hasFocus('MAIN')) toBackground('Playback stopped: another screen has focus.', 'safety.focus_lost');
            else if (foreground()) front = true;
        });

        /* ---------------- library ---------------- */
        function rescan() {
            const previous = files.length;
            files = media.scan(ctx.dataDir);
            lastScan = Date.now();
            if (files.length !== previous) record('INFO', 'library.changed', 'files=' + files.length);
        }
        function entries(which) {
            if (which === PAGE.LIBRARY) return files.map(f => ({id:f.id, type:'local', path:f.path, source:f.source,
                title:f.name.replace(/\.[A-Za-z0-9]{2,4}$/, ''), detail:(f.source === 'USB' ? 'USB drive' : 'Uploaded') + '  ·  ' + megabytes(f.size)}));
            if (which === PAGE.YOUTUBE) return links.list().map(l => ({id:l.id, type:'youtube', source:'YouTube',
                title:l.title || 'YouTube video ' + l.id,
                detail:l.title ? (l.duration ? clock(l.duration) + '  ·  ' : '') + 'Online stream' : 'Title appears after the first playback'}));
            return [];
        }
        const listOf = which => media.pageOf(entries(which), listPage[which] || 0, PAGE_SIZE);

        /* ---------------- playback ---------------- */
        function gpuReady() {
            const gpu = ctx.display && ctx.display.gpu;
            return !!(gpu && ctx.display.active('MAIN') && gpu.ready && gpu.native && gpu.info && gpu.info.video);
        }
        const resume = resumeStore(ctx.dataDir, log);
        function stop() {
            wheel.pending = null;
            resume.save(video, true);
            pictureBack = false; video.stop(); lastVideoBind = 0;
            mirror.setActive(false, 'playback stopped'); releaseCar();
        }
        /* ---------------- MODE pressed twice (issue #29): the last video goes on, parked only ---------------- */
        /** Checked with the housekeeping until the app (or the HUD) is there: wheel.pending comes from mode_shortcut.js. */
        function resumeOnMode() {
            if (!wheel.pending) return;
            if (!guard.allowed() || ctx.ui.isVisible('SETTINGS')) { wheel.pending = null; return; }
            const done = text => { wheel.pending = null; wheel.report(text); record('INFO', 'player.mode_button', text); };
            if (wheel.now() >= wheel.pending.until) { done(wheel.pending.hud ? 'The HUD is not ready' : 'The screen is not ready'); return; }
            const hud = wheel.pending.hud && !foreground();
            if (hud) {
                if (!hudEnabled()) { wheel.pending = null; return; }
                if (!mirror.prepareHud()) return;
                front = false;
            } else if (!foreground() || !gpuReady()) return;
            if (busy() && !video.audioOnly) {
                page = PAGE.PLAYER;
                if (video.paused) video.pause();
                done('Already playing');
                return;
            }
            resume.save(video, true);
            const saved = resume.read();
            if (!saved) { done('No video played yet'); say('No video played yet: choose one first.'); return; }
            if (saved.type === 'local') rescan();
            const item = entries(saved.type === 'youtube' ? PAGE.YOUTUBE : PAGE.LIBRARY).find(x => x.id === saved.id);
            if (!item) { done('The last video is not there'); say('The last video is not there (USB stick removed?).', 'warn'); return; }
            route.taken = false; pictureBack = false;
            done(begin(sourceOf(item), saved.seconds, hud) ? (hud ? 'On the HUD from ' : 'Goes on from ') + clock(saved.seconds) : 'The video could not start');
        }
        /** The sound output to use: ALSA without aplay (stock MGU) plays on the car speakers instead. */
        function audioMode() {
            const want = ctx.settings.get('audio');
            if (want === 'alsa' && !video.aplay && carSocket.serviceUp()) return 'car';
            return want === 'car' || want === 'alsa' ? want : 'off';
        }
        const hudEnabled = () => keepInBackground() && ['hud', 'both'].indexOf(ctx.settings.get('mirror')) >= 0;
        /** Why nothing can be played right now (null when it can). hud: the picture goes to the HUD only. */
        function blocked(hud) {
            if (hud && (!guard.allowed() || !hudEnabled() || !mirror.prepareHud())) return {text:'The HUD is not available.', event:'mirror.hud_unavailable', level:'WARN'};
            if (!playbackAllowed()) return {text:guard.hint(), event:'safety.playback_blocked', level:'WARN'};
            if (!hud && !gpuReady()) return {text:'The video renderer is not available. See Connection.', event:'renderer.unavailable', level:'ERROR'};
            if (!video.ffmpeg) return {text:'ffmpeg is missing on the MGU. See Connection.', event:'decoder.missing', level:'ERROR'};
            return null;
        }
        function begin(source, seconds, hud) {
            wheel.pending = null;
            const why = blocked(hud);
            if (why) { say(why.text, why.level === 'ERROR' ? 'error' : 'warn'); record(why.level, why.event, why.text); return false; }
            record('INFO', 'playback.request', 'source=' + source.type + (source.type === 'youtube' ? ' videoId=' + source.id : '') + ' seek=' + Math.round(seconds || 0));
            current = source;
            video.frameRate = ctx.settings.get('frameRate') === '15' ? '15' : 'auto';
            selections.reset();
            video.start(source, seconds || 0, decodeWidth(), audioMode());
            origin = source.type === 'youtube' ? PAGE.YOUTUBE : PAGE.LIBRARY;   // where Back leads
            page = PAGE.PLAYER; notice = null; lastVideoBind = 0;
            return true;
        }
        /**
         * Decode resolution: Automatic is 960 x 540 where the picture is shown large (full screen, the
         * cluster's 852 x 480), else 640 x 360 (less work for the MGU).
         */
        function decodeWidth() {
            const want = ctx.settings.get('resolution');
            if (want === '640' || want === '960') return Number(want);
            const cluster = ['cluster', 'both'].indexOf(ctx.settings.get('mirror')) >= 0;
            return ctx.settings.get('view') === 'full' || cluster ? 960 : 640;
        }
        /* ---------------- full screen and brightness ---------------- */
        let controlsUntil = 0;
        const fullView = () => ctx.settings.get('view') === 'full';
        function touched() { controlsUntil = Date.now() + CONTROLS_MS; }
        function setView(full) {
            if (full === fullView()) return;
            ctx.settings.set('view', full ? 'full' : 'window');
            touched();
            record('INFO', 'player.view', full ? 'full screen' : 'window');
        }
        function brightness(delta) {
            touched();
            // from Original or Auto, - / + start at the unchanged picture (level 0)
            const from = ctx.settings.get('brightness') === 'manual' ? Number(ctx.settings.get('brightnessLevel')) || 0 : 0;
            const level = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, from + delta));
            ctx.settings.setMany({brightness:'manual', brightnessLevel:level});
            syncPicture();
        }
        function brightnessMode() {
            touched();
            const order = ['original', 'auto', 'manual'], now = ctx.settings.get('brightness');
            ctx.settings.set('brightness', order[(order.indexOf(now) + 1) % order.length]);
            syncPicture();
            say('Brightness: ' + {original:'original picture', auto:'automatic (dark scenes lifted)', manual:'manual'}[ctx.settings.get('brightness')] + '.');
        }
        const sourceOf = item => item.type === 'youtube' ? {type:'youtube', id:item.id, name:item.title, kind:'youtube'} :
            {type:'local', id:item.id, path:item.path, name:item.title, kind:item.source === 'USB' ? 'USB' : 'Library'};
        function play(item) {
            if (!item) { say('Choose a video in Library or YouTube.'); return; }
            route.taken = false;
            begin(sourceOf(item), 0);
        }
        /* ---------------- previous / next, repeat and autoplay (issue #29) ---------------- */
        /** The list the current video belongs to: Library (uploads and USB) or YouTube. */
        function playlist() {
            if (!current) return [];
            if (current.type === 'youtube') return entries(PAGE.YOUTUBE);
            rescan();
            return entries(PAGE.LIBRARY);
        }
        /** How many videos the current one's list has (no rescan: drawn every frame). */
        const playlistSize = () => !current ? 0 : entries(current.type === 'youtube' ? PAGE.YOUTUBE : PAGE.LIBRARY).length;
        /** The video step places away from the current one in its list; wrap: past the end comes the start. */
        function neighbour(step, wrap) {
            const list = playlist();
            if (!list.length) return null;
            const i = list.findIndex(e => e.id === current.id);
            let j = i < 0 ? (step > 0 ? 0 : list.length - 1) : i + step;
            if (j < 0 || j >= list.length) {
                if (!wrap) return null;
                j = (j % list.length + list.length) % list.length;
            }
            return list[j].id === current.id ? null : list[j];
        }
        /**
         * Another video (or the same again) the way the current one plays: with the picture where it may be
         * shown, else as sound only (driving, another app in front) where the sound may go on.
         */
        function switchTo(source, seconds) {
            route.taken = false;
            if (front && playbackAllowed() && gpuReady()) return begin(source, seconds);
            const audio = audioMode();
            const sound = audio !== 'off' && (front ? ctx.settings.get('driveAudio') !== 'stop' : keepInBackground());
            if (!sound) { const why = blocked(); stop(); say(why ? why.text : guard.hint(), 'warn'); return false; }
            current = source; lastVideoBind = 0;
            const mirrored = ['cluster', 'hud', 'both'].indexOf(ctx.settings.get('mirror')) >= 0;
            record('INFO', 'playback.request', 'source=' + source.type + ' sound only' + (source.type === 'youtube' ? ' videoId=' + source.id : ''));
            if (source.type === 'local' && (front || !(guard.allowed() && mirrored))) {
                if (video.playSoundOnly(source, seconds, audio)) { pictureBack = !front; return true; }
                stop(); return false;
            }
            // a YouTube link is looked up first; the checks before every frame make it sound only (halt,
            // background) before anything is shown, or keep its picture for the cluster / HUD (parked)
            video.frameRate = ctx.settings.get('frameRate') === '15' ? '15' : 'auto';
            selections.reset();
            video.start(source, seconds, decodeWidth(), audio);
            return true;
        }
        /** Previous (-1) / next (+1). Previous a few seconds into a video starts it again. */
        function skip(step) {
            if (!current) { say('Choose a video in Library or YouTube.'); return; }
            if (step < 0 && (video.playing || video.ended) && video.position > RESTART_S) {
                record('INFO', 'playback.skip', 'restart');
                switchTo(current, 0); return;
            }
            const item = neighbour(step, true);
            if (!item) { say('There is no other video in this list.'); return; }
            record('INFO', 'playback.skip', step > 0 ? 'next' : 'previous');
            switchTo(sourceOf(item), 0);
        }
        function endMode() {
            const mode = ctx.settings.get('afterEnd');
            return END_MODES.indexOf(mode) >= 0 ? mode : 'stop';
        }
        function cycleEnd() {
            touched();
            const next = END_MODES[(END_MODES.indexOf(endMode()) + 1) % END_MODES.length];
            ctx.settings.set('afterEnd', next);
            say({stop:'When the video ends, playback stops.', repeat:'When the video ends, it starts again.',
                next:'When the video ends, the next one in the list plays.'}[next]);
            record('INFO', 'player.after_end', next);
        }
        /** A video played to its end: Settings > When a video ends (once per end). */
        let endSeen = -1;
        function atEnd() {
            if (!video.ended || video.playing || !current) return;
            if (endSeen === video.generation) return;
            endSeen = video.generation;
            const mode = endMode();
            if (mode === 'repeat') { record('INFO', 'playback.repeat', ''); switchTo(current, 0); return; }
            if (mode !== 'next') return;
            const item = neighbour(1, false);
            if (!item) { record('INFO', 'playback.autoplay_done', 'last video of the list'); return; }
            record('INFO', 'playback.autoplay', 'next');
            switchTo(sourceOf(item), 0);
        }
        /**
         * The track buttons on the steering wheel and on the centre console (issue #29, patch by its reporter):
         * a short press is previous / next when the button is let go; held, -15 / +15 s each second. The car
         * sends the enum's names (or numbers); any other value of the same control is the release.
         */
        let trackPress = null;
        /* ---------------- the driver picks the radio or USB: playback stops (issue #29, by its reporter) ---------------- */
        // (with Audio output off the car's own source is meant to go on beside the picture)
        const selections = watchSources(ctx, kind => { if (audioMode() !== 'off') stopForMedia(kind); });
        // BMW may leave the old tuner / USB selected while Video Hub has the speakers, so picking it again changes
        // no selection: once a second, is our own route gone, or did the radio come back?
        let checkingRoute = false, nextRouteCheck = 0;
        function checkMediaReturn() {
            const owner = route.owner, generation = video.generation;
            if (!busy() || !owner || !route.shared || checkingRoute ||
                (!owner.established && route.info.state !== 'Connected') || Date.now() < nextRouteCheck) return;
            checkingRoute = true;
            nextRouteCheck = Date.now() + 1000;
            routeTask(async () => {
                if (owner !== route.owner || generation !== video.generation || !busy()) return;
                const links = await route.links();
                if (owner !== route.owner || generation !== video.generation || !busy()) return;
                const own = links.find(c => route.matches(c));
                const lost = !own || own.connectionState === 4 || own.connectionState === 'CS_DISCONNECTED';
                if (lost || route.radioReturned(links)) {
                    stopForMedia(lost ? selections.current() || 'audio route lost' : 'Radio');
                }
            }).then(() => { checkingRoute = false; }, () => { checkingRoute = false; });
        }
        function stopForMedia(kind) {
            wheel.pending = null;
            if (!busy() && !video.retryTimer && !video.ended && !video.child) return;
            if (trackPress) { clearInterval(trackPress.timer); trackPress = null; }
            stop();
            say('Stopped: the car switched to another audio source.');
            record('INFO', 'playback.media_stop', kind);
        }
        function trackButton(label, value) {
            const direction = TRACK_DIRECTIONS.get(value);
            if (!direction) {
                if (!trackPress || trackPress.label !== label || (typeof value !== 'number' && typeof value !== 'string')) return;
                const press = trackPress;
                trackPress = null;
                clearInterval(press.timer);
                const elapsed = Date.now() - press.started;
                record('INFO', 'player.track_release', label + ' ' + elapsed + ' ms');
                if (elapsed < TRACK_HOLD_MS && press.source === current && press.generation === video.generation) {
                    record('INFO', 'player.track_button', press.direction > 0 ? 'next' : 'previous');
                    touched();
                    skip(press.direction);
                }
                return;
            }
            if (trackPress && trackPress.label === label && trackPress.direction === direction) return;
            if (trackPress) {
                clearInterval(trackPress.timer);
                trackPress = null;
            }
            if (!current || !(busy() || video.ended || (front && page === PAGE.PLAYER))) return;
            const press = {label, direction, source:current, generation:video.generation, started:Date.now()};
            trackPress = press;
            const delta = direction * TRACK_SEEK_S;
            press.timer = setInterval(() => {
                if (Date.now() - press.started >= TRACK_HOLD_LIMIT_MS || current !== press.source ||
                    video.generation !== press.generation || !busy() || (!playbackAllowed() && !video.audioOnly)) {
                    clearInterval(press.timer);
                    return;
                }
                if (!video.playing) return;
                if ((delta < 0 && video.position <= 0) ||
                    (delta > 0 && video.duration && video.position + delta >= video.duration - 1)) {
                    clearInterval(press.timer);
                    return;
                }
                touched();
                record('INFO', 'player.track_seek', delta + ' s');
                seek(delta);
                press.generation = video.generation;
            }, TRACK_HOLD_MS);
            if (press.timer.unref) press.timer.unref();
        }
        const watchButton = (iface, field, member) => ctx.signals.watch(iface, '1', {
            [field]: v => trackButton(iface, v && typeof v === 'object' ? v[member] : v),
        }, log).then(s => {
            if (s && s.error) record('WARN', 'vehicle.track_buttons', iface.split('.').pop() + ': ' + s.error);
        }).catch(e => record('WARN', 'vehicle.track_buttons', iface.split('.').pop() + ': ' + e.message));
        wheel.track = trackButton;
        watchButton('de.bmw.infotainment.controlelements.CenterStack', 'statusPushButtonSkip', 'statusPushButtonSkip');
        function toggle() {
            // sound only: pause / resume while driving; parked, Play brings the picture back where the sound is
            if (video.audioOnly && (!playbackAllowed() || !gpuReady())) { video.pause(); return; }
            if (video.audioOnly) { route.taken = false; begin(current, video.position); return; }
            if (!playbackAllowed()) {
                if (current && !video.playing && audioMode() !== 'off' && ctx.settings.get('driveAudio') !== 'stop' && video.input && video.source === current) {
                    // stopped or paused earlier: Play while driving starts the sound only
                    if (video.startAudioOnly(video.position, audioMode())) { say('Sound only while driving.'); return; }
                }
                stop(); say(guard.hint(), 'warn'); return;
            }
            if (video.resolving) return;
            if (video.playing) video.pause();
            else if (current) { route.taken = false; begin(current, video.ended || video.error ? 0 : video.position); }
            else say('Choose a video in Library or YouTube.');
        }
        function seek(delta) {
            if (!current || !video.playing) return;
            const target = Math.max(0, video.position + delta);
            if (video.duration && target >= video.duration - 1) { say('That is past the end of the video.'); return; }
            // It goes on the way it plays (issue #29): the sound only while driving or in the background, the picture
            // on the cluster / HUD while the app itself is not shown. begin() needs the central display.
            const shown = front && gpuReady();
            if (video.audioOnly && (!playbackAllowed() || !shown)) { video.startAudioOnly(target, audioMode()); return; }
            if (!shown && guard.allowed() && mirror.active) { lastVideoBind = 0; video.start(current, target, decodeWidth(), audioMode()); return; }
            begin(current, target);
        }
        function open(next) {
            if (next === PAGE.PLAYER && !current) { say('Choose a video in Library or YouTube.'); return; }
            if (page === PAGE.PLAYER && next !== PAGE.PLAYER && !video.audioOnly) stop();
            if (next !== page) notice = null;
            page = next;
            if (next === PAGE.LIBRARY) rescan();
        }
        function turn(delta) {
            if (page !== PAGE.LIBRARY && page !== PAGE.YOUTUBE) return;
            listPage[page] = media.pageOf(entries(page), (listPage[page] || 0) + delta, PAGE_SIZE).page;
        }
        function recheck() {
            const before = JSON.stringify(video.probeTools());
            rescan(); lastNetworkPoll = 0; lastPhoneRetry = 0;
            say('Checked again: ' + files.length + (files.length === 1 ? ' video' : ' videos') + ', ffmpeg ' + (video.ffmpeg ? 'found' : 'missing') +
                ', yt-dlp ' + (video.resolver ? 'found' : 'missing') + '.');
            record('INFO', 'connection.rechecked', 'files=' + files.length + ' toolsChanged=' + (before !== JSON.stringify(video.probeTools())));
        }
        const actions = {
            play, toggle, seek, open, turn, recheck,
            previous: () => { touched(); skip(-1); },
            next: () => { touched(); skip(1); },
            endMode: cycleEnd,
            full: () => setView(!fullView()),
            controls: touched,
            brighter: () => brightness(1),
            darker: () => brightness(-1),
            brightnessMode,
            rescan: () => { rescan(); say(files.length + (files.length === 1 ? ' video found.' : ' videos found.')); },
            stop: () => { stop(); },
            back: () => open(origin),
            video: (cv, x, y, w, h, radius) => {
                const gpu = ctx.display.gpu;
                // The renderer forgets a buffer it is not told about: bind again every 1.3 s.
                if (boundGpu !== gpu || Date.now() - lastVideoBind >= 1300) {
                    if (rendererRegister(gpu, video.path, ID)) { boundGpu = gpu; lastVideoBind = Date.now(); }
                }
                videoOp(cv, ID, x, y, w, h, radius);
            },
        };

        /* ---------------- phone companion ---------------- */
        const phone = new Companion(ctx.dataDir, {
            youtube: id => {
                links.add(id); listPage[PAGE.YOUTUBE] = 0;
                say('YouTube link received from the phone.');
                record('INFO', 'youtube.link_added', 'videoId=' + id);
            },
            upload: name => {
                importCount++; rescan(); say('Imported ' + name);
                record('INFO', 'phone.upload_completed', 'file=' + name);
            },
            links: () => links.list(),
            removeFile: name => {
                const file = path.join(ctx.dataDir, 'videos', name);
                if (current && current.path === file) { stop(); current = null; if (page === PAGE.PLAYER) page = origin; }
                media.removeImported(ctx.dataDir, name);
                rescan(); say('Deleted ' + name);
                record('INFO', 'phone.file_deleted', 'file=' + name);
            },
            removeLink: id => {
                if (!links.remove(id)) throw new Error('Link not found');
                if (current && current.type === 'youtube' && current.id === id) { stop(); current = null; if (page === PAGE.PLAYER) page = origin; }
                record('INFO', 'youtube.link_removed', 'videoId=' + id);
            },
            fileCount: () => files.length,
            linkCount: () => links.length,
            logCount: () => diagnostics.events.length,
            failure: (event, detail) => record('WARN', event, detail),
            diagnostics: () => {
                record('INFO', 'diagnostics.exported', 'Phone diagnostic JSON requested');
                return diagnostics.snapshot(statusSnapshot());
            },
        }, log);
        function startPhone() {
            lastPhoneRetry = Date.now();
            try { phone.start(); }
            catch (e) { phone.error = e.message; log.warn('[VideoHub] phone server: ' + e.message); }
        }
        startPhone();
        record('INFO', 'phone.server_starting', 'port=' + phone.port);
        rescan();
        function refreshNetwork() {
            if (networkPollPending) return;
            networkPollPending = true;
            readNetworkStatus((error, result) => {
                networkPollPending = false;
                network = error ? {ready:false, error:'Network tool unavailable: ' + error.message} : result;
                lastNetworkReply = Date.now();
                const state = network.ready ? 'ready' : network.error ? 'error:' + safeText(network.error) : 'waiting';
                if (changed('network', state)) record(network.ready ? 'INFO' : 'WARN', 'phone.network_state', state);
            });
        }

        /* ---------------- what the pages show ---------------- */
        function connection() {
            const link = phone.link();
            const fresh = Date.now() - lastNetworkReply < 6000;
            const ready = !!(link && phone.listening && network.ready && fresh);
            const blocked = ready ? '' : phone.error ? phone.error :
                !phone.listening ? 'The phone server is starting.' :
                !link ? 'The MGU has no Wi-Fi address yet. Connect the phone to the car\'s Wi-Fi.' :
                network.error ? 'The network helper (mgu-video-net) does not answer. Reinstall Video Hub from the Store.' :
                network.listening ? 'Opening the Wi-Fi firewall for the phone...' : 'Waiting for the network helper.';
            const audio = audioRow();
            const up = uplink.ownLease();
            const rows = [
                {name:'Phone import', state:ready ? 'ok' : phone.error || network.error ? 'bad' : 'wait',
                    value:ready ? link.replace(/^http:\/\//, '').replace(/\/\?t=.*/, '') + '  ·  ready' : blocked},
                {name:'MODE button', state:wheel.enabled() ? 'ok' : 'off', value:wheel.status},
                {name:'Vehicle', state:playbackAllowed() ? 'ok' : guard.state() === 'moving' ? 'bad' : 'wait',
                    value:speedStatus()},
                {name:'Video renderer', state:gpuReady() ? 'ok' : 'bad',
                    value:gpuReady() ? 'Ready' : ctx.settings.get('renderer') === 'software' ? 'Off: Settings > Renderer is set to Software' : 'Not available (needs idrive7-renderd 2.1.6+)'},
                {name:'ffmpeg', state:video.ffmpeg ? 'ok' : 'bad', value:video.ffmpeg || 'Missing: update Video Hub in the MGU Store (installs mgu-video-ffmpeg)'},
                {name:'yt-dlp', state:video.resolver ? 'ok' : 'wait', value:video.resolver || 'Missing: update Video Hub in the MGU Store (installs mgu-video-ytdlp)'},
                {name:'Internet', state:up && uplink.proxyUrl && uplink.mediaProxyUrl ? 'ok' : 'wait', value:uplink.status()},
                audio,
            ];
            // Every row that is not ready gets something to do behind its chip ('Fix' / 'Wait'): its own
            // remedy where there is one, else a fresh check.
            rows.forEach(r => { if (!r.run && (r.state === 'bad' || r.state === 'wait')) r.run = recheck; });
            const outputs = mirror.rows();
            if (outputs.some(r => r.on)) outputs.filter(r => r.on).forEach(r => rows.push({name:r.name, state:r.state, value:r.value}));
            else rows.push({name:'Cluster / HUD', state:'off', value:'Off (Settings > Also show video on)'});
            return {ready, link, blocked, rows};
        }
        function useCarSpeakers() {
            ctx.settings.set('audio', 'car');
            route.taken = false; routeError = '';
            say(carSocket.serviceUp() ? 'Audio output: car speakers. Start a video to hear it.' :
                'Audio output: car speakers. The audio service is missing: update Video Hub in the MGU Store.', carSocket.serviceUp() ? 'info' : 'warn');
            record('INFO', 'audio.output_changed', 'car (from Connection)');
        }
        function audioRow() {
            const want = ctx.settings.get('audio'), mode = audioMode(), service = carSocket.serviceUp();
            const row = {name:'Audio'};
            if (mode === 'off') return Object.assign(row, {state:'off', value:'Off  ·  tap to play the sound on the car speakers', run:useCarSpeakers});
            if (mode === 'alsa') return video.aplay ? Object.assign(row, {state:'ok', value:'ALSA  ·  ' + video.aplay}) :
                Object.assign(row, {state:'bad', value:'aplay is missing on the MGU: tap Fix to use the car speakers', run:useCarSpeakers});
            if (!service) return Object.assign(row, {state:'bad', value:'Audio service mgu-gamestation-audio missing: update Video Hub in the MGU Store'});
            const via = want === 'alsa' ? ' (ALSA has no aplay here)' : '';
            if (routeError) return Object.assign(row, {state:'bad', value:'Car speakers' + via + '  ·  not connected (' + routeError + ')',
                run:() => { routeError = ''; route.taken = false; say('Car audio is tried again with the next video.'); }});
            return Object.assign(row, {state:'ok', value:'Car speakers' + via + (route.owner ? '  ·  connected' : '  ·  connects when a video plays')});
        }
        function viewModel() {
            if (notice && Date.now() > notice.until) notice = null;
            const m = {page, allowed:playbackAllowed(), lock:guard.state(), lockHint:guard.hint(), notice,
                currentId:current ? current.id : null};
            if (page === PAGE.LIBRARY || page === PAGE.YOUTUBE) {
                m.list = listOf(page); m.list.total = entries(page).length;
                listPage[page] = m.list.page;
            } else if (page === PAGE.PLAYER) {
                const starting = !!video.resolving || (video.playing && !video.audioOnly && video.frames === 0);
                m.player = {title:current ? current.name : '', kind:current ? current.kind : '',
                    status:video.status, error:video.error, position:video.position, duration:video.duration,
                    playing:video.playing, paused:video.paused, ended:video.ended, busy:starting,
                    soundOnly:!!video.audioOnly, showPicture:!!video.audioOnly && playbackAllowed(),
                    nearEnd:!!(video.duration && video.position + 15 >= video.duration - 1),
                    picture:gpuReady() && !video.audioOnly && video.fd !== null && video.frames > 0, warning:video.warning,
                    full:fullView(), controls:Date.now() < controlsUntil || !video.playing || video.paused,
                    list:playlistSize(), afterEnd:END_LABEL[endMode()], repeat:endMode() !== 'stop',
                    brightness:picture.label(), brightnessMode:picture.mode,
                    fps:video.playing && !video.audioOnly && video.fps ? Math.round(video.fps) : 0,
                    screens:[{name:'CID', state:gpuReady() ? 'ok' : 'bad'}].concat(mirror.rows().filter(r => r.on)
                        .map(r => ({name:r.name, state:r.state})))};
            } else {
                m.connection = connection();
                if (page === PAGE.LOGS) m.logs = {link:phone.link('/diagnostics.json'), events:diagnostics.recent(10), total:diagnostics.events.length};
            }
            return m;
        }
        function statusSnapshot() {
            return {
                capabilities:{rendererV4:gpuReady(), ffmpeg:!!video.ffmpeg, ytDlp:!!video.resolver, aplay:!!video.aplay, carAudioService:carSocket.serviceUp()},
                audio:{setting:ctx.settings.get('audio'), mode:audioMode(), route:safeText(route.info.state || ''), error:safeText(routeError)},
                uplink:{state:uplink.status(), appLease:!!uplink.ownLease()},
                phone:{serverListening:phone.listening, hasAddress:!!phone.currentHost(), firewallReady:!!network.ready,
                    firewallError:safeText(network.error || phone.error || '')},
                modeButton:safeText(wheel.status),
                vehicle:{speedState:speedStatus(), playbackAllowed:playbackAllowed()},
                mirror:{mode:mirror.mode, active:mirror.active, connected:mirror.ready, targets:safeText(mirror.cr ? mirror.cr.targets : ''),
                    outputs:mirror.rows().map(r => ({name:r.key, state:r.state, value:safeText(r.value)}))},
                player:{status:safeText(video.status), error:safeText(video.error), warning:safeText(video.warning), frames:video.frames,
                    sourceType:current ? current.type : null, playing:video.playing, paused:video.paused,
                    position:Math.round(video.position), duration:video.duration},
                library:{files:files.length, youtubeLinks:links.length, imports:importCount},
            };
        }
        function logStates() {
            const uplinkState = uplink.status();
            if (changed('uplink', uplinkState)) record(uplink.ownLease() ? 'INFO' : 'WARN', 'uplink.state', uplinkState);
            if (uplink.error && changed('uplinkError', uplink.error)) record('ERROR', 'uplink.proxy_failed', uplink.error);
            if (phone.error && changed('phoneError', phone.error)) record('ERROR', 'phone.server_error', phone.error);
            if (changed('phoneAddress', !!phone.currentHost())) record('INFO', 'phone.address', phone.host ? 'Private address available' : 'No private address');
            const renderer = gpuReady();
            if (changed('renderer', renderer)) record(renderer ? 'INFO' : 'WARN', 'renderer.state', renderer ? 'READY' : 'NOT AVAILABLE');
            const vehicle = speedStatus();
            if (changed('vehicle', vehicle)) record(playbackAllowed() ? 'INFO' : 'WARN', 'vehicle.speed_state', vehicle);
        }

        /* ---------------- the HMI's bar, the header's tabs ---------------- */
        ctx.ui.onClick('BTN_PAGE', () => {
            const next = (Math.min(page, PAGE.CONNECTION) + 1) % 4;
            open(next === PAGE.PLAYER && !current ? PAGE.CONNECTION : next);
        });
        ctx.ui.onClick('BTN_ACTION', () => {
            if (page === PAGE.PLAYER || current) toggle();
            else play(listOf(page <= PAGE.YOUTUBE ? page : PAGE.LIBRARY).items[0]);
        });
        ctx.ui.onClick('BTN_BACK', () => {
            if (page === PAGE.PLAYER && fullView()) { setView(false); return; }
            if (page === PAGE.LOGS) open(PAGE.CONNECTION);
            else if (page === PAGE.PLAYER) open(origin);
            else open(PAGE.LIBRARY);
        });
        ctx.ui.onClick('BTN_AUDIO_EQ', () => openEq(ctx).catch(e => say(String(e.message || e), 'warn')));
        if (typeof ctx.onTab === 'function') ctx.onTab(i => open(i));

        process.on('exit', () => {
            record('INFO', 'app.exiting', 'Stopping video and companion');
            stop(); mirror.close(); phone.stop(); uplink.stop(); diagnostics.flush();
        });

        /** What must also happen while the screen is hidden (the drawing loop then stops). */
        function housekeeping() {
            // Stale or missing speed must fail closed, even without another signal event.
            if (!playbackAllowed()) halt(guard.hint(),
                guard.fresh() ? 'safety.playback_stopped' : 'safety.signal_stale');
            if (!front && foreground()) front = true;
            resume.save(video, false);
            resumeOnMode();
            checkMediaReturn();
            atEnd();
            if (!front) background(); else backInFront();
            // Cluster / HUD: only while a video plays (or is paused) on the Player page and the car is parked.
            mirror.configure(ctx.settings.get('mirror'));
            mirror.setActive(guard.allowed() && page === PAGE.PLAYER && video.playing && !video.audioOnly && !!current, guard.allowed() ? 'player closed' : guard.hint());
            mirror.tick();
        }
        const keeper = setInterval(housekeeping, HOUSEKEEPING_MS);
        if (keeper.unref) keeper.unref();

        ctx.loop('MAIN', 12, () => {
            const now = Date.now();
            if (now - lastNetworkPoll > 2500) { lastNetworkPoll = now; refreshNetwork(); }
            // The phone server could not listen (port still held by an old instance): try again.
            if (!phone.http && now - lastPhoneRetry > 5000) startPhone();
            housekeeping();
            if (now - lastStatePoll > 3000) { lastStatePoll = now; logStates(); }
            if (now - lastScan > 15000 && page === PAGE.LIBRARY) rescan();
            const m = viewModel();
            // Full screen: the video alone on the whole screen (no header, bar or HMI column) while it shows
            if (typeof ctx.bare === 'function') ctx.bare(page === PAGE.PLAYER && fullView() && !!m.player && m.player.picture);
            const cv = ui.draw(ctx.canvas(W, H), ctx.theme(), m, actions);
            return ctx.ui.image('MAIN_GFX', cv);
        });
}
