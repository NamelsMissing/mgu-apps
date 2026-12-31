'use strict';
/**
 * Centre-screen main page (0.7.1): a to-scale live miniature of the KOMBI
 * (selected layout, live values, colour, map window, intro/sweep state) and
 * status cards beside it. Centre screen only: nothing here reaches the
 * cluster.
 *
 * 0.7.2: drawn ONLY with vector calls (rect, arc, line, text). On the car the
 * page surface is the HMI Recorder, which has no pixel blit for plain images
 * ("Recorder.blit: not a layer" in 0.7.1). Faces are the same artwork as in
 * the KOMBI, painted through a scale/offset proxy; recording costs < 1 ms.
 */
const L = require('./layout_panels.js');
const D = require('./sixwb_dials.js');
const { PANEL_TEST_MS, centreModeOf } = require('./cluster_layers.js');
const F = require('./fseries_dials.js');

const KW = 1920, KH = 720;
const MINI = { x: 24, y: 52, w: 1056, h: 396 };        // 1920x720 at 0.55
const S = MINI.w / KW;
const NAMES = { cockpit: 'Live Cockpit', stock: 'BMW original', sixwb: 'BMW 6WB', oem: 'G21 OEM-style', g80: 'G80-inspired',
    sport: 'M Sport', classic: 'Classic', minimal: 'Minimal digital', fseries: 'Round dials + animation' };
const GREEN = '#2fd27a', MAGENTA = '#ff4fc3';

const kx = (x) => MINI.x + x * S, ky = (y) => MINI.y + y * S;

