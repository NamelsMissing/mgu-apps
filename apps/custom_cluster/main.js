'use strict';
/**
 * Custom Cluster 0.10.0 - KOMBI-only test control and lightweight main status page.
 * Stock is the default. Real values only can reach cluster-render; emulator
 * and demo values stay exclusively on the centre-screen preview.
 */
const mgu = require('./kit/mgu');
const Car = require('./kit/car');
const G = require('./kit/gauges');
const { ClusterLayers } = require('./cluster_layers.js');
const { WazeControl } = require('./waze_control.js');
const { resolveColor, resolve6WBColor, colorHex, sixwbThemeOf } = require('./cluster_colors.js');
const QR = require('./cluster_diagnostics.js');
const { LiveLog } = require('./live_log.js');
const { renderMainPage } = require('./main_page.js');
const DRIVE_NAMES = { comfort: 'Comfort', sport: 'Sport', eco: 'ECO PRO', adaptive: 'Adaptive', unknown: 'unknown', unavailable: 'not available' };
const { BackgroundStatus } = require('./background_status.js');
const { CentreMedia, PROFILES, profileFor } = require('./centre_media.js');
const { resolveRpm, RpmLearner } = require('./rpm_scale.js');
const CENTRE_VIEWS = ['auto', 'map', 'animation', 'closed'];
const RPM_DEFAULT = { sixwb: 5000, fseries: 5000 };   // the layouts' own diesel scale; others 6000
function ageText(age) { return age == null ? 'no sample' : age + 's old'; }
function testSummary(st) {
    return 'selector=' + (st.gearLabel || st.gearPosition || '?') +
        ' speed=' + st.speedKmh + ' rpm=' + st.engineRpm +
        ' ages=' + st.speedAgeSeconds + '/' + st.rpmAgeSeconds + 's' +
        ' panel=' + (st.panelActive ? 'active' : 'off') +
        ' slot=' + st.panelTargetState +
        ' release=' + (st.recoveryRequestedAt ? (st.releaseConfirmed ? 'confirmed' : 'pending') : 'n/a');
}

