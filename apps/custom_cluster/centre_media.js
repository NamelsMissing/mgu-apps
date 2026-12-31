'use strict';
/**
 * Centre animation for the KOMBI (0.9.0): an animated GIF between the dials,
 * as in the owner's reference video (round dials, a moving picture in the
 * middle, a glow behind it in the instrument colour).
 *
 * How it reaches the cluster cheaply:
 *   - the GIF is decoded once on the head unit, cropped to what is not
 *     transparent, scaled to fit and reduced to one palette of at most 255
 *     colours (index 0 = transparent);
 *   - all frames go into ONE sprite atlas of palette indices (an r8 asset,
 *     1 byte a pixel, at most 2048 x 1024 = 2 MB) plus a 256 x 1 palette
 *     asset, uploaded once;
 *   - one small effect layer looks up "atlas cell of frame N -> palette" and
 *     adds the glow. Per frame only one float uniform (u_frame) is sent.
 * No per-frame pixel upload, no full-screen loops in the shader.
 *
 * Where GIFs come from (setting centreAnim):
 *   own      GIFs (0.10.0: also PNG/APNG, with soft transparency) on a USB stick (any in a folder named custom_cluster,
 *            else any *.gif up to 3 folders deep) are copied once into the
 *            app's data folder (data/centre), so they keep working without
 *            the stick; the newest one plays (or the next one at each show).
 *   gifhome  the animation GIF Home currently plays, if its data is readable
 *            for this app (best effort, read-only).
 *   drift / sunset / garage / tunnel   GIF Home's bundled pixel animations.
 * Any failure falls back to the first built-in; the reason is kept for the
 * status page.
 */
const fs = require('fs');
const path = require('path');
const { decode, probe } = require('./gif_decode.js');
const Png = require('./apng_decode.js');
const Build = require('./anim_build.js');

const ATLAS_MAX_W = 2048, ATLAS_MAX_H = 1024;
// The largest the picture is ever drawn (centre box of the round-dial layout).
const DISPLAY_MAX_W = 520, DISPLAY_MAX_H = 540;
const MIN_SCALE_FACTOR = 0.55;     // shrink at most to 55 % of display size before dropping frames
const USB_ROOTS = ['/media', '/run/media', '/mnt/usb', '/media/usb', '/media/usb0', '/mnt/media_rw'];
const MAX_IMPORTS = 24, MAX_FILE_BYTES = 40 * 1024 * 1024;
/**
 * Quality profiles (0.10.0). budget: bytes of cluster-render's pixel memory for
 * the animation. That memory is 16 MB for ALL apps together; our dials take about
 * 3.5 MB and a map app's video about 3.1 MB, hence 9.5 MB at most. share: part of
 * it that may hold lossless tiles. hz: how often the position is sent.
 */
const PROFILES = {
    // auto: up to 7.5 MB as High; up to 9.5 MB when frames or resolution would be lost otherwise.
    auto: { budget: 9500000, soft: 7500000, share: 0.3, maxFrames: 240, hz: 60, name: 'Automatic' },
    max: { budget: 9500000, share: 0.35, maxFrames: 240, hz: 60, name: 'Maximum' },
    high: { budget: 7500000, share: 0.3, maxFrames: 240, hz: 60, name: 'High' },
    balanced: { budget: 5000000, share: 0.2, maxFrames: 240, hz: 60, name: 'Balanced' },
    performance: { budget: 3000000, share: 0.1, maxFrames: 120, hz: 30, name: 'Performance' },
};
const LADDER = ['auto', 'max', 'high', 'balanced', 'performance'];
/** Profile in use for a setting after `drop` steps down; null when there is nothing lower. */
function profileFor(choice, drop) {
    let i = LADDER.indexOf(PROFILES[choice] ? choice : 'auto') + (drop || 0);
    if (drop && i > 0 && (choice === 'auto' || !PROFILES[choice])) i++;      // from auto straight to High: Maximum is no smaller
    return i < LADDER.length ? LADDER[i] : null;
}
const CACHE_FILES = 4, WORKER_SILENT_MS = 30000;
const BUILTINS = [
    ['drift', 'Pixel drift: Night City', 'drift_city.json'],
    ['sunset', 'Pixel drive: Sunset', 'sunset_drive.json'],
    ['garage', 'Pixel art: Neon Garage', 'garage_nights.json'],
    ['tunnel', 'Pixel art: Midnight Run', 'tunnel_run.json'],
];

