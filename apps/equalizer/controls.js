'use strict';

const CONTROLS = [
    { id: 'eq100', label: '100 Hz', group: 'eq' },
    { id: 'eq200', label: '200 Hz', group: 'eq' },
    { id: 'eq500', label: '500 Hz', group: 'eq' },
    { id: 'eq1k', label: '1 kHz', group: 'eq' },
    { id: 'eq2k', label: '2 kHz', group: 'eq' },
    { id: 'eq5k', label: '5 kHz', group: 'eq' },
    { id: 'eq10k', label: '10 kHz', group: 'eq' },
    { id: 'bass', label: 'Bass', group: 'tone' },
    { id: 'treble', label: 'Höhen', group: 'tone' },
    { id: 'balance', label: 'Balance', group: 'tone' },
    { id: 'fader', label: 'Fader', group: 'tone' },
];
const integer = (n) => typeof n === 'number' && isFinite(n) && Math.floor(n) === n;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const rawValue = (n) => integer(n) && n >= -32768 && n <= 32767;

function pointId(p) { return p.kind + ':' + p.entity + ':' + p.key; }
function validPoint(p) {
    if (!p || !rawValue(p.value) || !integer(p.key) || !integer(p.entity)) return false;
    return p.kind === 'car' ? (p.entity === 1 || p.entity === 2) && rawValue(p.key)
        : (p.kind === 'system' && p.entity === 0 || p.kind === 'sink' && p.entity > 0 && p.entity <= 65535)
          && p.key >= 0 && p.key <= 65535;
}
function index(points) {
    const out = {};
    for (const p of points || []) {
        if (!validPoint(p) || out[pointId(p)]) throw new Error('Ungültige oder doppelte Audiowerte.');
        out[pointId(p)] = p;
    }
    return out;
}
function validBinding(b) {
    return !!b && CONTROLS.some((c) => c.id === b.control) && validPoint(Object.assign({}, b, { value: b.center }))
        && b.id === pointId(b) && rawValue(b.low) && rawValue(b.high) && b.low < b.high
        && b.center > b.low && b.center < b.high && (b.direction === 1 || b.direction === -1)
        && b.learned === true;
}

