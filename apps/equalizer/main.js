'use strict';
require('./glyphs').install();
const mgu = require('./kit/mgu');
const C = require('./controls');
const { Audio } = require('./audio');
const { Storage } = require('./storage');
const { draw } = require('./view');
const DSP = require('./kit/dsp-client');
const { MusicPlayer } = require('./test_music');
const { exportComparison } = require('./music_export');
const { BmwMusic, sources, connections, connected } = require('./bmw_music');
const PROFILE_CHARS = ' ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const TABS = ['DSP', 'BMW-Klang', 'Profile', 'Einrichten', 'Diagnose', 'CarPlay'];
const PARAMS = ['Gain in dB', 'Frequenz in Hz', 'Q / Bandbreite', 'Filtertyp', 'Vorverstärkung in dB'];
const PROFILE_GAINS = {
    bass: [4, 4, 3.5, 3, 2, 1, 0, 0, 0, 0, 0, 0, 0.5, 1, 1],
    voice: [-3, -3, -2.5, -2, -1, 0, 0.5, 1, 2, 3, 3, 2, 1, 0, 0],
};
const PROFILES = [ ['neutral', 'Neutral'], ['bass', 'Bass'], ['voice', 'Stimme'], ['1', 'Eigenes Profil 1'], ['2', 'Eigenes Profil 2'], ['3', 'Eigenes Profil 3'] ];
const signature = (b) => JSON.stringify([b.id, b.low, b.center, b.high, b.direction]);