/**
 * Turns a GIF into the atlas the KOMBI layer samples.
 * Returns { width, height (cell), cols, rows, atlasW, atlasH, frames, delays[],
 *           duration, step (frames merged), indices Buffer, palette Buffer(1024), colours, exact }
 */
function prepareGif(buf, opts) {
    opts = opts || {};
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
    const maxW = opts.displayW || DISPLAY_MAX_W, maxH = opts.displayH || DISPLAY_MAX_H;
    const AW = opts.atlasW || ATLAS_MAX_W, AH = opts.atlasH || ATLAS_MAX_H;
    // Pass 1: frame count, delays and the box that is ever not transparent.
    const delays = [];
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    const W = buf.length >= 10 ? buf.readUInt16LE(6) : 0, H = buf.length >= 10 ? buf.readUInt16LE(8) : 0;
    decode(buf, (rgba, delay) => {
        delays.push(delay);
        for (let y = 0; y < H; y++) {
            const row = y * W * 4;
            for (let x = 0; x < W; x++) {
                if (rgba[row + x * 4 + 3] < 128) continue;
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                if (y > y1) y1 = y;
            }
        }
    });
    if (x1 < 0) throw new Error('GIF is fully transparent');
    const cropW = x1 - x0 + 1, cropH = y1 - y0 + 1, n = delays.length;
    // Cell size: never larger than shown; shrink a little before dropping frames.
    const s0 = Math.min(1, maxW / cropW, maxH / cropH);
    const capacity = (s) => {
        const cw = Math.max(1, Math.round(cropW * s)), ch = Math.max(1, Math.round(cropH * s));
        return Math.floor(AW / cw) * Math.floor(AH / ch);
    };
    let s = s0;
    while (capacity(s) < n && s > s0 * MIN_SCALE_FACTOR) s *= 0.94;
    if (capacity(s) < 1) throw new Error('GIF does not fit the atlas');
    const step = Math.max(1, Math.ceil(n / capacity(s)));
    const cellW = Math.max(1, Math.round(cropW * s)), cellH = Math.max(1, Math.round(cropH * s));
    const keep = [];
    for (let i = 0; i < n; i += step) keep.push(i);
    const keptDelays = keep.map((i) => {
        let d = 0;
        for (let k = i; k < Math.min(n, i + step); k++) d += delays[k];
        return Math.max(20, d);
    });
    // Pass 2: scale every kept frame into its cell (area average, alpha-weighted).
    const cells = new Uint8Array(keep.length * cellW * cellH * 4);
    const sx = cropW / cellW, sy = cropH / cellH;
    let kept = 0;
    decode(buf, (rgba, delay, index) => {
        if (index % step !== 0 || kept >= keep.length) return;
        const base = kept * cellW * cellH * 4;
        for (let cy = 0; cy < cellH; cy++) {
            const fy0 = y0 + cy * sy, fy1 = fy0 + sy;
            for (let cx = 0; cx < cellW; cx++) {
                const fx0 = x0 + cx * sx, fx1 = fx0 + sx;
                let r = 0, g = 0, b = 0, a = 0, area = 0;
                for (let y = Math.floor(fy0); y < Math.ceil(fy1); y++) {
                    const wy = Math.min(fy1, y + 1) - Math.max(fy0, y);
                    if (wy <= 0 || y >= H) continue;
                    for (let x = Math.floor(fx0); x < Math.ceil(fx1); x++) {
                        const wx = Math.min(fx1, x + 1) - Math.max(fx0, x);
                        if (wx <= 0 || x >= W) continue;
                        const w = wx * wy, i = (y * W + x) * 4, al = rgba[i + 3] / 255;
                        r += rgba[i] * w * al; g += rgba[i + 1] * w * al; b += rgba[i + 2] * w * al;
                        a += al * w; area += w;
                    }
                }
                const o = base + (cy * cellW + cx) * 4;
                if (area > 0 && a / area >= 0.5) {
                    cells[o] = Math.round(r / a); cells[o + 1] = Math.round(g / a); cells[o + 2] = Math.round(b / a); cells[o + 3] = 255;
                }
            }
        }
        kept++;
    });
    // Palette: exact when the frames use at most 255 colours (most GIFs), else
    // the 255 most used 5-bit-per-channel bins, each at the mean of its colours.
    const exact = new Map();
    let overflow = false;
    const binCount = new Uint32Array(32768), binR = new Float64Array(32768), binG = new Float64Array(32768), binB = new Float64Array(32768);
    for (let i = 0; i < cells.length; i += 4) {
        if (!cells[i + 3]) continue;
        const r = cells[i], g = cells[i + 1], b = cells[i + 2];
        const key = (r << 16) | (g << 8) | b;
        if (!overflow && !exact.has(key)) { if (exact.size >= 255) overflow = true; else exact.set(key, exact.size + 1); }
        const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        binCount[bin]++; binR[bin] += r; binG[bin] += g; binB[bin] += b;
    }
    const palette = Buffer.alloc(256 * 4);      // entry 0: transparent
    let lookup;
    if (!overflow) {
        exact.forEach((idx, key) => {
            palette[idx * 4] = key >> 16; palette[idx * 4 + 1] = (key >> 8) & 255; palette[idx * 4 + 2] = key & 255; palette[idx * 4 + 3] = 255;
        });
        lookup = (r, g, b) => exact.get((r << 16) | (g << 8) | b);
    } else {
        const bins = [];
        for (let i = 0; i < 32768; i++) if (binCount[i]) bins.push(i);
        bins.sort((a, b) => binCount[b] - binCount[a]);
        const top = bins.slice(0, 255);
        const pr = [], pg = [], pb = [];
        top.forEach((bin, i) => {
            const c = binCount[bin];
            pr.push(Math.round(binR[bin] / c)); pg.push(Math.round(binG[bin] / c)); pb.push(Math.round(binB[bin] / c));
            palette[(i + 1) * 4] = pr[i]; palette[(i + 1) * 4 + 1] = pg[i]; palette[(i + 1) * 4 + 2] = pb[i]; palette[(i + 1) * 4 + 3] = 255;
        });
        const lut = new Uint8Array(32768);
        bins.forEach((bin) => {
            const r = binR[bin] / binCount[bin], g = binG[bin] / binCount[bin], b = binB[bin] / binCount[bin];
            let best = 0, bd = Infinity;
            for (let i = 0; i < pr.length; i++) {
                const dr = r - pr[i], dg = g - pg[i], db = b - pb[i], d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
                if (d < bd) { bd = d; best = i; }
            }
            lut[bin] = best + 1;
        });
        lookup = (r, g, b) => lut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
    }
    // Atlas of indices: frames row by row; width a multiple of 4.
    const cols = Math.max(1, Math.min(keep.length, Math.floor(AW / cellW)));
    const rows = Math.ceil(keep.length / cols);
    const atlasW = Math.min(AW, Math.ceil(cols * cellW / 4) * 4), atlasH = rows * cellH;
    const indices = Buffer.alloc(atlasW * atlasH);
    for (let f = 0; f < keep.length; f++) {
        const ox = (f % cols) * cellW, oy = Math.floor(f / cols) * cellH, base = f * cellW * cellH * 4;
        for (let y = 0; y < cellH; y++) for (let x = 0; x < cellW; x++) {
            const i = base + (y * cellW + x) * 4;
            if (cells[i + 3]) indices[(oy + y) * atlasW + ox + x] = lookup(cells[i], cells[i + 1], cells[i + 2]) || 0;
        }
    }
    const duration = keptDelays.reduce((a, b) => a + b, 0);
    return { width: cellW, height: cellH, cols, rows, atlasW, atlasH, frames: keep.length, sourceFrames: n,
        delays: keptDelays, duration, step, indices, palette, colours: overflow ? 255 : exact.size, exact: !overflow,
        source: { width: W, height: H, cropW, cropH } };
}