// All four snapshots come from explicit user captures. No speculative key, unit,
// frequency mapping or value range is used to write the car's audio settings.
function learn(control, snapshots, bindings) {
    if (!CONTROLS.some((c) => c.id === control) || snapshots.length !== 4) throw new Error('Vier Messungen erforderlich.');
    const [center, minimum, maximum, back] = snapshots.map(index);
    const inventory = Object.keys(center).sort().join('|');
    if ([minimum, maximum, back].some((s) => Object.keys(s).sort().join('|') !== inventory)) throw new Error('Audio-Werteliste hat sich während der Einrichtung verändert. Messung wiederholen.');
    const matches = Object.keys(center).filter((id) => {
        const c = center[id], l = minimum[id], h = maximum[id], r = back[id];
        return l && h && r && c.value === r.value && l.value !== h.value
            && c.value > Math.min(l.value, h.value) && c.value < Math.max(l.value, h.value);
    });
    if (matches.length !== 1) throw new Error(matches.length
        ? 'Mehrere Werte ändern sich. Zuordnung nicht eindeutig; Messung wiederholen.'
        : 'Kein passender Regler erkannt. BMW-Regler prüfen und Messung wiederholen.');
    const id = matches[0], p = center[id];
    if (Object.keys(bindings || {}).some((k) => k !== control && bindings[k].id === id)) throw new Error('Dieser Audiowert ist bereits einem anderen Regler zugeordnet.');
    const b = Object.assign({}, p, { id, control, center: p.value,
        low: Math.min(minimum[id].value, maximum[id].value), high: Math.max(minimum[id].value, maximum[id].value),
        direction: maximum[id].value > minimum[id].value ? 1 : -1, learned: true, at: new Date().toISOString() });
    delete b.value;
    if (!validBinding(b)) throw new Error('Reglerbereich nicht plausibel.');
    return b;
}
// Automatic detection (replaces 4 captures per control): while the user moves
// Bass, Höhen, Balance and Fader one after another fully down and up in the BMW
// sound menu, the app polls every readable audio value. Values that change
// together are one control (the first of sink/system/car is used); the
// remaining controls are assigned in the order they were first moved. The range
// is the measured minimum/maximum, the centre its midpoint. Nothing is written.
const DETECT_ORDER = ['bass', 'treble', 'balance', 'fader'];
const KIND_ORDER = { sink: 0, system: 1, car: 2 };
function recorder(points) {
    const rec = { baseline: {}, last: {}, seen: {}, tick: 0, observed: 0, startedAt: Date.now() };
    for (const p of points || []) if (validPoint(p)) { const id = pointId(p); rec.baseline[id] = p; rec.last[id] = p.value; }
    return rec;
}
function observe(rec, points) {
    rec.tick++; rec.observed = 0;
    for (const p of points || []) {
        const id = pointId(p);
        if (!validPoint(p) || !(id in rec.baseline)) continue;
        rec.observed++;
        const before = rec.last[id]; rec.last[id] = p.value;
        if (p.value === before) continue;
        const s = rec.seen[id] || (rec.seen[id] = { min: rec.baseline[id].value, max: rec.baseline[id].value, ticks: [] });
        s.min = Math.min(s.min, p.value); s.max = Math.max(s.max, p.value); s.ticks.push(rec.tick);
    }
    return rec;
}
function changedControls(rec) {
    const groups = {};
    Object.keys(rec.seen).forEach((id) => {
        const s = rec.seen[id];
        if (s.max - s.min < 2) return;
        const sig = s.ticks.join(',');
        (groups[sig] = groups[sig] || []).push(id);
    });
    return Object.keys(groups).map((sig) => {
        const ids = groups[sig].sort((a, b) => KIND_ORDER[rec.baseline[a].kind] - KIND_ORDER[rec.baseline[b].kind] || (a < b ? -1 : 1));
        return { id: ids[0], coupled: ids.slice(1), first: rec.seen[ids[0]].ticks[0] };
    }).sort((a, b) => a.first - b.first);
}
function detect(rec) {
    const found = changedControls(rec);
    if (!found.length) throw new Error('Keine Änderung erkannt. Im BMW-Klangmenü jeden Regler ganz nach links und ganz nach rechts bewegen.');
    if (found.length > DETECT_ORDER.length) throw new Error(found.length + ' Werte haben sich unabhängig verändert. Nur Bass, Höhen, Balance und Fader bewegen, Lautstärke nicht ändern.');
    if (found.some((f, i) => i && f.first === found[i - 1].first)) throw new Error('Zwei Regler wurden gleichzeitig verändert. Erkennung wiederholen und die Regler nacheinander bewegen.');
    return found.map((f, i) => {
        const p = rec.baseline[f.id], s = rec.seen[f.id], center = Math.round((s.min + s.max) / 2);
        const b = { kind: p.kind, entity: p.entity, key: p.key, id: f.id, control: DETECT_ORDER[i], center, low: s.min, high: s.max,
            direction: 1, learned: true, detected: true, at: new Date().toISOString() };
        if (p.name) b.name = p.name;
        if (!validBinding(b)) throw new Error('Messbereich für ' + DETECT_ORDER[i] + ' nicht plausibel (' + s.min + ' … ' + s.max + ').');
        return b;
    });
}
function normalized(b, raw) {
    if (!validBinding(b) || !rawValue(raw) || raw < b.low || raw > b.high) return null;
    const d = raw - b.center;
    return (d >= 0 ? d / (b.high - b.center) : d / (b.center - b.low)) * b.direction;
}
function rawFromNormalized(b, n) {
    if (!validBinding(b) || typeof n !== 'number' || !isFinite(n)) throw new Error('Ungültiger Reglerwert.');
    n = clamp(n, -1, 1) * b.direction;
    return clamp(Math.round(b.center + n * (n >= 0 ? b.high - b.center : b.center - b.low)), b.low, b.high);
}
function percent(b, raw) {
    const n = normalized(b, raw);
    return n === null ? '--' : (n > 0 ? '+' : '') + Math.round(n * 100) + ' %';
}
function preset(name, bindings) {
    const out = {}, eq = name === 'bass' ? [0.25, 0.18, 0.05, 0, 0, 0.05, 0.08]
        : name === 'voice' ? [-0.12, -0.08, 0.05, 0.18, 0.22, 0.08, 0] : [0, 0, 0, 0, 0, 0, 0];
    CONTROLS.forEach((c, i) => {
        const b = bindings[c.id];
        // Music presets leave speaker distribution where the user set it.
        if (!validBinding(b) || c.id === 'balance' || c.id === 'fader') return;
        const n = c.group === 'eq' ? eq[i] : c.id === 'bass' ? (name === 'bass' ? 0.2 : name === 'voice' ? -0.1 : 0)
            : name === 'voice' ? 0.12 : name === 'bass' ? 0.05 : 0;
        out[c.id] = rawFromNormalized(b, n);
    });
    return out;
}
module.exports = { CONTROLS, DETECT_ORDER, clamp, rawValue, validPoint, pointId, index, validBinding, learn, recorder, observe, changedControls, detect, normalized, rawFromNormalized, percent, preset };