mgu.run({
    async start(ctx) {
        const { settings, log: baseLog, ui } = ctx;
        const liveLog = new LiveLog(1200, 96, 15);
        const diskJournal = QR.startJournal(ctx);
        const journal = {
            get path() { return diskJournal.path; },
            get error() { return diskJournal.error; },
            write(message) {
                liveLog.append(message); // always capture, even if disk I/O fails
                return diskJournal.write(message);
            },
            reset() { liveLog.clear(); diskJournal.reset(); },
        };
        const log = Object.create(baseLog);
        ['info', 'warn', 'error', 'debug'].forEach(level => {
            log[level] = (...args) => {
                const msg = args.map(a => String(a && a.message || a)).join(' ');
                // UI events and renderer states already have explicit trace entries.
                if (level !== 'debug' && !(level === 'info' &&
                    /^(cluster ui:|panel layer |panel target |panel test:|cluster log export )/.test(msg)))
                    journal.write(level.toUpperCase() + ' ' + msg);
                if (typeof baseLog[level] === 'function') baseLog[level].apply(baseLog, args);
            };
        });
        const car = new Car(Object.assign({}, ctx, { log }), ['rpm', 'speed', 'temps', 'gear'], { pollMs: 3000 }); // 3 s getter heartbeat: driving mode needs fresh speed/RPM
        const cluster = new ClusterLayers(log);
        cluster.setTraceSink((line) => {
            // tracePanel already carries a UTC timestamp: avoid printing it twice.
            journal.write('PANEL ' + line.replace(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z\s+/, ''));
            // Always save a separate full text snapshot when a real panel
            // attempt ENDS, regardless of whether QR Logs was ever opened.
            if (line.indexOf('restore requested:') >= 0)
                saveTxt('automatic after KOMBI release');
        });
        const waze = new WazeControl(log);
        // 0.9.0: rev-counter scale learned once (diesel / petrol), centre animation (GIF).
        const rpmLearner = new RpmLearner(ctx.dataDir, log);
        const media = new CentreMedia({ dataDir: ctx.dataDir, log });
        let mediaEntry = null, mediaLoading = false, mediaWanted = '', mediaNotice = '';
        cluster.setCentreSource(() => mediaEntry);
        // 0.10.0: quality steps down by itself when the renderer cannot take the animation.
        let qualityDrop = 0, qualityWhy = '', mediaAsked = '';
        const guardFile = ctx.dataDir + '/centre-guard.json';
        try { const g = JSON.parse(require('fs').readFileSync(guardFile, 'utf8')); if (g.drop > 0 && g.drop < 4) { qualityDrop = g.drop; qualityWhy = g.why; } } catch (_) {}
        cluster.centreFault = (why, keep) => {
            // The next profile that is really smaller than what was refused.
            const size = mediaEntry && mediaEntry.meta ? mediaEntry.meta.memory * 0.9 : Infinity, choice = settings.get('centreQuality') || 'auto';
            let next = qualityDrop + 1;
            while (profileFor(choice, next) && PROFILES[profileFor(choice, next)].budget >= size) next++;
            if (!profileFor(choice, next)) { qualityWhy = why + ' (no smaller profile, tried again later)'; return; }
            qualityDrop = next; qualityWhy = why;
            journal.write('CENTRE quality one step down: ' + why);
            if (keep) { try { require('fs').writeFileSync(guardFile, JSON.stringify({ drop: qualityDrop, why, at: new Date().toISOString() })); } catch (_) {} }
        };
        function centreProfile() { return profileFor(settings.get('centreQuality') || 'auto', qualityDrop) || 'performance'; }
        const background = new BackgroundStatus({ dir: ctx.dataDir, file: 'custom-cluster-background.json',
            version: (ctx.spec && ctx.spec.version) || '', startReason: ctx.app && ctx.app.startReason });
        let qrReport = null, qrPage = 0, qrMatrix = null, qrError = '', qrNotice = '';
        let clearArmedUntil = 0;
        let lastJournalStateAt = 0, lastUiError = '', testNotice = 'Select a layout, then test on KOMBI.';
        let txtPaths = [], txtError = '', txtReason = 'No manual text export yet';
        function saveTxt(reason) {
            try {
                const content = QR.snapshot(ctx, cluster, waze.status,
                    uiEvents.join('\n'));
                const paths = QR.save(ctx, content);
                txtPaths = paths;
                txtError = paths.length ? '' : 'No writable app/USB directory';
                txtReason = reason;
                journal.write('TEXT EXPORT ' + reason + ' path=' + paths.join('; ') +
                    (txtError ? ' ERROR=' + txtError : ''));
                return paths;
            } catch (e) {
                txtError = String(e && (e.code || e.message) || e);
                txtPaths = [];
                journal.write('TEXT EXPORT FAILED ' + reason + ': ' + txtError);
                return [];
            }
        }
        journal.write('App started; auto log path=' + (journal.path || 'unavailable'));
        // On this ID7 firmware opening a second RHMI canvas state can silently
        // fail. Keep the working MAIN HMI state and switch its content instead.
        let currentPage = 'MAIN';
        const uiEvents = [];
        function uiEvent(event) {
            uiEvents.push(new Date().toISOString() + ' ' + event);
            if (uiEvents.length > 40) uiEvents.shift();
            log.info('cluster ui: ' + event);
            journal.write('HMI ' + event);
        }
        function updateButtons() {
            // Reflect the current actions in the real HMI bar and its GPU bar.
            // Settings remains the firmware-managed Settings button.
            if (currentPage === 'LIVE_LOGS') {
                ui.text('BTN_TEST', 'Back to cluster');
                ui.text('BTN_DIAG', 'Older');
                ui.text('BTN_QR', 'Newer');
                ui.text('BTN_LOG', 'Latest');
                return;
            }
            ui.text('BTN_LOG', currentPage === 'DIAGNOSTICS' ? 'Animation' : 'Live Logs');
            ui.text('BTN_TEST', currentPage === 'DIAGNOSTICS' ? 'Restore BMW' :
                currentPage === 'MAIN' ?
                    'Test KOMBI' :
                    'Back to cluster');
            ui.text('BTN_DIAG', currentPage === 'QR_REPORT' ?
                (clearArmedUntil > Date.now() ? 'Confirm delete' : 'Delete logs') :
                currentPage === 'DIAGNOSTICS' ? 'Back to cluster' : 'Diagnostics');
            ui.text('BTN_QR', currentPage === 'DIAGNOSTICS' ? 'Save TXT' :
                currentPage === 'QR_REPORT' ? 'Next QR page' : 'QR logs');
        }
        function showPage(name) {
            if (currentPage !== name) clearArmedUntil = 0;
            currentPage = name;
            if (name === 'LIVE_LOGS') liveLog.latest();
            uiEvent('in-page ' + name);
            updateButtons();
        }
        ui.onVisible((name, visible) => {
            uiEvent(name + (visible ? ' visible' : ' hidden'));
            if (name === 'MAIN' && visible) background.seen();
            // A fresh entry from the app tile, Home, or Settings must always
            // show the preview. All secondary views now live inside MAIN;
            // there are no hidden RHMI states that can steal focus.
            if (name === 'MAIN' && visible) showPage('MAIN');
        });

        function rpmScale() {
            return resolveRpm(settings.get('rpmScale'), rpmLearner.max, RPM_DEFAULT[settings.get('layout')] || 6000);
        }
        function centreView() {
            const v = settings.get('centreView');
            return CENTRE_VIEWS.indexOf(v) >= 0 ? v : 'auto';
        }
        /** Is the centre animation in use with the current settings? */
        function centreWanted() {
            const v = centreView(), layout = settings.get('layout');
            return layout !== 'stock' && (v === 'animation' || (v === 'auto' && layout === 'fseries'));
        }
        /** Decode the chosen GIF off the 250 ms loop; the KOMBI layer picks it up when ready. */
        function loadMedia(why) {
            if (!centreWanted()) { mediaWanted = ''; return; }
            const legacy = cluster.centreCaps && cluster.centreCaps() === false, profile = legacy ? 'legacy' : centreProfile();
            const want = String(settings.get('centreAnim') || 'own') + '|' + (settings.get('centreRotate') ? media.rotation : 0) + '|' + profile;
            if (why !== 'usb' && want === mediaAsked && (mediaLoading || mediaEntry || mediaWanted === want)) return;
            mediaAsked = want; mediaLoading = true;
            if (!legacy) {
                // Decoded and compressed in a child process; the KOMBI keeps the old picture until it is ready.
                media.prepare(String(settings.get('centreAnim') || 'own'), !!settings.get('centreRotate'), profile).then((entry) => {
                    if (!entry || mediaAsked !== want) return;
                    mediaEntry = entry; mediaWanted = want; mediaLoading = false;
                    mediaNotice = media.error ? 'Centre: ' + media.error : '';
                    journal.write('CENTRE ' + media.status + ' profile=' + profile + ' MB=' + (entry.meta.memory / 1e6).toFixed(1) + (media.error ? ' | ' + media.error : '') + ' (' + why + ')');
                }).catch((e) => {
                    if (mediaAsked !== want) return;
                    mediaLoading = false; mediaWanted = want;
                    mediaNotice = 'Centre animation failed: ' + String(e && e.message || e);
                    journal.write('CENTRE FAILED ' + mediaNotice);
                });
                return;
            }
            media.cancel();
            setTimeout(() => {
                try {
                    mediaEntry = media.load(String(settings.get('centreAnim') || 'own'), !!settings.get('centreRotate'));
                    mediaWanted = want;
                    mediaNotice = media.error ? 'Centre: ' + media.error : '';
                    journal.write('CENTRE ' + media.status + (media.error ? ' | ' + media.error : '') + ' (' + why + ')');
                } catch (e) {
                    mediaNotice = 'Centre animation failed: ' + String(e && e.message || e);
                    journal.write('CENTRE FAILED ' + mediaNotice);
                } finally { mediaLoading = false; }
            }, 50);
        }
        function syncSettings() {
            cluster.settings({ layout: settings.get('layout'), accent: settings.get('accent'),
                sixwbTheme: settings.get('sixwbTheme'), sixwbColorSource: settings.get('sixwbColorSource'),
                colorMode: settings.get('colorMode'), rgbRed: settings.get('rgbRed'),
                rgbGreen: settings.get('rgbGreen'), rgbBlue: settings.get('rgbBlue'),
                colorBrightness: settings.get('colorBrightness'), cycleSeconds: settings.get('cycleSeconds'),
                wazeMap: settings.get('wazeMap'),
                enablePanelTests: !!settings.get('enablePanelTests'),
                kombiAuto: ['parked', 'always'].indexOf(settings.get('kombiAuto')) >= 0 ? settings.get('kombiAuto') : 'off',
                ambient1: settings.get('ambient1'), ambient2: settings.get('ambient2'), ambient3: settings.get('ambient3'),
                ambient4: settings.get('ambient4'), ambient5: settings.get('ambient5'), ambient6: settings.get('ambient6'),
                ambient7: settings.get('ambient7'), ambient8: settings.get('ambient8'), ambient9: settings.get('ambient9'),
                ambient10: settings.get('ambient10'), ambient11: settings.get('ambient11'), ambient12: settings.get('ambient12'),
                gearDisplay: ['selector', 'gear_estimate'].indexOf(settings.get('gearDisplay')) >= 0 ? settings.get('gearDisplay') : 'gear',
                coverOriginal: settings.get('coverOriginal') !== false,
                centreView: centreView(),
                centreMotion: ['always', 'hide'].indexOf(settings.get('centreMotion')) >= 0 ? settings.get('centreMotion') : 'parked',
                centreAnim: String(settings.get('centreAnim') || 'own'),
                centreFollow: settings.get('centreFollow') === 'time' ? 'time' : 'rpm',
                centreFullRpm: String(settings.get('centreFullRpm') || 'auto'),
                centreGlow: settings.get('centreGlow') !== false,
                centreSmooth: ['direct', 'soft'].indexOf(settings.get('centreSmooth')) >= 0 ? settings.get('centreSmooth') : 'needle',
                centreBlend: ['on', 'off'].indexOf(settings.get('centreBlend')) >= 0 ? settings.get('centreBlend') : 'auto',
                centreHz: PROFILES[centreProfile()].hz,
                tankLitres: Number(settings.get('tankLitres')) || 59,
                rpm: rpmScale(),
                intro: 'off', // 0.7.2: disabled after the KOMBI restart in 0.7.1
                needleSweep: settings.get('needleSweep') !== false,
                panelTestMode: 'selected_layout', panelTarget: 'panel' });
            waze.setChoice(settings.get('wazeMap'));
            loadMedia('settings');
        }
        syncSettings();
        let qualityChoice = settings.get('centreQuality');
        settings.onChange(() => {
            if (settings.get('centreQuality') !== qualityChoice) {     // a new choice starts without old step-downs
                qualityChoice = settings.get('centreQuality'); qualityDrop = 0; qualityWhy = '';
                try { require('fs').unlinkSync(guardFile); } catch (_) {}
            }
            syncSettings();
            updateButtons();
            journal.write('Settings: layout=' + settings.get('layout') +
                ' panelOptIn=' + !!settings.get('enablePanelTests') +
                ' cover=' + (settings.get('coverOriginal') !== false) +
                ' test=selected_layout target=panel');
            testNotice = 'Settings changed. Test KOMBI uses the selected layout.';
        });
        // Preview data may be demo/emulator values; only real ones reach the cluster.
        let previewData = null;
        car.onSample((d) => {
            previewData = d;
            if (d.demo) return;
            // A petrol engine seen above 5300 rpm switches the automatic rev-counter scale (once, saved).
            if (rpmLearner.feed(d.rpm) && settings.get('rpmScale') !== 'diesel' && settings.get('rpmScale') !== 'petrol' &&
                settings.get('rpmScale') !== 'high') syncSettings();
            cluster.sample(d);
        });
        if (ctx.signals && typeof ctx.signals.watch === 'function') {
            // Switch-off guard: no new layout while the car switches on/off, release at switch-off (read-only).
            Promise.resolve().then(() => ctx.signals.watch('de.bmw.infrastructure.VehicleCondition', '1', {
                VehicleCondition: (value) => cluster.setVehicleState(value),
            }, log)).catch((e) => log.warn('Vehicle state: ' + (e && e.message || e)));
            // Fuel for the small gauge of the round-dial layout: litres, 255 = no value (read-only).
            Promise.resolve().then(() => ctx.signals.watch('de.bmw.infotainment.KombiIF', '1', {
                statusRangeTankStatus: (value) => {
                    const f = value && value.fluidLevelFuelTank;
                    cluster.setFuel(typeof f === 'number' && f >= 0 && f < 255 ? f : null);
                },
            }, log, { pollMs: 10000 })).catch((e) => log.warn('Fuel level: ' + (e && e.message || e)));
        }
        // Driving mode (read-only FES) for colour "Follow driving mode". Optional:
        // without it the colour stays Comfort.
        // Ambient light colour slot (read-only) for colour "Follow ambient lighting".
        // The car reports the BMW menu slot FARBAUSWAHL_1..12, not RGB.
        let ambientName = 'unavailable';
        if (ctx.signals && typeof ctx.signals.watch === 'function') {
            Promise.resolve().then(() => ctx.signals.watch('de.bmw.infotainment.misc.ComfortFunctionIuK', '1', {
                statusAmbientLightInteriorColour: (value) => {
                    const raw = value && value.statusMenuAmbientePanoramicRoofInteriorLighting;
                    const m = /^FARBAUSWAHL_(\d+)$/.exec(String(raw)), n = m ? Number(m[1]) : Number(raw);
                    const slot = Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
                    ambientName = slot ? 'slot ' + slot : 'unknown';
                    cluster.setAmbientSlot(slot);
                },
            }, log, { pollMs: 5000 })).catch((e) => log.warn('Ambient colour: ' + (e && e.message || e)));
        }
        let driveModeName = 'unavailable';
        if (ctx.signals && typeof ctx.signals.watch === 'function') {
            const modeOf = (value) => {
                const raw = value && value.actualValueModeDrivingExperience;
                if (typeof raw !== 'string' && typeof raw !== 'number') return null;
                const name = String(raw).trim().toUpperCase(), code = Number(name);
                if (name.indexOf('SPORT') >= 0 || name.indexOf('BOOST') >= 0 || [1, 2, 3, 15, 16, 23, 28].indexOf(code) >= 0) return 'sport';
                if (name.indexOf('ECO') >= 0 || [7, 8, 9].indexOf(code) >= 0) return 'eco';
                if (name.indexOf('ADAPT') >= 0 || code === 10) return 'adaptive';
                if (name.indexOf('COMFORT') >= 0 || [4, 5, 6].indexOf(code) >= 0) return 'comfort';
                return null;
            };
            Promise.resolve().then(() => ctx.signals.watch('de.bmw.infotainment.drivingexcitement.FES', '1', {
                statusFESVehicleDynamicSwitchHMI: (value) => {
                    const mode = modeOf(value);
                    driveModeName = mode || 'unknown';
                    cluster.setDriveMode(mode);
                },
            }, log, { pollMs: 2500 })).catch((e) => log.warn('FES driving mode: ' + (e && e.message || e)));
        }
        ui.onClick('BTN_TEST', () => {
            if (currentPage === 'DIAGNOSTICS') {
                uiEvent('manual Restore BMW requested');
                cluster.restoreOriginal(); // trace sink saves a TXT report automatically
                return;
            }
            if (currentPage !== 'MAIN') return showPage('MAIN');
            if (!settings.get('enablePanelTests')) {
                testNotice = 'Enable experimental KOMBI tests in Settings first.';
                journal.write('TEST BLOCKED ' + testNotice);
                return;
            }
            if (settings.get('layout') === 'stock') {
                cluster.restoreOriginal();
                testNotice = 'BMW original selected: custom graphics released.';
                return;
            }
            uiEvent('parked test clicked');
            journal.write('TEST REQUEST ' + testSummary(cluster.status()));
            diskJournal.write('TEST REQUEST details=' + JSON.stringify(cluster.status()));
            const enabled = cluster.armPanel();
            const result = cluster.status();
            journal.write('TEST RESULT armed=' + enabled + ' | ' + testSummary(result));
            journal.write('TEST REASON ' + result.disarmReason);
            diskJournal.write('TEST RESULT details=' + JSON.stringify(result));
            testNotice = enabled ? 'Selected layout requested on KOMBI (max 12 s).' :
                result.disarmReason;
            log.info('panel test: ' + (enabled ? 'armed for 12 s' : cluster.status().disarmReason));
        });
        ui.onClick('BTN_DIAG', () => {
            if (currentPage === 'LIVE_LOGS') return liveLog.move(-12);
            if (currentPage === 'QR_REPORT') return deleteLogs();
            if (currentPage === 'DIAGNOSTICS') return showPage('MAIN');
            uiEvent('show diagnostics in main state');
            cluster.pollStatus(true);
            return showPage('DIAGNOSTICS');
        });
        // The QR view uses the same proven MAIN HMI state; a new report captures
        // the current renderer state, including any running test.
        function captureQr() {
            try {
                uiEvent('capture QR report');
                qrNotice = '';
                clearArmedUntil = 0;
                updateButtons();
                cluster.pollStatus(true);
                qrReport = QR.report(ctx, cluster, waze.status, uiEvents.join('\n'));
                qrPage = 0;
                qrMatrix = QR.matrix(qrReport.pages[qrPage]);
                qrError = '';
                log.info('cluster log export ' + qrReport.id + ': ' + qrReport.pages.length +
                    ' QR pages; saved to ' + qrReport.storedAt.join(', '));
                journal.write('QR snapshot ' + qrReport.id + ' saved=' + qrReport.storedAt.join(', '));
            } catch (e) {
                qrReport = null;
                qrMatrix = null;
                qrError = String(e && e.message || e);
                log.warn('cluster QR: ' + qrError);
            }
        }
        function deleteLogs() {
            const now = Date.now();
            if (clearArmedUntil <= now) {
                clearArmedUntil = now + 8000;
                qrNotice = 'Press Confirm delete within 8 seconds to clear local Custom Cluster logs.';
                uiEvent('delete logs confirmation requested');
                updateButtons();
                return;
            }
            clearArmedUntil = 0;
            const result = QR.clearSaved(ctx);
            qrReport = null;
            qrMatrix = null;
            qrPage = 0;
            qrError = '';
            uiEvents.length = 0;
            cluster.clearHistory();
            journal.reset();
            txtPaths = [];
            txtError = '';
            txtReason = 'Logs were cleared';
            qrNotice = 'Deleted ' + result.deleted + ' local log file(s).' +
                (result.errors.length ? ' Errors: ' + result.errors.join('; ').slice(0, 85) : '') +
                ' USB copies were kept.';
            uiEvent('local diagnostic exports deleted: ' + result.deleted);
            log.info('cluster QR: ' + qrNotice);
            updateButtons();
        }
        const openQr = () => { uiEvent('show QR in main state'); captureQr(); return showPage('QR_REPORT'); };
        ui.onClick('BTN_QR', () => {
            if (currentPage === 'LIVE_LOGS') return liveLog.move(12);
            if (currentPage === 'DIAGNOSTICS') return saveTxt('manual Save TXT button');
            return currentPage === 'QR_REPORT' ? nextQrPage() : openQr();
        });
        ui.onClick('BTN_LOG', () => {
            if (currentPage === 'LIVE_LOGS') return liveLog.latest();
            if (currentPage === 'DIAGNOSTICS') return showPage('ANIMATION');
            cluster.pollStatus(true);
            return showPage('LIVE_LOGS');
        });
        // Same touch gesture as the Heating Comfort console; the native
        // Older/Newer buttons also work with the rotary controller.
        let logTouchY = null;
        if (typeof ctx.onTouch === 'function') ctx.onTouch((phase, x, y) => {
            if (currentPage !== 'LIVE_LOGS') { logTouchY = null; return; }
            if (phase === 1 && x >= 35 && x <= 1565 && y >= 105 && y <= 480) logTouchY = y;
            else if (phase === 3 && logTouchY !== null) {
                const dy = y - logTouchY;
                if (Math.abs(dy) > 18) liveLog.move(-Math.round(dy / 24));
                logTouchY = null;
            }
        });
        function nextQrPage() {
            uiEvent('QR next page');
            if (!qrReport || !qrReport.pages.length) return captureQr();
            try {
                qrPage = (qrPage + 1) % qrReport.pages.length;
                qrMatrix = QR.matrix(qrReport.pages[qrPage]);
                qrError = '';
            } catch (e) {
                qrError = String(e && e.message || e);
                qrMatrix = null;
                log.warn('cluster QR page: ' + qrError);
            }
        }

        // GIFs on a USB stick are copied into the app once (folder custom_cluster), then played.
        let lastUsbScan = 0, wasShown = false;
        const cleanup = setInterval(() => {
            const tickNow = Date.now();
            if (centreWanted()) loadMedia('profile');      // renderer (dis)connected, quality stepped down
            if (centreWanted() && settings.get('centreAnim') === 'own' && tickNow - lastUsbScan >= 20000) {
                lastUsbScan = tickNow;
                try {
                    const n = media.importUsb();
                    if (n) { mediaNotice = n + ' GIF(s) copied from USB'; loadMedia('usb'); }
                } catch (e) { log.warn('USB GIF import: ' + (e && e.message || e)); }
            }
            const shownNow = cluster.status().panelActive;
            if (wasShown && !shownNow && settings.get('centreRotate') && centreWanted()) { media.next(); loadMedia('next GIF'); }
            wasShown = shownNow;
            if (clearArmedUntil && Date.now() >= clearArmedUntil) {
                clearArmedUntil = 0;
                qrNotice = 'Delete confirmation expired; no logs removed.';
                updateButtons();
            }
            cluster.observeVehicle(car.data());
            cluster.autoTick();
            cluster.apply();
            cluster.pollStatus(false);
            const now = Date.now();
            const bs = cluster.status();
            background.update({ layout: bs.layout, kombiAuto: bs.autoMode, kombiAutoState: bs.autoReason,
                kombiShown: bs.panelActive, selector: bs.gearPosition, speedKmh: bs.speedKmh,
                rendererReady: bs.ready });
            if (now - lastJournalStateAt >= 15000) {
                lastJournalStateAt = now;
                const st = cluster.status();
                journal.write('STATE layout=' + st.layout + ' selector=' + st.gearPosition +
                    ' speed=' + st.speedKmh + ' rpm=' + st.engineRpm + ' rpmRate=' + st.rpmRate + (st.centreShown ? ' centre=' + st.centrePos + '/' + st.centreFrames + ' sent=' + st.centreRate : '') +
                    ' sampleAge=' + st.sampleAgeSeconds + 's speedAge=' + st.speedAgeSeconds +
                    's rpmAge=' + st.rpmAgeSeconds + 's guard=' + st.testGuard +
                    ' panel=' + st.panelActive + ' layer=' + st.panelLayer +
                    ' slot=' + st.panelTargetState + ' renderer=' + st.rendererBackend);
            }
        }, 250);
        process.once('exit', () => {
            journal.write('App process closing');
            clearInterval(cleanup); media.cancel(); cluster.close();
        });
        // MainApp's shutdown: release our KOMBI layers first, so nothing is left for a replay.
        if (typeof ctx.onShutdown === 'function') ctx.onShutdown(() => new Promise((resolve) => {
            journal.write('Shutdown requested: releasing KOMBI layers');
            clearInterval(cleanup);
            media.cancel();
            try { cluster.close(); } catch (_) {}
            setTimeout(resolve, 300);
        }));

        function renderLiveLogs(target) {
            const t = ctx.theme();
            const cv = ctx.canvas(1600, 520).clear(t.bg);
            const page = liveLog.view();
            G.frame(cv, t, ['Custom Cluster', 'Live Logs'], 0,
                [{ text: page.following ? 'LIVE' : 'HISTORY' }]);
            cv.text('Current session  |  ' + new Date(liveLog.startedAt).toISOString().slice(11, 19) +
                ' UTC  |  Lines ' + page.start + '-' + page.end + ' / ' + page.total,
                48, 76, 23, t.text, { literal: true });
            cv.text(page.following ? 'Following newest events' : 'Paused on older events',
                1095, 76, 18, page.following ? '#2fd27a' : t.warn);
            if (!page.lines.length) cv.text('Waiting for diagnostic events...', 48, 130, 22, t.dim);
            page.lines.forEach((line, i) => {
                const color = /\b(?:ERROR|WARN|FAILED|refused|stale|NOT verified)\b/i.test(line) ? t.warn : t.text;
                cv.text(line, 48, 111 + i * 24, 20, color, { literal: true });
            });
            cv.text('Older / Newer: scroll 12 lines  |  Latest: follow log  |  New app process: new log',
                48, 496, 18, t.dim);
            if (page.dropped) cv.text('Oldest lines rotated: ' + page.dropped, 1200, 496, 16, t.dim);
            return ui.image(target, cv);
        }

        function renderQr(target) {
            const t = ctx.theme();
            const cv = ctx.canvas(1600, 520).clear(t.bg);
            G.frame(cv, t, ['Custom Cluster', 'QR diagnostics'], 0, [{ text: 'OFFLINE LOG' }]);
            if (!qrReport || !qrMatrix) {
                cv.text(qrNotice ? 'Custom Cluster logs' : 'QR export unavailable',
                    60, 130, 37, qrNotice ? t.text : t.warn, { font: 'bold' });
                cv.text((qrNotice || 'Error: ' + (qrError || 'No report generated')).slice(0, 125),
                    60, 200, 23, t.text);
                cv.text('Press Next QR page to create a new report, or Back to cluster.',
                    60, 270, 24, t.dim);
                return ui.image(target, cv);
            }
            cv.text('Cluster diagnostic QR export', 60, 98, 37, t.text, { font: 'bold' });
            cv.text('Page ' + (qrPage + 1) + ' / ' + qrReport.pages.length +
                '   Report ' + qrReport.id, 60, 151, 27, t.text);
            cv.text('Photograph/scan every page in order.', 60, 215, 25, t.dim);
            cv.text('Next QR page cycles through all pages.', 60, 257, 22, t.dim);
            cv.text('Use Back to cluster at any time.', 60, 301, 22, t.dim);
            cv.text('Auto TXT: ' + (journal.path || 'unavailable').slice(-99),
                60, 346, 15, t.dim);
            cv.text('To decode: tools/decode_custom_cluster_logs.py', 60, 407, 18, t.text);
            cv.text((qrNotice || 'Delete logs clears local app exports only (USB untouched).').slice(0, 100),
                60, 453, 19, qrNotice ? t.warn : t.dim);
            try { QR.draw(cv, qrMatrix, 1080, 75, 395); }
            catch (e) { cv.text('QR image error: ' + String(e.message).slice(0, 58), 60, 459, 20, t.warn); }
            return ui.image(target, cv);
        }

        /** 0.10.0: what the centre animation really does (Diagnostics -> Animation). */
        function renderAnimation(target) {
            const t = ctx.theme(), cv = ctx.canvas(1600, 520).clear(t.bg), st = cluster.status();
            const e = mediaEntry, m = e && e.meta, choice = settings.get('centreQuality') || 'auto';
            G.frame(cv, t, ['Custom Cluster', 'Animation'], 0, [{ text: st.centreShown ? 'IN KOMBI' : 'NOT SHOWN' }]);
            const rows = m ? [
                ['File', e.name + '  (' + e.source + ', ' + m.source.type + (m.source.alpha ? ', soft transparency' : '') + ')'],
                ['Original', m.source.width + ' x ' + m.source.height + ' px, figure ' + m.source.cropW + ' x ' + m.source.cropH + ', ' + m.sourceFrames + ' frames'],
                ['Stored / drawn', m.width + ' x ' + m.height + ' px  /  ' + m.showW + ' x ' + m.showH + ' KOMBI pixels' + (m.width === m.showW ? ' (1:1)' : ' (scaled by the GPU)')],
                ['Frames used', m.frames + ' of ' + m.sourceFrames + '  -  ' + (st.centreShown ? (st.centreBlending ? 'neighbours mixed' : 'nearest frame') : 'movement ' + m.move + ' px per frame')],
                ['Method', 'ETC2 tiles ' + m.size + ' px, ' + m.pages.length + ' atlas(es)' + (m.exact ? ' + lossless page' : '') + ', ' + m.tiles + ' of ' + m.tilesTotal + ' tiles stored'],
                ['Memory', (m.memory / 1e6).toFixed(1) + ' MB of ' + (m.budget / 1e6).toFixed(1) + ' MB allowed (renderer: 16.8 MB for all apps)'],
                ['Quality', (PROFILES[choice] || PROFILES.auto).name + (PROFILES[e.profile] && e.profile !== choice ? ' -> ' + PROFILES[e.profile].name : '') + (qualityWhy ? '  (' + qualityWhy + ')' : '')],
                ['Position', 'frame ' + (st.centrePos === null ? '-' : st.centrePos) + ' / ' + (m.frames - 1) + '   at ' + (st.engineRpm === null ? '-' : Math.round(st.engineRpm)) + ' rpm, 100 % from ' + st.centreFullRpm + ' rpm'],
                ['Updates / s', 'engine speed ' + st.rpmRate + '  -  sent ' + (st.centreRate === null ? '-' : st.centreRate) + '  -  renderer passes on at most 30'],
                ['Reduced by', m.notes.length ? m.notes.join('; ') : 'nothing'],
            ] : [
                ['File', e ? e.name + '  (' + e.source + ')' : mediaLoading ? 'preparing ' + Math.round(100 * media.progress) + ' %' : 'none'],
                ['Method', e ? 'small palette atlas: cluster-render without ETC2 support, update it in the MGU Store' : '-'],
                ['Stored', e ? e.atlas.width + ' x ' + e.atlas.height + ' px, ' + e.atlas.frames + ' of ' + e.atlas.sourceFrames + ' frames' : '-'],
            ];
            rows.push(['Fallback', st.centreError || media.error || 'none']);
            rows.forEach((r, i) => {
                const warn = (r[0] === 'Fallback' && r[1] !== 'none') || (r[0] === 'Reduced by' && r[1] !== 'nothing');
                cv.text(r[0], 48, 92 + i * 35, 21, t.dim, { literal: true });
                cv.text(String(r[1]).slice(0, 118), 250, 92 + i * 35, 21, warn ? t.warn : t.text, { literal: true });
            });
            if (mediaLoading && e) cv.text('Preparing the next animation ... ' + Math.round(100 * media.progress) + ' %', 48, 500, 18, t.warn, { literal: true });
            return ui.image(target, cv);
        }

        function renderDiagnostics(target) {
            const t = ctx.theme();
            const cv = ctx.canvas(1600, 520).clear(t.bg);
            const current = cluster.status();
            const statusLines = cluster.rendererStatus().split('\n')
                .filter((line) => /^(slot |target |layer |panel|scene|Dcsm|cluster|error|guard)/i.test(line))
                .slice(0, 13);
            G.frame(cv, t, ['Custom Cluster', 'Diagnostics'], 0, [{ text: 'PARKED TEST' }]);
            cv.text('Renderer: ' + current.rendererBackend +
                '  /  ' + (current.ready ? 'connected' : 'offline'), 48, 85, 25, t.text);
            cv.text('Targets: ' + current.rendererTargets.slice(0, 110), 48, 118, 17, t.dim);
            cv.text('Requested: ' + (current.panelActive ? 'YES' : 'NO') +
                ' / ' + current.panelTarget + ' / ' + (current.activeTestMode || '-'), 48, 158, 21, t.text);
            cv.text('Layer: ' + current.panelLayer +
                '  |  Slot: ' + current.panelTargetState, 48, 188, 20, t.text);
            cv.text('Slot reason: ' + (current.panelTargetReason || '-').slice(0, 112), 48, 216, 17, t.warn);
            cv.text('Last refusal: ' + (current.lastRefusal || '-').slice(0, 115), 48, 244, 17, t.warn);
            cv.text('Test guard: ' + current.testGuard.slice(0, 100) +
                ' | Opt-in: ' + (settings.get('enablePanelTests') ? 'YES' : 'NO'), 48, 270, 18, t.warn);
            cv.text('Selector=' + (current.gearLabel || current.gearPosition || '?') +
                ' | speed=' + (current.speedKmh === null ? '?' : current.speedKmh.toFixed(1)) +
                ' (age ' + ageText(current.speedAgeSeconds) + ')' +
                ' | rpm=' + (current.engineRpm === null ? '?' : Math.round(current.engineRpm)) +
                ' (age ' + ageText(current.rpmAgeSeconds) + ')', 48, 295, 17, t.text);
            cv.text('Auto log: ' + (journal.path || 'NOT SAVED').slice(-117),
                48, 324, 15, journal.path ? t.text : t.warn);
            cv.text('Log I/O: ' + (journal.error || 'OK'), 48, 344, 15,
                journal.error ? t.warn : t.dim);
            cv.text('Save TXT: ' + (txtPaths.length ? txtPaths.join(' | ') : (txtError || txtReason)).slice(-115),
                48, 363, 15, txtError ? t.warn : t.text);
            cv.text('Restore: ' + (current.recoveryState || '-').slice(0, 50) +
                ' | Vehicle: ' + current.vehicleState + (current.quarantine ? ' | QUARANTINE ' + current.quarantine.slice(0, 30) : '') +
                ' | Centre: ' + (current.centreShown ? current.centreName.slice(0, 24) + ' ' + current.centrePlay : current.centreMode) +
                (current.centreError ? ' ' + current.centreError.slice(0, 30) : ''),
                48, 384, 15, t.warn);
            cv.text('Renderer slot reports (read-only):', 48, 405, 17, t.text);
            if (!statusLines.length)
                cv.text('No renderer status yet.', 48, 423, 15, t.dim);
            statusLines.slice(0, 6).forEach((line, i) =>
                cv.text(line.slice(0, 201), 48, 426 + i * 14, 12, t.dim));
            return ui.image(target, cv);
        }

        updateButtons();
        ctx.loop('MAIN', 2, async () => {
            try {
                if (currentPage === 'DIAGNOSTICS') return await renderDiagnostics('MAIN_GFX');
                if (currentPage === 'ANIMATION') return await renderAnimation('MAIN_GFX');
                if (currentPage === 'QR_REPORT') return await renderQr('MAIN_GFX');
                if (currentPage === 'LIVE_LOGS') return await renderLiveLogs('MAIN_GFX');
                const t=ctx.theme(),st=cluster.status();
                const cv=ctx.canvas(1600,520).clear(t.bg);
                const layout=settings.get('layout');
                const activeOptions={accent:settings.get('accent'), colorMode:settings.get('colorMode'),
                    rgbRed:settings.get('rgbRed'),rgbGreen:settings.get('rgbGreen'),rgbBlue:settings.get('rgbBlue'),
                    colorBrightness:settings.get('colorBrightness'),driveMode:st.driveMode,ambientSlot:st.ambientSlot,cycleSeconds:settings.get('cycleSeconds'),
                    sixwbTheme:settings.get('sixwbTheme'),sixwbColorSource:settings.get('sixwbColorSource')};
                for(let n=1;n<=12;n++)activeOptions['ambient'+n]=settings.get('ambient'+n);
                const color=colorHex(layout==='sixwb'?resolve6WBColor(activeOptions,Date.now()):resolveColor(activeOptions,Date.now()));
                const data=Object.assign({},previewData||{},{gearMode:settings.get('gearDisplay'),driveMode:st.driveMode,
                    fuelL:previewData&&previewData.demo?42:cluster.extra.fuelL});
                const rpm=rpmScale();
                renderMainPage(cv,t,G,{st,layout,accentHex:color,data,waze:'Maps app: '+waze.status,cover:settings.get('coverOriginal')!==false,centreView:centreView(),
                    rpm,tankLitres:Number(settings.get('tankLitres'))||59,centre:{wanted:centreWanted(),loading:mediaLoading&&!mediaEntry,progress:media.progress,status:mediaLoading&&mediaEntry?'preparing '+Math.round(100*media.progress)+' %':media.status,error:media.error,notice:mediaNotice,lastImport:media.lastImport,
                        full:st.centreFollow==='rpm'?'100 % from '+st.centreFullRpm+' rpm'+(String(settings.get('centreFullRpm')||'auto')==='auto'?' (auto)':''):''},
                    colorSource:settings.get('colorMode')==='ambient'?['Ambient light',ambientName]:
                        settings.get('colorMode')==='drive'?['Driving mode',DRIVE_NAMES[driveModeName]||driveModeName]:
                        ['Colour source',settings.get('colorMode')==='cycle'?'colour cycle':settings.get('colorMode')==='rgb'?'custom RGB':'palette'],
                    autoMode:{off:'manual test only',parked:'automatic, parked',always:'automatic, also driving'}[settings.get('kombiAuto')]||'manual test only',
                    testNotice,sixwbTheme:sixwbThemeOf(activeOptions)});
                await ui.image('MAIN_GFX',cv);
                lastUiError='';
            } catch(e){
                const msg=String(e&&e.message||e);
                if(msg!==lastUiError){lastUiError=msg;journal.write('UI ERROR '+currentPage+': '+msg);}
                if(cluster.status().panelActive) cluster.restoreOriginal();
                // A render exception must not leave the previous page painted.
                try{
                    const t=ctx.theme(),cv=ctx.canvas(1600,520).clear(t.bg);
                    cv.text('Custom Cluster / display error',48,100,32,t.warn);
                    cv.text(msg.slice(0,100),48,157,21,t.text);
                    cv.text('Open Live Logs for details.',48,214,22,t.text);
                    await ui.image('MAIN_GFX',cv);
                }catch(_){}
            }
        });
    }
});