/** Frame index at a time (ms since start) for looping delays. */
function frameAt(delays, ms) {
    const total = delays.reduce((a, b) => a + b, 0);
    if (!(total > 0) || delays.length < 2) return 0;
    let t = ((ms % total) + total) % total;
    for (let i = 0; i < delays.length; i++) { if (t < delays[i]) return i; t -= delays[i]; }
    return delays.length - 1;
}

// The store build turns the resources/ folder into resources.pack (kit/tools/build.py);
// kit/pack reads that, or the plain folder during development and tests.
const packs = {};
function readBuiltin(dir, file) {
    let pack = null;
    try { pack = require('./kit/pack'); } catch (_) { /* tests without the kit: plain folder */ }
    if (pack) {
        try {
            const p = packs[dir] || (packs[dir] = pack.open(dir));
            const v = p.json(file);
            if (v && v.base64) return v;
        } catch (_) { /* fall through to the plain folder */ }
    }
    return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}

function safeName(name) {
    return path.basename(String(name || '')).replace(/[^A-Za-z0-9_.() -]/g, '_').replace(/^\.+/, '').slice(0, 80) || 'animation.gif';
}
function isGif(name) { return /\.(gif|png|apng)$/i.test(String(name)); }
/** Is this a file we can play? Checks the structure only (fast), throws if not. */
function check(data) { return Png.isPng(data) ? Png.probe(data) : probe(data); }