mgu.run({
    start(ctx) {
        const { ui, log } = ctx, store = new Storage(ctx.dataDir, log, ctx.spec.version), audio = new Audio(ctx.signals, log);
        const s = { page: 0, selected: { eq: 0, tone: 0, setup: 7, profile: 0 }, current: {}, draft: {}, base: {},
            snapshot: null, status: 'Audioverbindung wird aufgebaut …', busy: false, connected: false,
            store, audio, tabs: TABS, profiles: PROFILES, diagnostics: '', targets: [],
            dspOnline: false, dspStatus: null, dspConfig: DSP.defaults(), dspDraft: null, dspBaseRevision: null, dspParameter: 0,
            bmwSource: 'Nicht verifiziert', dspError: '', carplayConfirm: null, detect: null, detectResult: null,
            testMusic: { status: 'idle', detail: 'Night Drive · 32 s · Originalmusik', playing: false } };
        const dspOpts = { runtime: ctx.dspRuntime || process.env.MGU_DSP_RUNTIME || DSP.RUNTIME };
        const dspRequest = ctx.dspRequest || DSP.request;
        let renderLoop, eventTimer = null, lastRefresh = 0, statusTimer, standstillAt = 0;
        let closing = false, statusReading = null, routeReading = null;
        ctx.signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2(info) { standstillAt = info && info.speedVehicleCentreOfGravity === 0 ? Date.now() : 0; }
        }, null, { pollMs: 2000 }).catch(() => {});
        const bmwPlayer = new BmwMusic(ctx.signals, {
            exportOptions: { runtime: dspOpts.runtime, request: dspRequest, source: 'equalizer_bmw_test' },
            canRun: () => !closing && s.page === 0 && ui.isVisible('MAIN') && Date.now() - standstillAt < 4500,
            onState: (info) => {
                s.bmwTest = info;
                if (info.status === 'error') s.diagnostics = info.detail;
                message(info.detail);
            }
        });
        const bindings = () => store.state.bindings;
        const controls = () => C.CONTROLS.filter((c) => c.group === (s.page === 1 ? 'tone' : 'eq'));
        const selected = () => s.page === 3 ? C.CONTROLS[s.selected.setup] : controls()[s.selected[s.page === 1 ? 'tone' : 'eq']];
        function message(text) { s.status = text; if (ctx.onStatusText) ctx.onStatusText(text); if (renderLoop) renderLoop.kick(); }
        function stepFrequency(hz, d) {
            let i = 0;
            DSP.FREQ_STEPS.forEach((f, k) => { if (Math.abs(Math.log(f / hz)) < Math.abs(Math.log(DSP.FREQ_STEPS[i] / hz))) i = k; });
            if (d > 0 && DSP.FREQ_STEPS[i] < hz) i--;
            if (d < 0 && DSP.FREQ_STEPS[i] > hz) i++;
            return DSP.FREQ_STEPS[C.clamp(i + d, 0, DSP.FREQ_STEPS.length - 1)];
        }
        function stepQ(q, d, type) {
            const next = d > 0 ? q + (q < 2 ? 0.1 : 0.5) : q - (q <= 2 ? 0.1 : 0.5);
            return C.clamp(Math.round(next * 10) / 10, 0.3, type && type !== 'peak' ? 2 : 10);
        }
        // Only code paths through applyDsp can change DSP state; BMW tone learning stays separate.
        const testPlayer = new MusicPlayer({ dspRuntime: dspOpts.runtime,
            onState: (info) => {
                s.testMusic = info;
                if (info.status === 'error') s.diagnostics = info.detail;
                message(info.detail);
            } });
        async function run(fn) {
            if (s.busy) return;
            s.busy = true; renderLoop && renderLoop.kick();
            try { return await fn(); } catch (e) { s.diagnostics = String(e.message || e); message(s.diagnostics); log.warn(s.diagnostics); }
            finally { s.busy = false; renderLoop && renderLoop.kick(); }
        }
        async function read() {
            const shot = await audio.snapshot(); s.snapshot = shot; s.connected = shot.points.length > 0;
            const ix = C.index(shot.points); s.current = {};
            Object.keys(bindings()).forEach((id) => {
                const b = bindings()[id], p = ix[b.id];
                if (p && C.normalized(b, p.value) !== null) s.current[id] = p.value;
            });
            lastRefresh = Date.now();
            await Promise.all([readDsp(), readRoute()]);
            return shot;
        }
        function readDsp() {
            if (statusReading) return statusReading;
            statusReading = Promise.resolve().then(async () => {
                try {
                    s.dspStatus = await dspRequest({ op: 'status' }, dspOpts);
                    s.dspConfig = DSP.migrate(s.dspStatus.config); s.dspOnline = true; s.dspError = '';
                } catch (e) { s.dspOnline = false; s.dspError = String(e.message || e); }
                finally { statusReading = null; }
            });
            return statusReading;
        }
        function readRoute() {
            if (!audio.command) return Promise.resolve();
            if (routeReading) return routeReading;
            const call = (proxy, name) => ctx.signals.call(proxy, name, {}, 1500);
            routeReading = Promise.resolve().then(async () => {
                try {
                    const links = await connections(call, audio.command);
                    const names = await sources(call, audio.command);
                    const front = await ctx.signals.call(audio.command, 'getListMainSinks', {}, 1500);
                    const sinks = front && front.listMainSinks;
                    const matches = Array.isArray(sinks) ? sinks.filter((x) => x && x.name === 'MediaSink_Front') : [];
                    if (matches.length !== 1 || !Number.isInteger(matches[0].sinkID)) throw new Error('MediaSink_Front');
                    const active = links.filter((x) => x.sinkID === matches[0].sinkID && connected(x));
                    const source = active.length === 1 && names.find((x) => x.sourceID === active[0].sourceID);
                    s.bmwSource = source && typeof source.name === 'string' ? source.name.replace(/[^A-Za-z0-9_. -]/g, '_').slice(0, 48) :
                        active.length ? 'Mehrere / unbekannt' : 'Keine aktive Medienverbindung gemeldet';
                } catch (_) { s.bmwSource = 'Nicht verifiziert'; }
                finally { routeReading = null; }
            });
            return routeReading;
        }
        async function stopMusic() { testPlayer.stop(); await bmwPlayer.stop(); }
        async function shutdown() {
            closing = true; clearInterval(detectTimer);
            clearInterval(statusTimer);
            await stopMusic();
        }
        function editDsp(fn) {
            if (s.busy) return;
            // OEM tone calibration is unrelated to software DSP. Never block DSP editing.
            if (!s.dspDraft) { s.dspDraft = JSON.parse(JSON.stringify(s.dspConfig)); s.dspBaseRevision = s.dspStatus && s.dspStatus.revision; }
            fn(s.dspDraft);
            if (JSON.stringify(s.dspDraft) === JSON.stringify(s.dspConfig)) s.dspDraft = null;
            message(s.dspDraft ? 'DSP-Änderungen vorbereitet · Mit Übernehmen aktivieren' : 'Keine offenen DSP-Änderungen');
        }
        async function applyDsp() {
            if (!s.dspDraft) return message('Keine DSP-Änderungen vorbereitet.');
            if (!s.dspOnline || s.dspBaseRevision === null) throw new Error('DSP-Dienst nicht verbunden. Abhängigkeit im MGU Store installieren und neu lesen.');
            if (statusReading) await statusReading;
            const expected = s.dspBaseRevision;
            const result = await dspRequest({ op: 'set', config: s.dspDraft, expectedRevision: expected }, dspOpts);
            s.dspConfig = DSP.migrate(result.config); s.dspStatus = result; s.dspDraft = null; s.dspBaseRevision = null;
            await readDsp();
            if (!s.dspOnline || s.dspStatus.revision !== result.revision || JSON.stringify(s.dspConfig) !== JSON.stringify(DSP.migrate(result.config))) throw new Error('DSP-Rücklesen nicht bestätigt. Diagnose prüfen.');
            const live = (s.dspStatus.streams || []).some((x) => x.lastFilteredAt && Date.now() - x.lastFilteredAt < 3000);
            const carplay = s.dspStatus.carplay && s.dspStatus.carplay.phase === 'active';
            message(s.dspConfig.enabled ? live || carplay ? 'DSP eingeschaltet · Filter aktiv' + (carplay ? ' für CarPlay' : '') : 'DSP eingeschaltet · keine PCM-Quelle verbunden'
                : 'Bypass eingeschaltet · Ton unverändert');
        }
        async function setBypass(enabled) {
            if (!s.dspOnline || !s.dspStatus) throw new Error('DSP-Dienst nicht verbunden. In Diagnose prüfen.');
            // Explicit bypass buttons commit in one step and include any prepared
            // EQ changes: no hidden second click on "DSP übernehmen" is required.
            const next = JSON.parse(JSON.stringify(s.dspDraft || s.dspConfig));
            next.enabled = !!enabled;
            if (!s.dspDraft && s.dspConfig.enabled === !!enabled)
                return message(enabled ? 'DSP ist bereits eingeschaltet' : 'Bypass ist bereits eingeschaltet');
            s.dspDraft = next;
            if (s.dspBaseRevision === null || s.dspBaseRevision === undefined)
                s.dspBaseRevision = s.dspStatus.revision;
            await applyDsp();
        }
        function stage(id, raw) {
            if (s.busy || store.state.learning) return;
            const b = bindings()[id];
            if (!C.validBinding(b) || !C.rawValue(s.current[id])) return message('Diesen Regler zuerst einrichten und lesen.');
            if (!C.rawValue(raw) || raw < b.low || raw > b.high) return;
            if (!(id in s.base)) s.base[id] = s.current[id];
            s.draft[id] = raw;
            if (raw === s.base[id]) { delete s.draft[id]; delete s.base[id]; }
            message(Object.keys(s.draft).length ? 'Änderungen vorbereitet · Mit Übernehmen aktivieren' : 'Keine offenen Änderungen');
        }
        async function applyNative() {
            if (store.state.learning) throw new Error('Einrichtung zuerst abschließen oder abbrechen.');
            if (!Object.keys(s.draft).length) return message('Keine Änderungen vorbereitet.');
            message('Klang wird übernommen und zurückgelesen …');
            try {
                const result = await audio.apply(bindings(), s.draft, s.base);
                s.draft = {}; s.base = {}; await read();
                message(result.count + ' Regler übernommen · Werte bestätigt');
            } catch (e) {
                s.draft = {}; s.base = {};
                try { await read(); } catch (readError) { log.warn(readError); }
                throw e;
            }
        }
        async function apply() { return s.page === 0 || s.page === 2 && s.dspDraft ? applyDsp() : applyNative(); }
        function page(i) {
            const target = (i + TABS.length) % TABS.length;
            if (s.page === 0 && target !== 0) stopMusic();
            if (s.page !== target) s.profileEdit = null;
            s.page = target;
            labels(); renderLoop && renderLoop.kick();
        }
        function next() {
            if (s.busy) return;
            if (s.profileEdit) return profileCursor();
            if (s.page === 3 && store.state.learning) return message('Aktuelle Messreihe abschließen oder abbrechen.');
            if (s.page >= 3) return;
            const key = s.page === 0 ? 'eq' : s.page === 1 ? 'tone' : 'profile';
            const size = s.page === 0 ? (s.dspDraft || s.dspConfig).bands.length : s.page === 1 ? 4 : 6;
            s.selected[key] = (s.selected[key] + 1) % size;
            renderLoop && renderLoop.kick();
        }
        function adjust(d) {
            if (s.profileEdit) return profileChar(d);
            if (s.page === 0) {
                return editDsp((v) => {
                    const b = v.bands[Math.min(s.selected.eq, v.bands.length - 1)];
                    if (s.dspParameter === 0) b.gainDb = C.clamp(Math.round((b.gainDb + d * 0.5) * 2) / 2, -12, 12);
                    else if (s.dspParameter === 1) b.frequencyHz = stepFrequency(b.frequencyHz, d);
                    else if (s.dspParameter === 2) b.q = stepQ(b.q, d, b.type);
                    else if (s.dspParameter === 3) {
                        b.type = DSP.TYPES[(DSP.TYPES.indexOf(b.type || 'peak') + d + DSP.TYPES.length) % DSP.TYPES.length];
                        if (b.type !== 'peak' && b.q > 2) b.q = 0.7;
                    } else v.preampDb = C.clamp(v.preampDb + d * 0.5, -24, 0);
                });
            }
            const c = selected(), b = bindings()[c.id];
            if (!b) return message('Diesen Regler unter Einrichten zuordnen.');
            const v = c.id in s.draft ? s.draft[c.id] : s.current[c.id];
            if (C.rawValue(v)) stage(c.id, C.clamp(v + d * b.direction, b.low, b.high));
        }
        function loadProfile() {
            const id = PROFILES[s.selected.profile][0];
            const savedDsp = store.state.dspProfiles[id];
            if (!/^[123]$/.test(id) || savedDsp) {
                const config = savedDsp ? JSON.parse(JSON.stringify(savedDsp.config)) : DSP.defaults();
                if (!savedDsp) {
                    config.enabled = true;
                    const gains = PROFILE_GAINS[id] || [];
                    config.bands.forEach((b, i) => { b.gainDb = gains[i] || 0; });
                }
                if (savedDsp) Object.assign(config, DSP.migrate(config));
                s.draft = {}; s.base = {}; s.dspBaseRevision = s.dspStatus && s.dspStatus.revision;
                s.dspDraft = config;
                return message((savedDsp && savedDsp.name || PROFILES[s.selected.profile][1]) + ' als DSP-Entwurf geladen · Mit Übernehmen aktivieren');
            }
            if (store.state.learning) throw new Error('BMW-Einrichtung zuerst abschließen oder abbrechen.');
            const values = /^[123]$/.test(id) ? (() => {
                const p = store.state.profiles[id];
                if (!p) throw new Error('Dieser Profilplatz ist noch leer.');
                Object.keys(p.values).forEach((key) => {
                    if (!C.validBinding(bindings()[key]) || p.bindingIds[key] !== signature(bindings()[key])) throw new Error('Profil gehört zu einer älteren Reglerzuordnung. Neu speichern.');
                });
                return p.values;
            })() : C.preset(id, bindings());
            if (!Object.keys(values).length) throw new Error('Zuerst mindestens einen Klangregler einrichten.');
            Object.keys(values).forEach((key) => {
                if (!C.rawValue(s.current[key])) throw new Error('Profilregler momentan nicht lesbar.');
                if (C.normalized(bindings()[key], values[key]) === null) throw new Error('Profilwert liegt außerhalb des gelernten Bereichs.');
            });
            // A profile replaces the complete pending edit; previously staged values never leak into it.
            s.draft = {}; s.base = {}; s.dspDraft = null;
            const busy = s.busy; s.busy = false;
            try { Object.keys(values).forEach((key) => stage(key, values[key])); } finally { s.busy = busy; }
            message(PROFILES[s.selected.profile][1] + ' vorbereitet · Übernehmen aktiviert den Klang');
        }
        function saveProfile() {
            // DSP profile save is independent of an OEM tone-control calibration.
            const slot = PROFILES[s.selected.profile][0];
            if (!/^[123]$/.test(slot)) throw new Error('Zum Speichern einen eigenen Profilplatz auswählen.');
            const config = JSON.parse(JSON.stringify(s.dspDraft || s.dspConfig));
            store.update((v) => { v.dspProfiles[slot] = { name: v.dspProfiles[slot] && v.dspProfiles[slot].name, at: new Date().toISOString(), config }; });
            message('DSP-Profil ' + slot + ' gespeichert');
        }
        function editProfile() {
            const slot = PROFILES[s.selected.profile][0], profile = store.state.dspProfiles[slot];
            if (!profile) return message('Wähle ein gespeichertes DSP-Profil.');
            s.profileEdit = { slot, cursor: 0, chars: (profile.name || 'Profil ' + slot).padEnd(18).split('') };
            labels(); renderLoop.kick();
        }
        function profileCursor() {
            const edit = s.profileEdit; edit.cursor = (edit.cursor + 1) % edit.chars.length;
            renderLoop.kick();
        }
        function profileChar(direction) {
            const edit = s.profileEdit, index = PROFILE_CHARS.indexOf(edit.chars[edit.cursor]);
            edit.chars[edit.cursor] = PROFILE_CHARS[(index + direction + PROFILE_CHARS.length) % PROFILE_CHARS.length];
            renderLoop.kick();
        }
        function saveName() {
            const edit = s.profileEdit, name = edit.chars.join('').trim();
            if (!name) throw new Error('Der Profilname darf nicht leer sein.');
            store.update((v) => { v.dspProfiles[edit.slot].name = name; });
            s.profileEdit = null; labels(); message('Profilname gespeichert');
        }
        function deleteProfile() {
            const slot = s.profileEdit.slot;
            store.update((v) => { delete v.dspProfiles[slot]; });
            s.profileEdit = null; labels(); message('DSP-Profil gelöscht');
        }
        function startBmw(filtered) {
            if (s.busy || s.page !== 0) return;
            testPlayer.stop();
            bmwPlayer.start(filtered);
        }
        // ---- BMW sound: automatic detection (Einrichten) ----
        let detectTimer = null;
        function stopDetect() { clearInterval(detectTimer); detectTimer = null; }
        async function detectStart() {
            if (Object.keys(s.draft).length) throw new Error('Offene BMW-Klangänderungen zuerst übernehmen oder verwerfen.');
            const shot = await audio.snapshot();
            if (!shot.points.length) throw new Error('Keine BMW-Klangwerte lesbar. Unter Diagnose „Neu verbinden“ versuchen.');
            s.detect = C.recorder(shot.points); s.detectResult = null; stopDetect();
            // Keeps polling while the app is in the background and the BMW menu is open.
            detectTimer = setInterval(() => {
                if (!s.detect || closing) return stopDetect();
                if (Date.now() - s.detect.startedAt > 300000) { stopDetect(); return message('Erkennung nach 5 Minuten beendet · Auswerten oder neu starten'); }
                audio.snapshot().then((x) => { if (s.detect) { C.observe(s.detect, x.points); s.detectFound = C.changedControls(s.detect).length; renderLoop && renderLoop.kick(); } }, () => {});
            }, 700);
            s.detectFound = 0;
            message('Erkennung läuft · Jetzt im BMW-Klangmenü Bass, Höhen, Balance und Fader nacheinander ganz nach links und ganz nach rechts stellen');
            labels();
        }
        function detectEvaluate() {
            if (!s.detect) return detectStart();
            stopDetect();
            try { s.detectResult = C.detect(s.detect); }
            catch (e) { s.detectResult = null; s.detect = null; labels(); throw e; }
            s.detect = null; labels();
            message(s.detectResult.length + ' BMW-Regler erkannt · Prüfen und speichern');
        }
        async function detectSave() {
            const result = s.detectResult;
            if (!result) return detectEvaluate();
            store.update((v) => {
                result.forEach((b) => {
                    Object.keys(v.bindings).forEach((k) => { if (v.bindings[k].id === b.id) delete v.bindings[k]; });
                    v.bindings[b.control] = b;
                });
                v.learning = null;
            });
            s.detectResult = null; labels(); await read();
            message('BMW-Klang eingerichtet · Regler unter BMW-Klang verwenden');
        }
        function detectCancel() { stopDetect(); s.detect = null; s.detectResult = null; labels(); message('Erkennung abgebrochen'); }
        // ---- CarPlay live EQ ----
        const carplayStatus = () => s.dspStatus && s.dspStatus.carplay;
        async function carplayRequest(action) {
            if (!s.dspOnline || !carplayStatus()) throw new Error('DSP-Dienst 0.3.0 nicht verbunden. Im MGU Store aktualisieren.');
            if (Date.now() - standstillAt > 4500) throw new Error('Nur im Stand: CarPlay startet dafür kurz neu.');
            if (!s.carplayConfirm || s.carplayConfirm.action !== action || Date.now() - s.carplayConfirm.at > 8000) {
                s.carplayConfirm = { action, at: Date.now() };
                return message('Nochmal tippen zum Bestätigen · CarPlay startet neu, Ton und Bild fehlen ca. 10 Sekunden');
            }
            s.carplayConfirm = null;
            message(action === 'disable' ? 'CarPlay-EQ wird ausgeschaltet · CarPlay startet neu …' : 'CarPlay-EQ wird eingeschaltet · CarPlay startet neu …');
            s.dspStatus = await dspRequest({ op: 'carplay', action }, Object.assign({}, dspOpts, { timeout: 60000 }));
            const cp = carplayStatus();
            message(cp.phase === 'active' ? 'CarPlay-EQ aktiv · DSP EIN / BYPASS wirken sofort auf CarPlay-Musik'
                : cp.enabled ? 'CarPlay-EQ eingeschaltet · ' + (cp.error || 'wartet') : 'CarPlay-EQ aus · CarPlay läuft original');
        }
        function carplayToggle() { const cp = carplayStatus(); return carplayRequest(cp && cp.enabled ? 'disable' : 'enable'); }
        async function primary() {
            if (s.profileEdit) return saveName();
            if (s.page === 3) return s.detectResult ? detectSave() : s.detect ? detectEvaluate() : detectStart();
            if (s.page === 5) return carplayToggle();
            if (s.page === 4) {
                const file = store.export({ bindings: bindings(), learning: store.state.learning, snapshot: s.snapshot, errors: audio.errors,
                    dsp: s.dspStatus, dspOnline: s.dspOnline, bmwRoute: s.bmwSource, bmwTest: s.bmwTest, testMusic: s.testMusic, lastMessage: s.diagnostics });
                message('Diagnose gespeichert: equalizer-diagnostics.json'); log.info('diagnostic export ' + file); return;
            }
            return apply();
        }
        function labels() {
            ui.text('BTN_PROFILE_EDIT', s.profileEdit ? 'Bearbeitung abbrechen' : 'Profil bearbeiten');
            if (s.profileEdit) {
                [['BTN_NEXT', 'Zeichen wählen'], ['BTN_DEC', 'Vorheriges Zeichen'], ['BTN_INC', 'Nächstes Zeichen'],
                 ['BTN_APPLY', 'Name speichern']].forEach((x) => ui.text(x[0], x[1]));
                return;
            }
            const cp = s.dspStatus && s.dspStatus.carplay;
            [['BTN_NEXT', s.page === 2 ? 'Profil wählen' : s.page === 0 ? 'Band wählen' : 'Regler wählen'],
             ['BTN_DEC', s.page === 2 ? 'Speichern' : s.page === 3 ? 'Abbrechen' : s.page === 4 ? 'Entwurf verwerfen' : s.page === 5 ? 'Status lesen' : '−'],
             ['BTN_INC', s.page === 2 ? 'Vorschau laden' : s.page === 3 ? 'Auswerten' : s.page === 4 ? 'Neu verbinden' : s.page === 5 ? 'Jetzt aktivieren' : '+'],
             ['BTN_APPLY', s.page === 3 ? s.detectResult ? 'Erkennung speichern' : s.detect ? 'Auswerten' : 'Erkennung starten'
                : s.page === 4 ? 'Diagnose exportieren' : s.page === 5 ? cp && cp.enabled ? 'CarPlay-EQ aus' : 'CarPlay-EQ ein' : 'Übernehmen'],
             ['BTN_PAGE', 'Ansicht wechseln'], ['BTN_REFRESH', 'Werte lesen']].forEach((x) => ui.text(x[0], x[1]));
        }
        const actions = {
            select(id) {
                if (s.busy || store.state.learning && s.page === 3) return;
                const i = C.CONTROLS.findIndex((c) => c.id === id); if (i < 0) return;
                if (s.page === 0 || s.page === 3 || s.page === 5) return;
                else if (!bindings()[id]) { s.selected.setup = i; page(3); }
                else s.selected[C.CONTROLS[i].group === 'eq' ? 'eq' : 'tone'] = C.CONTROLS.filter((c) => c.group === C.CONTROLS[i].group).findIndex((c) => c.id === id);
            },
            set(id, n) { if (bindings()[id]) stage(id, C.rawFromNormalized(bindings()[id], n)); },
            band(i) { if (!s.busy) { s.selected.eq = i; renderLoop && renderLoop.kick(); } },
            carplayToggle: () => run(carplayToggle),
            carplayActivate: () => run(async () => carplayRequest('activate')),
            carplayRefresh: () => run(async () => { await readDsp(); message('CarPlay-Status gelesen'); }),
            detectStart: () => run(detectStart), detectEvaluate: () => run(async () => detectEvaluate()),
            detectSave: () => run(detectSave), detectCancel: () => run(async () => detectCancel()),
            gain(i, db) { editDsp((v) => { v.bands[i].gainDb = C.clamp(Math.round(db * 2) / 2, -12, 12); }); },
            parameter() { s.dspParameter = (s.dspParameter + 1) % PARAMS.length; message('DSP-Regler: ' + PARAMS[s.dspParameter]); },
            toggleDsp() { return run(async () => setBypass(!s.dspConfig.enabled)); },
            dspOn() { return run(async () => setBypass(true)); },
            dspBypass() { return run(async () => setBypass(false)); },
            testMusic() { if (!s.busy && s.page === 0 && !bmwPlayer.active) testPlayer.toggle(); },
            bmwOriginal: () => startBmw(false), bmwDsp: () => startBmw(true), bmwStop: () => bmwPlayer.stop(),
            profileEdit: editProfile, profileCancel() { s.profileEdit = null; labels(); renderLoop.kick(); }, profileName: () => run(async () => saveName()),
            profileDelete: () => run(async () => deleteProfile()),
            exportWave() {
                return run(async () => {
                    if (s.page !== 0) return;
                    await stopMusic();
                    message('WAV-Export wird vorbereitet ...');
                    const result = await exportComparison(ctx.dataDir, {
                        runtime: dspOpts.runtime, request: dspRequest,
                        onProgress: (msg) => message(msg)
                    });
                    await readDsp();
                    message('WAV Export fertig: ' + result.frames + ' PCM-Frames, 2 Dateien fuer USB.');
                });
            },
            headroom() { editDsp((v) => { v.autoHeadroom = !v.autoHeadroom; }); },
            profile(i) { if (!s.busy) s.selected.profile = i; },
            apply: () => run(apply), next, adjust,
            neutral() { if (s.page === 0) return editDsp((v) => { v.bands[Math.min(s.selected.eq, v.bands.length - 1)].gainDb = 0; }); const c = selected(); if (bindings()[c.id]) stage(c.id, bindings()[c.id].center); },
            resetBand() {
                editDsp((v) => {
                    const i = Math.min(s.selected.eq, v.bands.length - 1), d = DSP.defaults().bands[i];
                    if (d) v.bands[i] = d;
                });
            },
            discard() { if (s.busy) return; s.draft = {}; s.base = {}; s.dspDraft = null; message('Vorbereitete Änderungen verworfen'); },
            load: () => run(async () => loadProfile()),
            save: () => run(async () => saveProfile()), export: () => run(primary),
        };
        ui.onClick('BTN_NEXT', next);
        ui.onClick('BTN_MUSIC', () => actions.testMusic());
        ui.onClick('BTN_BMW_ORIGINAL', actions.bmwOriginal);
        ui.onClick('BTN_BMW_DSP', actions.bmwDsp);
        ui.onClick('BTN_BMW_STOP', actions.bmwStop);
        ui.onClick('BTN_PROFILE_EDIT', () => {
            if (s.page !== 2 || s.busy) return;
            if (s.profileEdit) actions.profileCancel(); else actions.profileEdit();
        });
        ui.onClick('BTN_MUSIC_EXPORT', () => actions.exportWave());
        ui.onClick('BTN_DSP_ON', () => actions.dspOn());
        ui.onClick('BTN_BYPASS', () => actions.dspBypass());
        ui.onClick('BTN_PARAM', () => { if (s.page === 0 && !s.busy) actions.parameter(); });
        ui.onClick('BTN_DEC', () => run(async () => {
            if (s.profileEdit) profileChar(-1);
            else if (s.page === 2) saveProfile();
            else if (s.page === 3) detectCancel();
            else if (s.page === 5) { await readDsp(); message('CarPlay-Status gelesen'); }
            else if (s.page === 4) { s.draft = {}; s.base = {}; s.dspDraft = null; message('Vorbereitete Änderungen verworfen'); }
            else { s.busy = false; adjust(-1); s.busy = true; }
            labels();
        }));
        ui.onClick('BTN_INC', () => run(async () => {
            if (s.profileEdit) profileChar(1);
            else if (s.page === 2) { loadProfile(); }
            else if (s.page === 3) detectEvaluate();
            else if (s.page === 5) await carplayRequest('activate');
            else if (s.page === 4) { await audio.connect(); await read(); message(s.connected ? 'Audioverbindung bereit' : 'Keine Audioantwort · Diagnose prüfen'); }
            else { s.busy = false; adjust(1); s.busy = true; }
        }));
        ui.onClick('BTN_APPLY', () => run(primary));
        ui.onClick('BTN_PAGE', () => page(s.page + 1));
        ui.onClick('BTN_REFRESH', () => run(async () => { await read(); message(s.page === 0 ? s.dspOnline ? 'DSP-Konfiguration gelesen' : 'DSP-Dienst nicht verfügbar · Abhängigkeit im Store prüfen' : s.connected ? 'Aktuelle BMW-Klangwerte gelesen' : 'Keine BMW-Audioantwort · Diagnose prüfen'); }));
        ctx.onTab((i) => page(i));
        ctx.onTap((x, y) => {
            if (s.busy) return;
            const hit = s.targets.slice().reverse().find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
            if (hit) Promise.resolve().then(() => hit.act(x, y)).catch((e) => message(String(e.message || e)));
        });
        async function render() {
            const cv = ctx.canvas(1600, 520), theme = ctx.theme();
            draw(cv, theme, s, actions); await ui.image('MAIN_GFX', cv);
        }
        renderLoop = ctx.loop('MAIN', 3, render);
        ui.onVisible((name, visible) => {
            if (name !== 'MAIN') return;
            clearInterval(statusTimer);
            if (!visible) stopMusic();
            else {
                statusTimer = setInterval(() => {
                    if (s.busy || closing || (s.page !== 0 && s.page !== 4 && s.page !== 5)) return;
                    Promise.all([readDsp(), readRoute()]).then(() => renderLoop.kick());
                }, 1800);
                if (Date.now() - lastRefresh > 3000 && !s.busy) run(read);
            }
        });
        if (ctx.onShutdown) ctx.onShutdown(shutdown);
        for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => shutdown().then(() => process.exit(0)));
        process.once('exit', () => testPlayer.stop());
        audio.onChange = () => {
            clearTimeout(eventTimer);
            eventTimer = setTimeout(() => { if (!s.busy && ui.isVisible('MAIN')) run(read); }, 450);
        };
        // The four-capture learning of 0.3.x is replaced by automatic detection.
        if (store.state.learning) { try { store.update((v) => { v.learning = null; }); } catch (e) { log.warn(e); } }
        labels(); render().catch((e) => log.warn(e));
        // Complete OAP initialization before trying audio services that may be absent.
        setImmediate(() => run(async () => {
            await audio.connect(); await read();
            message(s.dspOnline ? 'DSP-Dienst bereit · Filter gelten für verbundene PCM-Apps' : 'DSP-Dienst nicht verfügbar · MGU Store-Abhängigkeit prüfen');
        }));
    },
});
