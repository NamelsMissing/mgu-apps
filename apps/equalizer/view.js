'use strict';
const C = require('./controls');
const G = require('./kit/gauges');
const DSP = require('./kit/dsp-client');

// Same filter math as the DSP service (peaking and shelving bands).
function response(config, rate, hz, preamp) { return DSP.response(config, rate, hz) + (preamp || 0); }
const TYPE_SHORT = { peak: 'Glocke', lowshelf: 'Low', highshelf: 'High' };
const TYPE_LONG = { peak: 'Glocke (Peak)', lowshelf: 'Low-Shelf', highshelf: 'High-Shelf' };
function recentPcm(s) {
    return s.dspOnline && s.dspStatus && (s.dspStatus.streams || []).filter((stream) =>
        stream.lastFrameAt && Date.now() - stream.lastFrameAt < 3000) || [];
}

const WHITE = '#eef3fc', DIM = '#909eaf', AMBER = '#ffbd69';
function fit(r, text, width, size) {
    let s = String(text).replace(/ß/g, 'ss'); if (r.textWidth(s, size) <= width) return s;
    while (s.length && r.textWidth(s + '…', size) > width) s = s.slice(0, -1);
    return s + '…';
}
function draw(r, t, s, a) {
    const BLUE = t.accent2 || '#7bc6ff';
    r.clear('#050910');
    const targets = [], focusTargets = [], B = s.store.state.bindings;
    const target = (key, x, y, w, h, act, focus) => {
        const q = { key, x, y, w, h, act, run: () => { if (!s.busy) return act(x + w / 2, y + h / 2); } };
        targets.push(q); if (focus !== false) focusTargets.push(q);
    };
    const text = (v, x, y, size, color, options) => r.text(String(v).replace(/ß/g, 'ss'), x, y, size || 25, color || WHITE, options);
    function button(key, x, y, w, label, fn, on) {
        r.roundRect(x, y, w, 52, 12, on ? '#25527a' : '#192330');
        r.strokeRoundRect(x, y, w, 52, 12, 1, on ? BLUE : '#334053');
        text(fit(r, label, w - 28, 22), x + w / 2, y + 34, 22, WHITE, { align: 'center' });
        target(key, x, y, w, 52, fn);
    }
    function panel(x, y, w, h) { r.roundRect(x, y, w, h, 18, '#0e1724'); r.strokeRoundRect(x, y, w, h, 18, 1, '#202d3f'); }
    const raw = (id) => id in s.draft ? s.draft[id] : s.current[id];
    const ready = (id) => C.validBinding(B[id]) && C.normalized(B[id], s.current[id]) !== null;
    const value = (id) => ready(id) ? C.percent(B[id], raw(id)) : '--';
    const selected = s.page === 1 ? C.CONTROLS.filter((c) => c.group === 'tone')[s.selected.tone] : C.CONTROLS[s.selected.eq];
    if (s.page === 0) {
        const config = s.dspDraft || s.dspConfig, n = config.bands.length, sel = Math.min(s.selected.eq, n - 1), chosen = config.bands[sel];
        const hz = (v) => v >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + ' kHz' : (v % 1 ? v.toFixed(1) : v) + ' Hz';
        const short = (v) => v >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k' : String(v % 1 ? v.toFixed(1) : v);
        const db = (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' dB';
        text('PARAMETRISCHER EQ · ' + n + ' BÄNDER', 44, 89, 21, DIM, { spacing: 2 });
        const pitch = 1080 / n, w = Math.floor(pitch) - 6;
        config.bands.forEach((b, i) => {
            const x = Math.round(42 + i * pitch), on = i === sel, type = b.type || 'peak';
            panel(x, 114, w, 326);
            if (on) r.strokeRoundRect(x, 114, w, 326, 14, 2, BLUE);
            text(short(b.frequencyHz), x + w / 2, 146, 19, on ? BLUE : WHITE, { align: 'center' });
            text((b.gainDb > 0 ? '+' : '') + b.gainDb.toFixed(1), x + w / 2, 176, 19, s.dspDraft ? AMBER : b.gainDb ? BLUE : DIM, { align: 'center', font: 'num' });
            const cy = 290, span = 82, g = b.gainDb / 12, cx = x + w / 2;
            r.line(cx, cy - span, cx, cy + span, 5, '#263245');
            for (const u of [-1, -0.5, 0, 0.5, 1]) r.line(x + 12, cy - u * span, x + w - 12, cy - u * span, u === 0 ? 2 : 1, '#38465a');
            r.line(cx, cy, cx, cy - g * span, 5, BLUE);
            r.roundRect(x + 10, cy - g * span - 8, w - 20, 16, 6, '#d4ebff');
            target('band-' + i + '-track', x + 4, 196, w - 8, 190, (px, py) => { a.band(i); a.gain(i, C.clamp((cy - py) / span, -1, 1) * 12); }, false);
            text(TYPE_SHORT[type], cx, 400, 15, type === 'peak' ? DIM : AMBER, { align: 'center' });
            text('Q ' + b.q.toFixed(1), cx, 424, 15, DIM, { align: 'center' });
            target('band-' + i, x, 114, w, 80, () => a.band(i));
        });
        panel(1160, 114, 398, 326);
        // Highlight the *committed* state, not an unsaved EQ draft.
        button('dsp-on', 1184, 130, 168, 'DSP EIN', a.dspOn, !!s.dspConfig.enabled);
        button('dsp-bypass', 1363, 130, 169, 'BYPASS EIN', a.dspBypass, !s.dspConfig.enabled);
        const effective = DSP.headroom(config);
        const paramNames = ['Gain', 'Frequenz', 'Q', 'Typ', 'Vorverst.'];
        const paramValue = [db(chosen.gainDb), hz(chosen.frequencyHz), chosen.q.toFixed(1), TYPE_LONG[chosen.type || 'peak'], db(config.preampDb)][s.dspParameter];
        button('dsp-param', 1184, 194, 348, paramNames[s.dspParameter] + ': ' + paramValue, a.parameter);
        button('minus', 1184, 258, 103, '−', () => a.adjust(-1));
        button('plus', 1300, 258, 103, '+', () => a.adjust(1));
        button('center', 1416, 258, 116, '0 dB', a.neutral);
        button('apply', 1184, 322, 348, 'DSP übernehmen', a.apply, true);
        const play = s.testMusic && s.testMusic.playing;
        button('test-music', 1184, 382, 168, play ? 'Stop' : 'Testmusik', a.testMusic, play);
        button('dsp-headroom', 1363, 382, 169, config.autoHeadroom ? 'Auto ' + db(effective) : 'Headroom aus', a.headroom);
        const streams = recentPcm(s);
        const cp = s.dspStatus && s.dspStatus.carplay, cpRate = cp && cp.filter && cp.filter.rate;
        const rate = (streams.length === 1 && streams[0].sampleRate) || cpRate || 48000;
        const mid = 94, curveTop = 74, curveBottom = 109;
        r.line(44, mid, 1122, mid, 1, '#38465a');
        let last = mid;
        for (let i = 0; i <= 120; i++) {
            const f = 20 * Math.pow(1000, i / 120);
            const y = C.clamp(mid - response(config, rate, f, effective) * 0.8, curveTop, curveBottom);
            if (i) r.line(44 + 8.983 * (i - 1), last, 44 + 8.983 * i, y, 2, BLUE);
            last = y;
        }
        text('EQ-Kurve · ' + rate / 1000 + ' kHz', 1157, 94, 17, DIM);
        button('music-wav-export', 44, 445, 245, 'WAV exportieren', a.exportWave);
        button('bmw-original', 305, 445, 239, 'BMW Original', a.bmwOriginal);
        button('bmw-dsp', 560, 445, 239, 'BMW DSP', a.bmwDsp);
        button('bmw-stop', 815, 445, 307, 'BMW-Test stoppen', a.bmwStop);
        text(fit(r, 'Band ' + (sel + 1) + ': ' + hz(chosen.frequencyHz) + ' · ' + TYPE_LONG[chosen.type || 'peak'] + ' · Q ' + chosen.q.toFixed(1) + ' · ' + db(chosen.gainDb), 374, 18), 1184, 476, 18, DIM);
    } else if (s.page === 1) {
        text('BASS, HÖHEN UND VERTEILUNG', 44, 90, 23, DIM, { spacing: 2 });
        C.CONTROLS.filter((c) => c.group === 'tone').forEach((c, i) => {
            const x = 44 + (i % 2) * 772, y = 117 + Math.floor(i / 2) * 163, w = 740, active = ready(c.id), sel = i === s.selected.tone;
            panel(x, y, w, 144);
            if (sel) r.strokeRoundRect(x, y, w, 144, 18, 2, BLUE);
            text(c.label, x + 26, y + 41, 28);
            text(active ? value(c.id) : 'Einrichten', x + w - 25, y + 41, 24, c.id in s.draft ? AMBER : active ? BLUE : DIM, { align: 'right' });
            const left = x + 52, right = x + w - 52, center = (left + right) / 2, n = active ? C.normalized(B[c.id], raw(c.id)) : 0;
            r.line(left, y + 90, right, y + 90, 5, '#29364a'); r.line(center, y + 76, center, y + 104, 2, '#4b5d73');
            if (active) { r.line(center, y + 90, center + n * (right - left) / 2, y + 90, 5, BLUE); r.circle(center + n * (right - left) / 2, y + 90, 12, '#d4ebff'); }
            text(c.id === 'balance' ? 'Links' : '−', left, y + 126, 17, DIM);
            text(c.id === 'balance' ? 'Rechts' : '+', right, y + 126, 17, DIM, { align: 'right' });
            target(c.id, x, y, w, 56, () => a.select(c.id));
            target(c.id + '-track', x, y + 56, w, 88, active ? (px) => { a.select(c.id); a.set(c.id, C.clamp((px - center) / ((right - left) / 2), -1, 1)); } : () => a.select(c.id), false);
        });
        button('tone-reset', 44, 435, 220, 'Auswahl auf Mitte', a.neutral);
        button('tone-minus', 280, 435, 116, '−', () => a.adjust(-1));
        button('tone-plus', 412, 435, 116, '+', () => a.adjust(1));
        button('tone-apply', 1240, 435, 316, 'Übernehmen', a.apply, true);
    } else if (s.page === 2 && s.profileEdit) {
        const edit = s.profileEdit;
        panel(44, 95, 1514, 300);
        text('Profilname bearbeiten', 77, 151, 30);
        edit.chars.forEach((char, i) => {
            const x = 77 + i * 78, selected = i === edit.cursor;
            r.roundRect(x, 186, 67, 81, 8, selected ? '#25527a' : '#192330');
            text(char, x + 33, 238, 30, selected ? BLUE : WHITE, { align: 'center' });
        });
        button('cursor', 72, 309, 286, 'Zeichen wählen', a.next);
        button('char-down', 375, 309, 155, '−', () => a.adjust(-1));
        button('char-up', 547, 309, 155, '+', () => a.adjust(1));
        button('save-name', 1238, 310, 277, 'Name speichern', a.profileName, true);
        button('delete-profile', 44, 410, 335, 'DSP-Profil löschen', a.profileDelete);
        button('cancel-name', 396, 410, 255, 'Abbrechen', a.profileCancel);
    } else if (s.page === 2) {
        text('SCHNELL ZU DEINEM SOUND', 44, 89, 23, DIM, { spacing: 2 });
        s.profiles.forEach((p, i) => {
            const x = 44 + (i % 3) * 513, y = 119 + Math.floor(i / 3) * 141, on = i === s.selected.profile, saved = s.store.state.dspProfiles[p[0]], old = s.store.state.profiles[p[0]];
            panel(x, y, 487, 120); if (on) r.strokeRoundRect(x, y, 487, 120, 18, 2, BLUE);
            text(saved && saved.name || p[1], x + 27, y + 44, 28, on ? BLUE : WHITE);
            text(i < 3 ? ['DSP-Bänder auf 0 dB', 'Tiefe Frequenzen anheben', 'Mitten und Sprachverständlichkeit'][i] : saved ? '7 DSP-Bänder gespeichert' : old ? 'Bisheriges BMW-Profil vorhanden' : 'Freier Speicherplatz', x + 27, y + 84, 20, DIM);
            target('profile-' + i, x, y, 487, 120, () => a.profile(i));
        });
        button('load', 44, 415, 300, 'Vorschau laden', a.load);
        button('save', 366, 415, 300, 'Auswahl speichern', a.save);
        button('profile-edit', 688, 415, 300, 'Profil bearbeiten', a.profileEdit);
        button('profile-apply', 1115, 415, 442, 'Vorbereiteten Klang übernehmen', a.apply, true);
    } else if (s.page === 3) {
        panel(44, 92, 414, 358); panel(482, 92, 1075, 358);
        text('BMW-KLANGREGLER', 72, 136, 22, DIM, { spacing: 1 });
        C.DETECT_ORDER.forEach((id, i) => {
            const c = C.CONTROLS.find((x) => x.id === id), b = B[id];
            text(c.label, 72, 190 + i * 52, 27);
            text(b ? 'eingerichtet' : '—', 430, 190 + i * 52, 22, b ? BLUE : DIM, { align: 'right' });
        });
        const rec = s.detect, result = s.detectResult;
        if (result) {
            text('Erkannt · bitte prüfen', 516, 140, 31);
            result.forEach((b, i) => {
                const c = C.CONTROLS.find((x) => x.id === b.control);
                const where = b.kind === 'sink' ? 'Ausgang ' + b.entity : b.kind === 'system' ? 'System' : 'Fahrzeug-EQ ' + b.entity;
                text(fit(r, c.label + ':  ' + where + ' · Wert ' + b.key + ' · Bereich ' + b.low + ' … ' + b.high, 1005, 23), 516, 196 + i * 40, 23, WHITE);
            });
            if (result.length < 4) text('Nicht bewegte Regler bleiben unverändert.', 516, 196 + result.length * 40, 21, DIM);
            button('detect-save', 830, 380, 374, 'Speichern', a.detectSave, true);
            button('detect-cancel', 1225, 380, 294, 'Verwerfen', a.detectCancel);
        } else if (rec) {
            text('Erkennung läuft', 516, 140, 31, AMBER);
            [rec.observed + ' BMW-Audiowerte werden beobachtet · ' + (s.detectFound || 0) + ' Regler bewegt',
             'Öffne jetzt das BMW-Menü Klang (Lautstärke nicht ändern) und stelle nacheinander:',
             'Bass ganz nach links und ganz nach rechts, danach Höhen, Balance und Fader genauso.',
             'Die App darf dabei im Hintergrund sein. Danach zurückkehren und auswerten.'].forEach((v, i) => text(fit(r, v, 1005, 23), 516, 196 + i * 40, 23, i ? DIM : WHITE));
            button('detect-evaluate', 830, 380, 374, 'Auswerten', a.detectEvaluate, true);
            button('detect-cancel', 1225, 380, 294, 'Abbrechen', a.detectCancel);
        } else {
            text('Automatisch einrichten', 516, 140, 31);
            ['1 · Erkennung starten.',
             '2 · Im BMW-Menü Klang Bass ganz nach links und ganz nach rechts stellen.',
             '3 · Danach Höhen, Balance und Fader genauso (nur, was dein BMW anbietet).',
             '4 · Zurück in die App und auswerten. Es wird nur gelesen, nichts geschrieben.'].forEach((v, i) => text(fit(r, v, 1005, 23), 516, 196 + i * 40, 23, DIM));
            button('detect-start', 830, 380, 374, 'Erkennung starten', a.detectStart, true);
        }
        text('Die DSP-Bänder und der CarPlay-EQ brauchen diese Einrichtung nicht.', 44, 483, 22, DIM);
    } else if (s.page === 5) {
        const cp = s.dspStatus && s.dspStatus.carplay, f = cp && cp.filter;
        panel(44, 92, 760, 330); panel(828, 92, 730, 330);
        text('CARPLAY-EQ', 73, 136, 23, DIM, { spacing: 1 });
        const phase = !cp ? 'DSP-Dienst 0.3.1 fehlt' : cp.busy ? 'Wird umgeschaltet …' : { active: 'Aktiv', starting: 'Startet …', pending: 'Wartet auf Neustart', error: 'Fehler', off: 'Aus' }[cp.phase] || cp.phase;
        const secs = f && f.rate ? Math.round(f.processed_frames / f.rate) + ' s gefiltert · ' + Math.round(f.bypassed_frames / f.rate) + ' s Bypass' : '--';
        [['Schalter', cp ? cp.enabled ? 'Ein' : 'Aus' : '--'], ['Zustand', phase],
         ['Filter in CarPlay', cp && cp.phase === 'active' ? 'Geladen (PID ' + cp.pid + ')' : 'Nicht geladen'],
         ['Musik', f ? (f.armed ? 'DSP aktiv · ' : 'Bypass · ') + (f.rate ? f.rate / 1000 + ' kHz' : 'keine Wiedergabe') : '--'], ['Laufzeit', secs],
         ['Rechenzeit je Block', f && f.dsp_blocks ? (f.dsp_avg_us / 1000).toFixed(2) + ' ms mittel · ' + (f.dsp_max_us / 1000).toFixed(2) + ' ms max' : '--'],
         ['Übernommen / abgelehnt', f ? f.applies + ' / ' + f.rejects : '--']].forEach((v, i) => {
            text(v[0], 73, 176 + i * 34, 21, DIM);
            text(fit(r, v[1], 400, 20), 774, 176 + i * 34, 20, WHITE, { align: 'right' });
        });
        text('SO FUNKTIONIERT ES', 856, 136, 23, DIM, { spacing: 1 });
        const note = cp && (cp.reason || cp.error);
        (note ? [note] : []).concat(['Wie bei Waze: Beim Start wird der Filter vor CarPlay',
            'eingebunden und bleibt, bis du ihn ausschaltest.', 'Nur Ein/Aus startet CarPlay einmal neu (ca. 10 s).',
            'DSP EIN, BYPASS und alle Bänder wirken sofort.', 'Telefon, Siri und Navi bleiben unberührt; bei einem',
            'CarPlay-Absturz schaltet sich der Filter selbst aus.']).slice(0, 7).forEach((v, i) => text(fit(r, v, 672, 21), 856, 176 + i * 34, 21, i === 0 && note ? AMBER : DIM));
        const confirm = s.carplayConfirm && Date.now() - s.carplayConfirm.at < 8000;
        button('carplay-toggle', 44, 435, 360, confirm ? 'Zum Bestätigen tippen' : cp && cp.enabled ? 'CarPlay-EQ ausschalten' : 'CarPlay-EQ einschalten', a.carplayToggle, !!(cp && cp.enabled) || confirm);
        if (cp && cp.enabled && cp.phase !== 'active') button('carplay-activate', 420, 435, 300, 'Jetzt aktivieren', a.carplayActivate);
        button('carplay-refresh', 736, 435, 240, 'Status lesen', a.carplayRefresh);
        text('Nur im Stand', 1000, 468, 20, DIM);
    } else {
        const shot = s.snapshot || { points: [], scopes: [], errors: [] };
        panel(44, 92, 760, 310); panel(828, 92, 730, 310);
        text('VERBINDUNG & WERTE', 73, 136, 23, DIM, { spacing: 1 });
        const streams = recentPcm(s);
        const processing = streams.filter((stream) => stream.lastFilteredAt && Date.now() - stream.lastFilteredAt < 3000);
        [['BMW-Medienroute', s.bmwSource], ['DSP-Dienst', s.dspOnline ? (s.dspConfig.enabled ? 'Verbunden · Filter an' : 'Verbunden · Bypass') : 'Nicht verfügbar'],
         ['PCM jetzt', processing.length ? processing.map((x) => x.source).join(', ') : streams.length ? 'PCM ohne bestätigte Filterung' : 'Kein PCM festgestellt'],
         ['PCM-Frames gesamt', s.dspOnline ? s.dspStatus.frames : '--'], ['BMW-Klangwerte', shot.points.length],
         ['CarPlay-EQ', (() => { const cp = s.dspStatus && s.dspStatus.carplay; return !cp ? 'Dienst zu alt' : cp.phase === 'active' ? 'Aktiv' : cp.enabled ? 'Ein · ' + cp.phase : 'Aus'; })()],
         ['Radio / Bluetooth', 'Nicht angebunden']].forEach((v, i) => {
            text(v[0], 73, 171 + i * 32, 21, DIM);
            text(fit(r, v[1], 365, 19), 774, 171 + i * 32, 19, WHITE, { align: 'right' });
        });
        text('LETZTE MELDUNGEN', 856, 136, 23, DIM, { spacing: 1 });
        const errors = [s.dspError, s.diagnostics].filter(Boolean).concat(shot.errors, s.audio.errors).slice(0, 5);
        (errors.length ? errors : ['Keine Fehler gemeldet', 'Rücklesen bestätigt den Zahlenwert.', 'Die hörbare Wirkung wird im Fahrzeug geprüft.']).forEach((v, i) => text(fit(r, v, 672, 21), 856, 185 + i * 40, 21, errors.length ? AMBER : DIM));
        button('export', 44, 425, 365, 'Diagnose exportieren', a.export);
        button('discard', 432, 425, 365, 'Entwurf verwerfen', a.discard);
        text('Export: equalizer-diagnostics.json im App-Datenordner', 828, 459, 21, DIM);
    }
    r.fillRect(0, 499, 1600, 21, '#0a111c');
    text(fit(r, (s.busy ? '● ' : '') + s.status, 1490, 17), 44, 516, 17, s.busy ? AMBER : DIM);
    // Native HMI bar remains available without touch routing or the GPU renderer.
    s.targets = targets; r.targets = focusTargets;
    const live = recentPcm(s).some((x) => x.lastFilteredAt && Date.now() - x.lastFilteredAt < 3000);
    const cpLive = s.dspStatus && s.dspStatus.carplay && s.dspStatus.carplay.phase === 'active';
    const badge = s.page === 0 ? !s.dspOnline ? 'DSP OFFLINE' : (live || cpLive) && s.dspConfig.enabled ? 'DSP LIVE' : s.dspConfig.enabled ? 'DSP BEREIT' : 'BYPASS'
        : s.page === 5 ? cpLive ? 'CARPLAY EQ' : 'CARPLAY AUS' : s.connected ? 'BMW AUDIO' : 'BMW OFFLINE';
    G.frame(r, t, s.tabs, s.page, [{ text: s.busy ? 'ARBEITET' : badge, color: s.dspOnline || s.connected ? BLUE : DIM }]);
}
module.exports = { draw, response };