/** GIFs on USB sticks: files in a custom_cluster folder first, else any GIF up to 3 levels deep. */
function scanUsb(roots) {
    const preferred = [], other = [], visited = {};
    function walk(cur, depth, inFolder) {
        if (preferred.length + other.length >= 100 || depth > 4) return;
        let st;
        try { st = fs.lstatSync(cur); } catch (_) { return; }
        if (st.isSymbolicLink()) return;
        if (st.isFile()) {
            if (isGif(cur) && st.size > 0 && st.size <= MAX_FILE_BYTES)
                (inFolder ? preferred : other).push({ path: cur, name: path.basename(cur), size: st.size, mtime: st.mtime.getTime() });
            return;
        }
        if (!st.isDirectory()) return;
        const key = st.dev + ':' + st.ino;
        if (visited[key]) return;
        visited[key] = true;
        let names;
        try { names = fs.readdirSync(cur); } catch (_) { return; }
        names.sort().forEach((name) => {
            if (name[0] === '.') return;
            walk(path.join(cur, name), depth + 1, inFolder || /^custom[_ -]?cluster$/i.test(name));
        });
    }
    (roots || USB_ROOTS).forEach((r) => walk(r, 0, false));
    return preferred.length ? preferred : other;
}

class CentreMedia {
    constructor(opts) {
        opts = opts || {};
        this.dataDir = opts.dataDir || '';
        this.dir = this.dataDir ? path.join(this.dataDir, 'centre') : '';
        this.resources = opts.resources || path.join(__dirname, 'resources');
        this.usbRoots = opts.usbRoots || USB_ROOTS;
        this.oapRoot = opts.oapRoot || (this.dataDir ? path.dirname(path.dirname(this.dataDir)) : '');
        this.log = opts.log || { info() {}, warn() {} };
        this.cache = null;           // { key, atlas, name, source }
        this.hq = null;              // full-resolution entry (0.10.0)
        this.job = 0;
        this.worker = null;
        this.noWorker = !!opts.noWorker;
        this.progress = 1;
        this.error = '';
        this.status = 'not loaded';
        this.lastImport = '';
        this.rotation = 0;
        this.displayW = opts.displayW || DISPLAY_MAX_W;
        this.displayH = opts.displayH || DISPLAY_MAX_H;
    }
    ensureDir() {
        if (!this.dir) return false;
        try { fs.mkdirSync(this.dir); } catch (e) { if (e.code !== 'EEXIST') { this.error = 'data folder: ' + (e.code || e.message); return false; } }
        return true;
    }
    /** Copies new GIFs from USB sticks into data/centre. Returns how many were copied. */
    importUsb() {
        const found = scanUsb(this.usbRoots);
        if (!found.length || !this.ensureDir()) return 0;
        let copied = 0;
        const have = this.ownFiles();
        found.forEach((f) => {
            if (have.length + copied >= MAX_IMPORTS) return;
            const target = path.join(this.dir, safeName(f.name));
            try {
                const st = fs.statSync(target);
                if (st.size === f.size) return;       // already imported
            } catch (_) { /* new file */ }
            try {
                const data = fs.readFileSync(f.path);
                check(data);                          // only valid files are kept
                fs.writeFileSync(target + '.tmp', data);
                fs.renameSync(target + '.tmp', target);
                copied++;
                this.lastImport = new Date().toISOString().slice(11, 19) + ' ' + f.name;
                this.log.info('centre animation imported from USB: ' + f.name + ' (' + f.size + ' bytes)');
            } catch (e) {
                try { fs.unlinkSync(target + '.tmp'); } catch (_) {}
                this.log.warn('centre animation not imported: ' + f.name + ': ' + (e && e.message || e));
            }
        });
        return copied;
    }
    ownFiles() {
        if (!this.dir) return [];
        let names = [];
        try { names = fs.readdirSync(this.dir); } catch (_) { return []; }
        return names.filter(isGif).map((name) => {
            const p = path.join(this.dir, name);
            try { const st = fs.statSync(p); return { path: p, name, size: st.size, mtime: st.mtime.getTime() }; }
            catch (_) { return null; }
        }).filter(Boolean).sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? -1 : 1));
    }
    /** GIF Home's current animation, if its data folder is readable from here (best effort). */
    gifHomeFile() {
        if (!this.oapRoot) return null;
        let apps = [];
        try { apps = fs.readdirSync(this.oapRoot); } catch (_) { return null; }
        for (const app of apps) {
            const data = path.join(this.oapRoot, app, 'data');
            if (this.dataDir && path.resolve(data) === path.resolve(this.dataDir)) continue;
            let lib;
            try {
                const file = path.join(data, 'library.json');
                if (fs.statSync(file).size > 256 * 1024) continue;
                lib = JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch (_) { continue; }
            if (!lib || lib.version !== 1 || !Array.isArray(lib.files) || !lib.playback) continue;
            const id = String(lib.playback.single || '');
            const entry = lib.files.find((f) => f && f.id === id) || null;
            if (entry && /^[a-f0-9]{32}$/.test(id)) return { path: path.join(data, 'gifs', id + '.gif'), name: entry.name || 'GIF Home' };
            // A built-in is playing there: use our copy of it.
            const builtin = BUILTINS.find((b) => b[0] === id);
            if (builtin) return { builtin: builtin[0], name: builtin[1] };
            return null;
        }
        return null;
    }
    builtinBuffer(id) {
        const b = BUILTINS.find((x) => x[0] === id) || BUILTINS[0];
        const json = readBuiltin(this.resources, b[2]);
        if (!json || !json.base64) throw new Error('built-in animation ' + b[0] + ' unavailable');
        return { buf: Buffer.from(json.base64, 'base64'), name: b[1], key: 'builtin:' + b[0] };
    }
    /** Which file the choice means right now: { path | buf, name, key, source }. */
    locate(choice, rotate) {
        if (choice === 'own') {
            const files = this.ownFiles();
            if (!files.length) throw new Error('no GIF imported yet (USB stick: folder custom_cluster)');
            const f = files[rotate ? this.rotation % files.length : 0];
            return { path: f.path, name: f.name, key: 'own:' + f.name + ':' + f.size + ':' + f.mtime, source: 'USB import' };
        }
        if (choice === 'gifhome') {
            const g = this.gifHomeFile();
            if (!g) throw new Error("GIF Home's data is not readable for this app");
            if (g.builtin) return Object.assign(this.builtinBuffer(g.builtin), { source: 'GIF Home (built-in)' });
            const st = fs.statSync(g.path);
            return { path: g.path, name: g.name, key: 'gifhome:' + g.path + ':' + st.size + ':' + st.mtime.getTime(), source: 'GIF Home' };
        }
        return Object.assign(this.builtinBuffer(choice), { source: 'built-in' });
    }
    resolve(choice, rotate) { const r = this.locate(choice, rotate); return r.buf ? r : Object.assign(r, { buf: fs.readFileSync(r.path) }); }
    /** Stops a preparation that is still running (another GIF was chosen, or the app ends). */
    cancel() {
        this.job++;
        const w = this.worker; this.worker = null;
        if (w) { try { w.kill('SIGKILL'); } catch (_) {} }
    }
    /**
     * The full-resolution animation for a choice (0.10.0), a promise of the entry
     * { key, hq, meta, buffers, atlas, name, source }, or of null when another
     * call replaced it. Prepared once in a child process and kept in
     * data/centre-cache; a broken or missing file gives the first built-in.
     */
    prepare(choice, rotate, profile) {
        this.cancel();
        const job = this.job, p = PROFILES[profile] || PROFILES.high, t0 = Date.now();
        const opts = { budget: p.budget, soft: p.soft || p.budget, exactShare: p.share, maxFrames: p.maxFrames, boxW: this.displayW, boxH: this.displayH };
        const run = (picked) => {
            const key = picked.key + '|' + profile;
            if (this.hq && this.hq.key === key) return Promise.resolve(this.hq);
            const file = this.cacheFile(picked.key + '|' + JSON.stringify(opts));
            this.progress = 0;
            return this.fromCache(file).then((r) => r || this.produce(picked, opts, file, job)).then((r) => {
                if (job !== this.job || !r) return null;
                const m = r.meta;
                this.hq = { key, hq: true, profile, meta: m, buffers: r.buffers, atlas: { frames: m.frames, width: m.width, height: m.height }, name: picked.name, source: picked.source, ms: Date.now() - t0 };
                return this.hq;
            });
        };
        const builtin = (e) => {
            if (job !== this.job) return null;
            this.error = String(e && e.message || e);
            return run(Object.assign(this.builtinBuffer(BUILTINS[0][0]), { source: 'built-in (fallback)' }));
        };
        let picked;
        this.error = '';
        try { picked = this.locate(choice, rotate); } catch (e) { return Promise.resolve().then(() => builtin(e)).then((r) => this.ready(r)); }
        return run(picked).catch((e) => builtin(new Error(picked.name + ': ' + (e && e.message || e)))).then((r) => this.ready(r));
    }
    ready(entry) {
        if (!entry) return null;
        const m = entry.meta;
        this.progress = 1;
        this.status = entry.name + ' \u00b7 ' + m.frames + ' frames' + (m.frames < m.sourceFrames ? ' of ' + m.sourceFrames : '') + ' \u00b7 ' + m.width + 'x' + m.height + ' \u00b7 ' + entry.source;
        this.log.info('centre animation ready: ' + this.status + ', ' + (m.memory / 1e6).toFixed(1) + ' MB, ' + m.pages.length + ' atlases, ' + entry.ms + ' ms' +
            (m.notes.length ? ' [' + m.notes.join('; ') + ']' : '') + (this.error ? ' (' + this.error + ')' : ''));
        return entry;
    }
    cacheFile(id) {
        if (!this.dataDir) return '';
        const dir = path.join(this.dataDir, 'centre-cache');
        try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') return ''; }
        return path.join(dir, require('crypto').createHash('sha1').update(Build.FORMAT + '|' + id).digest('hex') + '.cca');
    }
    fromCache(file) {
        return new Promise((resolve) => {
            if (!file) return resolve(null);
            fs.readFile(file, (e, buf) => {
                if (e) return resolve(null);
                try { const r = Build.parse(buf); const now = new Date(); fs.utimes(file, now, now, () => {}); resolve(r); }
                catch (_) { fs.unlink(file, () => {}); resolve(null); }
            });
        });
    }
    /** Child process first; without one (or without a data folder) here in small slices. */
    produce(picked, opts, file, job) {
        const here = () => this.slices(picked, opts, job).then((r) => {
            if (r && file) { const tmp = file + '.tmp'; fs.writeFile(tmp, Build.serialize(r), (e) => { if (!e) fs.rename(tmp, file, () => this.prune(file)); }); }
            return r;
        });
        if (!file || this.noWorker) return here();
        return new Promise((resolve, reject) => {
            let w, timer = null, over = false;
            const end = (fn) => { if (over) return; over = true; clearTimeout(timer); if (this.worker === w) this.worker = null; fn(); };
            const instead = (why) => end(() => {
                try { w && w.kill('SIGKILL'); } catch (_) {}
                if (job !== this.job) return resolve(null);
                this.noWorker = true; this.log.warn('centre animation: child process not usable (' + why + '), preparing in the app');
                here().then(resolve, reject);
            });
            const alive = () => { clearTimeout(timer); timer = setTimeout(() => instead('no answer'), WORKER_SILENT_MS); if (timer.unref) timer.unref(); };
            try {
                w = require('child_process').fork(path.join(__dirname, 'centre_worker.js'), [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
            } catch (e) { return instead(e.message); }
            this.worker = w; alive();
            w.on('error', (e) => instead(e.message));
            w.on('exit', (code) => instead('ended with ' + code));
            w.on('message', (m) => {
                alive();
                if (m.progress !== undefined) { if (job === this.job) this.progress = m.progress; return; }
                if (m.error) return end(() => reject(new Error(m.error)));
                end(() => this.fromCache(file).then((r) => { this.prune(file); if (r) resolve(r); else here().then(resolve, reject); }));
            });
            w.send(picked.path ? { path: picked.path, out: file, opts } : { data: picked.buf.toString('base64'), out: file, opts });
        });
    }
    slices(picked, opts, job) {
        return new Promise((resolve, reject) => {
            let g;
            const go = () => {
                if (job !== this.job) return resolve(null);
                const t = Date.now();
                try {
                    if (!g) g = Build.build(picked.buf || fs.readFileSync(picked.path), opts);
                    for (;;) {
                        const r = g.next();
                        if (r.done) return resolve(r.value);
                        this.progress = r.value;
                        if (Date.now() - t >= 6) break;
                    }
                } catch (e) { return reject(e); }
                setTimeout(go, Math.min(40, Math.max(6, Date.now() - t)));      // at most half of the time
            };
            go();
        });
    }
    /** Keeps the newest prepared files only. */
    prune(keep) {
        const dir = path.dirname(keep);
        fs.readdir(dir, (e, names) => {
            if (e) return;
            const l = [];
            names.forEach((n) => { const f = path.join(dir, n); try { l.push({ f, t: fs.statSync(f).mtime.getTime() }); } catch (_) {} });
            l.sort((a, b) => b.t - a.t).filter((x) => x.f !== keep).slice(CACHE_FILES - 1).forEach((x) => fs.unlink(x.f, () => {}));
        });
    }
    /**
     * The atlas for a choice; decoded once and cached. On any error the first
     * built-in is used and the reason kept in this.error.
     */
    load(choice, rotate) {
        let picked;
        try {
            picked = this.resolve(choice, rotate);
            this.error = '';
        } catch (e) {
            this.error = String(e && e.message || e);
            picked = Object.assign(this.builtinBuffer(BUILTINS[0][0]), { source: 'built-in (fallback)' });
        }
        if (this.cache && this.cache.key === picked.key) return this.cache;
        const t0 = Date.now();
        try {
            const atlas = prepareGif(picked.buf, { displayW: this.displayW, displayH: this.displayH });
            this.cache = { key: picked.key, atlas, name: picked.name, source: picked.source, ms: Date.now() - t0 };
        } catch (e) {
            this.error = picked.name + ': ' + String(e && e.message || e);
            const fb = Object.assign(this.builtinBuffer(BUILTINS[0][0]), { source: 'built-in (fallback)' });
            if (this.cache && this.cache.key === fb.key) return this.cache;
            this.cache = { key: fb.key, atlas: prepareGif(fb.buf, { displayW: this.displayW, displayH: this.displayH }),
                name: fb.name, source: fb.source, ms: Date.now() - t0 };
        }
        const a = this.cache.atlas;
        this.status = this.cache.name + ' · ' + a.frames + ' frames' + (a.step > 1 ? ' (every ' + a.step + '.)' : '') +
            ' · ' + a.width + 'x' + a.height + ' · ' + this.cache.source;
        this.log.info('centre animation ready: ' + this.status + ' in ' + this.cache.ms + ' ms' + (this.error ? ' (' + this.error + ')' : ''));
        return this.cache;
    }
    /** Next file for "a different GIF at every show". */
    next() { this.rotation++; }
}

module.exports = { PROFILES, LADDER, profileFor, prepareGif, frameAt, scanUsb, CentreMedia, BUILTINS, USB_ROOTS, ATLAS_MAX_W, ATLAS_MAX_H, DISPLAY_MAX_W, DISPLAY_MAX_H };