function drawMiniature(cv, t, m) {
    const { st, layout, accentHex } = m;
    cv.roundRect(MINI.x - 6, MINI.y - 6, MINI.w + 12, MINI.h + 12, 22, '#1a2029');
    cv.roundRect(MINI.x, MINI.y, MINI.w, MINI.h, 18, '#000000');
    // The map (Google Maps / Waze app, BMW map, lyrics) and BMW's bottom strip.
    const covered = layout !== 'stock' && m.cover !== false;
    const centre = layout === 'stock' ? 'map' : centreModeOf({ layout, centreView: m.centreView });
    const win = covered ? (centre === 'map' ? L.MAP_WINDOW : null) : { x: 416, y: 0, w: 1088, h: 600, r: 0 };
    if (layout !== 'stock' && centre === 'animation') {
        // The centre animation: glow in the instrument colour, the picture standing on the bottom edge.
        const c = F.CENTRE, px = c.x + (c.w - c.picW) / 2;
        cv.gradientRect(kx(c.x), ky(c.y + 120), c.w * S, (c.h - 120) * S, [[0, '#00000000'], [0.6, accentHex + '40'], [1, accentHex + '18']]);
        cv.strokeRoundRect(kx(px), ky(c.y + c.h - c.picH), c.picW * S, c.picH * S, 10, 1, accentHex + '60');
        const ci = m.centre || {};
        cv.text('CENTRE ANIMATION', kx(960), ky(300), 17, '#e8eef4', { align: 'center', font: 'bold', spacing: 1.2, literal: true });
        cv.text(String(ci.loading ? 'preparing animation ... ' + Math.round(100 * (ci.progress || 0)) + ' %' : ci.status || 'not loaded').slice(0, 44), kx(960), ky(300) + 22, 13, '#9fb2c4', { align: 'center', literal: true });
        if (ci.full) cv.text(String(ci.full), kx(960), ky(300) + 58, 13, '#9fb2c4', { align: 'center', literal: true });
        if (ci.error) cv.text(String(ci.error).slice(0, 46), kx(960), ky(300) + 40, 12, '#ffb35a', { align: 'center', literal: true });
    }
    if (win) {
        cv.gradientRect(kx(win.x), ky(win.y) + (win.y ? 0 : 6), win.w * S, win.h * S - (win.y ? 0 : 6), [[0, '#1b2b3a'], [1, '#0b131a']]);
        for (let i = 1; i < 6; i++) if (i * 100 > win.y && i * 100 < win.y + win.h) cv.fillRect(kx(win.x), ky(i * 100), win.w * S, 1, '#ffffff10');
        if (covered) cv.strokeRoundRect(kx(win.x), ky(win.y), win.w * S, win.h * S, win.r * S, 2, accentHex + 'a0');
        cv.text(m.centreLabel, kx(960), ky(320) - 4, 17, '#8fa9bf', { align: 'center', literal: true });
        cv.text(m.wazeLine, kx(960), ky(320) + 20, 13, '#5f7486', { align: 'center', literal: true });
    }
    cv.fillRect(MINI.x + 12, ky(604), MINI.w - 24, 1, '#ffffff18');
    cv.text('BMW bottom strip', kx(960), ky(668), 14, '#3f4a55', { align: 'center', literal: true });
    if (layout === 'stock') {
        cv.text('BMW original instruments', kx(212), ky(330), 18, '#5f6c78', { align: 'center', literal: true });
        cv.text('BMW original instruments', kx(1708), ky(330), 18, '#5f6c78', { align: 'center', literal: true });
        return;
    }
    if (m.st.introPlaying) {
        // Mirrors what the KOMBI shows: the intro covers sides and centre.
        cv.gradientRect(MINI.x + 4, ky(48), MINI.w - 8, 548 * S, [[0, '#190634'], [0.55, '#6a1a62'], [1, '#ff7a4a']]);
        cv.text('START-UP INTRO', kx(960), ky(300), 26, '#ffe6f6', { align: 'center', font: 'bold', spacing: 2, literal: true });
        cv.text('layout and needle sweep follow', kx(960), ky(300) + 28, 16, '#f0b9dc', { align: 'center', literal: true });
        return;
    }
    if (layout === 'fseries') {
        F.dialsFor(m.rpm).forEach((dial) => {
            const size = F.FACE_DRAW * S, x = kx(dial.cx) - size / 2, y = ky(dial.cy) - size / 2;
            F.paintFace(L.scaled(cv, size / F.FACE_TEX, x, y), dial, accentHex);
            const v = m.data[dial.key], f = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.max(0, Math.min(1, v / dial.max)) : 0;
            const a = (F.A0 + (F.A1 - F.A0) * f) * Math.PI / 180, r = size * 0.39;
            if (f > 0.003) cv.arc(kx(dial.cx), ky(dial.cy), r - 2, r + 1, F.A0, F.A0 + (F.A1 - F.A0) * f, accentHex);
            cv.line(kx(dial.cx), ky(dial.cy), kx(dial.cx) + Math.sin(a) * r, ky(dial.cy) - Math.cos(a) * r, 3, '#ff4520');
            cv.circle(kx(dial.cx), ky(dial.cy), 6, '#1b222c');
            const rw = F.READ_DRAW_W * S;
            F.paintReadout(L.scaled(cv, rw / F.READ_W, kx(dial.cx) - rw / 2, ky(dial.cy + 18)), dial, m.data, accentHex);
        });
        F.SMALL.forEach((g) => {
            const size = F.SMALL_TEX * S;
            F.paintSmall(L.scaled(cv, size / F.SMALL_TEX, kx(g.cx) - size / 2, ky(g.cy) - size / 2), g, m.data, { tankLitres: m.tankLitres }, accentHex);
        });
        return;
    }
    if (layout === 'sixwb') {
        D.positionsFor(m.rpm).forEach((pos) => {
            const x = kx(pos.x), y = ky(pos.y), size = D.DRAW_SIZE * S, cx = x + size / 2, cy = y + size / 2;
            D.paintFace(L.scaled(cv, size / D.SIZE, x, y), pos, accentHex, m.sixwbTheme);
            const v = m.data[pos.key], f = typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v / pos.max)) : 0;
            const a = (-145 + 290 * f) * Math.PI / 180, r = size * 0.42;
            cv.line(cx, cy, cx + Math.sin(a) * r, cy - Math.cos(a) * r, 3, accentHex);
            cv.circle(cx, cy, 6, '#1b222c');
        });
        return;
    }
    const b = { dx: 90, dy: 118, w: 204, h: 122 };
    L.sidesFor(m.rpm).forEach((side) => {
        const x = kx(side.x), y = ky(side.y), size = L.DRAW * S;
        L.paintFace(L.scaled(cv, size / L.U, x, y), layout, side, accentHex);
        const v = m.data[side.key];
        if (typeof v === 'number' && Number.isFinite(v))
            L.drawProgress(cv, layout, side, L.fraction(layout, side, v), x, y, size / L.U, L.bandHex(layout, accentHex));
        L.paintReadout(L.scaled(cv, b.w * S / 160, x + b.dx * S, y + b.dy * S), side, m.data, accentHex, layout);
    });
}

function pill(cv, x, y, text, color) {
    const w = cv.textWidth(text, 16, { font: 'bold' }) + 26;
    cv.roundRect(x - w, y, w, 28, 14, color + '30');
    cv.text(text, x - w / 2, y + 20, 16, color, { align: 'center', font: 'bold', literal: true });
}
function card(cv, t, x, y, w, h, title) {
    cv.roundRect(x, y, w, h, 14, t.panelEdge || '#242c39');
    cv.roundRect(x + 1, y + 1, w - 2, h - 2, 13, t.panelBottom || '#0a0d13');
    cv.text(title, x + 18, y + 27, 15, t.dim, { font: 'bold', spacing: 1.2 });
}
function row(cv, t, x, y, label, value, color) {
    cv.text(label, x, y, 18, t.dim);
    cv.text(String(value), x + 440, y, 18, color || t.text, { align: 'right' });
}

/**
 * m = { st (ClusterLayers.status()), layout, accentHex, data {speed,rpm,stage,gear,oil,coolant},
 *       waze, driveMode, intro, testNotice, sixwbTheme }
 */
function renderMainPage(cv, t, G, m) {
    const st = m.st;
    G.frame(cv, t, ['Custom Cluster'], 0, [{ text: st.ready ? 'RENDERER READY' : 'RENDERER OFFLINE' }]);
    const intro = st.introPlaying, inKombi = st.panelActive;
    m.centreLabel = intro ? 'Start-up intro playing' : 'Maps app / BMW map';
    m.wazeLine = m.waze || '';
    drawMiniature(cv, t, m);
    cv.text((NAMES[m.layout] || m.layout || 'Unknown').toUpperCase(), MINI.x + 22, MINI.y + 30, 17, '#c9d4de', { font: 'bold', spacing: 1.3, literal: true });
    pill(cv, MINI.x + MINI.w - 14, MINI.y + 10, intro ? 'INTRO' : inKombi ? 'IN KOMBI' : 'PREVIEW',
        intro ? MAGENTA : inKombi ? GREEN : '#8a95a6');

    // Card 1: may the KOMBI show it right now?
    const X = 1100, W = 476;
    card(cv, t, X, 52, W, 150, 'KOMBI SAFE');
    const ok = st.drivingAllowed ? st.allowed : st.parked;
    cv.text(ok ? (st.parked ? 'Ready' : 'Ready · driving') : 'Not now', X + 18, 114, 32, ok ? GREEN : t.warn, { font: 'bold' });
    cv.text(String((st.drivingAllowed ? st.autoGuard : st.testGuard) || '').replace(/^Ready: /, '').slice(0, 44), X + 18, 140, 16, t.dim);
    const speed = st.speedKmh == null ? '-' : Math.round(st.speedKmh) + ' km/h';
    const rpm = st.engineRpm == null ? '-' : Math.round(st.engineRpm) + ' rpm';
    cv.text('Selector ' + (st.gearLabel || st.gearPosition || '?') + '   ·   ' + speed + '   ·   ' + rpm, X + 18, 168, 18, t.text);
    cv.text('Data ' + (st.sampleAgeSeconds == null ? 'none yet' : st.sampleAgeSeconds + ' s old'), X + 18, 192, 15,
        st.live ? t.dim : t.warn);

    // Card 2: what the KOMBI is doing.
    card(cv, t, X, 214, W, 108, 'KOMBI STATUS');
    let line = m.testNotice, color = t.text;
    if (st.kombiFault && !inKombi) { line = 'KOMBI restarted during a test'; color = t.warn; }
    else if (intro) { line = 'Start-up intro, then layout'; color = MAGENTA; }
    else if (inKombi && st.autoRun) { line = st.parked ? 'Shown automatically while parked' : 'Shown while driving'; color = GREEN; }
    else if (inKombi) { line = 'Test active · ' + st.secondsLeft + ' s left'; color = GREEN; }
    else if (st.quarantine) { line = 'Kept off by cluster-render until next ignition'; color = t.warn; }
    else if (st.autoMode === 'parked' || st.autoMode === 'always') line = 'Automatic: ' + String(st.autoReason || 'waiting for P');
    cv.text(String(line).slice(0, 42), X + 18, 266, 21, color, { font: inKombi ? 'bold' : undefined });
    if (inKombi && !st.autoRun && !intro) {
        cv.roundRect(X + 18, 286, W - 36, 8, 4, '#1b222c');
        cv.roundRect(X + 18, 286, Math.max(8, (W - 36) * Math.min(1, st.secondsLeft * 1000 / PANEL_TEST_MS)), 8, 4, GREEN);
    } else if (st.kombiFault && !inKombi) cv.text('Auto mode paused until app restart · ' + String(st.kombiFault).slice(0, 8), X + 18, 302, 15, t.warn);
    else cv.text('Last: ' + String(st.disarmReason || '-').slice(0, 50), X + 18, 302, 15, t.dim);

    // Card 3: look & behaviour.
    card(cv, t, X, 334, W, 124, 'INSTRUMENTS');
    cv.text('Colour', X + 18, 380, 17, t.dim);
    cv.text(m.accentHex.toUpperCase(), X + W - 76, 380, 17, t.text, { align: 'right', literal: true });
    cv.roundRect(X + W - 64, 365, 46, 18, 8, m.accentHex);
    const src = m.colorSource || ['Colour source', '-'];
    row(cv, t, X + 18, 403, src[0], src[1]);
    row(cv, t, X + 18, 426, 'KOMBI', m.autoMode || '-');
    const scale = m.rpm || {};
    row(cv, t, X + 18, 449, 'Rev counter', scale.max ? '0-' + scale.max + ' (' + scale.name + (scale.source === 'learned' ? ', learned' : '') + ')' : '-');

    const ci = m.centre || {};
    cv.text('Renderer ' + (st.ready ? 'connected' : 'offline') + '  ·  slot ' + String(st.panelTargetState || '-').slice(0, 24) +
        (st.vehicleHold ? '  ·  car ' + String(st.vehicleState || '') : '') +
        (ci.notice ? '  ·  ' + String(ci.notice).slice(0, 40) : ''),
        MINI.x, 490, 16, st.ready && !st.vehicleHold ? t.dim : t.warn);
    cv.text(st.drivingAllowed ? 'Also while driving: BMW returns when speed data is late. Warning lights stay visible.' :
        'Parked only (P, stopped, fresh data). BMW indicators stay visible.', X + W, 490, 16, t.warn, { align: 'right' });
    return cv;
}
module.exports = { renderMainPage, MINI, NAMES };
