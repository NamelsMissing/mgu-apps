'use strict';
/**
 * ETC2 RGBA8 (EAC alpha) block encoder and decoder, plain Node 8 (0.10.0).
 * Written from the OpenGL ES 3.0 specification, appendix C.
 *
 * 16 bytes per 4x4 block = 1 byte a pixel with a full 8 bit alpha channel; the
 * KOMBI's GPU decodes and filters it itself. All five colour modes are used:
 * individual, differential, T, H (two-colour blocks: contours) and planar
 * (gradients). Pixels with alpha 0 do not count (their colour is never seen),
 * so contours keep their exact colour. The decoder is for tests and statistics.
 */
const MOD = [[2, 8], [5, 17], [9, 29], [13, 42], [18, 60], [24, 80], [33, 106], [47, 183]];
const DIST = [3, 6, 11, 16, 23, 32, 41, 64];
const EAC = [[-3, -6, -9, -15, 2, 5, 8, 14], [-3, -7, -10, -13, 2, 6, 9, 12], [-2, -5, -8, -13, 1, 4, 7, 12], [-2, -4, -6, -13, 1, 3, 5, 12],
    [-3, -6, -8, -12, 2, 5, 7, 11], [-3, -7, -9, -11, 2, 6, 8, 10], [-4, -7, -8, -11, 3, 6, 7, 10], [-3, -5, -8, -11, 2, 4, 7, 10],
    [-2, -6, -8, -10, 1, 5, 7, 9], [-2, -5, -8, -10, 1, 4, 7, 9], [-2, -4, -8, -10, 1, 3, 7, 9], [-2, -5, -7, -10, 1, 4, 6, 9],
    [-3, -4, -7, -10, 2, 3, 6, 9], [-1, -2, -3, -10, 0, 1, 2, 9], [-4, -6, -8, -9, 3, 5, 7, 8], [-3, -5, -7, -9, 2, 4, 6, 8]];
const WR = 3, WG = 5, WB = 2;                 // error weights (sum 10)
const c8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
const x4 = (v) => v * 17, x5 = (v) => (v << 3) | (v >> 2), x6 = (v) => (v << 2) | (v >> 4), x7 = (v) => (v << 1) | (v >> 6);
const q = (v, m) => { const r = Math.round(v * m / 255); return r < 0 ? 0 : r > m ? m : r; };

// Work buffers: one block, pixels in ETC order (column by column).
const R = new Float64Array(16), G = new Float64Array(16), B = new Float64Array(16), A = new Int32Array(16), W = new Float64Array(16);
const HALF = [[], []];                         // pixels of the two sub-blocks for flip 0 and 1
for (let f = 0; f < 2; f++) for (let s = 0; s < 2; s++) {
    const l = [];
    for (let i = 0; i < 16; i++) { const x = i >> 2, y = i & 3; if ((f ? y >> 1 : x >> 1) === s) l.push(i); }
    HALF[f].push(l);
}
const best = { err: 0, hi: 0, lo: 0 };
const tmpIdx = [new Uint8Array(16), new Uint8Array(16)];
const sub = { err: 0, table: 0 };

/** Best table and selectors of one sub-block for a base colour; stops above limit. */
function fitSub(list, r, g, b, out, limit) {
    sub.err = Infinity;
    for (let t = 0; t < 8; t++) {
        const m0 = MOD[t][0], m1 = MOD[t][1];
        let e = 0;
        for (let k = 0; k < list.length && e < sub.err && e < limit; k++) {
            const i = list[k], w = W[i];
            if (!w) continue;
            // Along the grey axis the best modifier is the one nearest the weighted mean difference.
            const d = (WR * (R[i] - r) + WG * (G[i] - g) + WB * (B[i] - b)) / 10, s = d < 0 ? -1 : 1, a = d * s;
            let v = (a > (m0 + m1) / 2 ? m1 : m0) * s;
            const dr = R[i] - c8(r + v), dg = G[i] - c8(g + v), db = B[i] - c8(b + v);
            e += w * (WR * dr * dr + WG * dg * dg + WB * db * db);
        }
        if (e < sub.err) { sub.err = e; sub.table = t; }
    }
    if (sub.err === Infinity || sub.err >= limit) return;
    const m0 = MOD[sub.table][0], m1 = MOD[sub.table][1];
    for (let k = 0; k < list.length; k++) {
        const i = list[k], d = (WR * (R[i] - r) + WG * (G[i] - g) + WB * (B[i] - b)) / 10;
        out[i] = (d < 0 ? 2 : 0) | (Math.abs(d) > (m0 + m1) / 2 ? 1 : 0);
    }
}
const sel = new Uint8Array(16);
function pack(hi, idx) {
    let ms = 0, ls = 0;
    for (let i = 0; i < 16; i++) { ms |= (idx[i] >> 1) << i; ls |= (idx[i] & 1) << i; }
    best.hi = hi >>> 0; best.lo = ((ms << 16) | ls) >>> 0;
}
const avg = new Float64Array(12);
function mean(list, o) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let k = 0; k < list.length; k++) { const i = list[k], w = W[i]; r += R[i] * w; g += G[i] * w; b += B[i] * w; n += w; }
    if (n) { avg[o] = r / n; avg[o + 1] = g / n; avg[o + 2] = b / n; }
    return n > 0;
}
/** Moves the base of one sub-block to the mean of (pixel - modifier chosen for it). */
function rebase(list, o, m, table) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let k = 0; k < list.length; k++) {
        const i = list[k], w = W[i]; if (!w) continue;
        const v = MOD[table][sel[i] & 1] * (sel[i] & 2 ? -1 : 1);
        r += w * (R[i] - v); g += w * (G[i] - v); b += w * (B[i] - v); n += w;
    }
    if (n) { avg[o] = c8(r / n); avg[o + 1] = c8(g / n); avg[o + 2] = c8(b / n); }
}
const tabs = [0, 0];
function tryEtc1(flip) {
    const L0 = HALF[flip][0], L1 = HALF[flip][1];
    const h0 = mean(L0, 0), h1 = mean(L1, 3);
    for (let pass = 0; pass < 3; pass++) {
        const before = best.err;
        etc1Pass(flip, L0, L1, h0, h1, pass);
        if (best.err < 100 || (pass && best.err >= before)) return;
        rebase(L0, 0, 0, tabs[0]); rebase(L1, 3, 0, tabs[1]);
    }
}
function etc1Pass(flip, L0, L1, h0, h1, pass) {
    if (!h0) { avg[0] = avg[3]; avg[1] = avg[4]; avg[2] = avg[5]; }
    if (!h1) { avg[3] = avg[0]; avg[4] = avg[1]; avg[5] = avg[2]; }
    // differential: 5 bit base, second base within -4..3 steps
    const a = [q(avg[0], 31), q(avg[1], 31), q(avg[2], 31)], b = [q(avg[3], 31), q(avg[4], 31), q(avg[5], 31)];
    let ok = true;
    for (let k = 0; k < 3; k++) { const d = b[k] - a[k]; if (d < -4 || d > 3) ok = false; }
    if (ok) {
        fitSub(L0, x5(a[0]), x5(a[1]), x5(a[2]), sel, pass ? best.err : Infinity);
        const e0 = sub.err, t0 = sub.table; tabs[0] = t0;
        if (e0 < best.err || !pass) {
            fitSub(L1, x5(b[0]), x5(b[1]), x5(b[2]), sel, pass ? best.err - e0 : Infinity); tabs[1] = sub.table;
            if (e0 + sub.err < best.err) {
                best.err = e0 + sub.err;
                pack((a[0] << 27) | (((b[0] - a[0]) & 7) << 24) | (a[1] << 19) | (((b[1] - a[1]) & 7) << 16) | (a[2] << 11) | (((b[2] - a[2]) & 7) << 8) |
                    (t0 << 5) | (sub.table << 2) | 2 | flip, sel);
            }
        }
    } else {
        const c = [q(avg[0], 15), q(avg[1], 15), q(avg[2], 15)], d = [q(avg[3], 15), q(avg[4], 15), q(avg[5], 15)];
        fitSub(L0, x4(c[0]), x4(c[1]), x4(c[2]), sel, pass ? best.err : Infinity);
        const e0 = sub.err, t0 = sub.table; tabs[0] = t0;
        if (e0 < best.err || !pass) {
            fitSub(L1, x4(d[0]), x4(d[1]), x4(d[2]), sel, pass ? best.err - e0 : Infinity); tabs[1] = sub.table;
            if (e0 + sub.err < best.err) {
                best.err = e0 + sub.err;
                pack((c[0] << 28) | (d[0] << 24) | (c[1] << 20) | (d[1] << 16) | (c[2] << 12) | (d[2] << 8) | (t0 << 5) | (sub.table << 2) | flip, sel);
            }
        }
    }
}
/** Colour error of one pixel against a paint colour. */
const pe = (i, r, g, b) => { const dr = R[i] - c8(r), dg = G[i] - c8(g), db = B[i] - c8(b); return WR * dr * dr + WG * dg * dg + WB * db * db; };
const lab = new Uint8Array(16), cl = new Float64Array(6);
/** Two colour clusters (2-means along the longest axis). */
function clusters() {
    let lo = Infinity, hi = -Infinity, il = 0, ih = 0;
    for (let i = 0; i < 16; i++) if (W[i]) { const y = 3 * R[i] + 5 * G[i] + 2 * B[i]; if (y < lo) { lo = y; il = i; } if (y > hi) { hi = y; ih = i; } }
    cl[0] = R[il]; cl[1] = G[il]; cl[2] = B[il]; cl[3] = R[ih]; cl[4] = G[ih]; cl[5] = B[ih];
    for (let it = 0; it < 3; it++) {
        let r0 = 0, g0 = 0, b0 = 0, n0 = 0, r1 = 0, g1 = 0, b1 = 0, n1 = 0;
        for (let i = 0; i < 16; i++) {
            const w = W[i]; if (!w) continue;
            if (pe(i, cl[0], cl[1], cl[2]) <= pe(i, cl[3], cl[4], cl[5])) { lab[i] = 0; r0 += w * R[i]; g0 += w * G[i]; b0 += w * B[i]; n0 += w; }
            else { lab[i] = 1; r1 += w * R[i]; g1 += w * G[i]; b1 += w * B[i]; n1 += w; }
        }
        if (n0) { cl[0] = r0 / n0; cl[1] = g0 / n0; cl[2] = b0 / n0; }
        if (n1) { cl[3] = r1 / n1; cl[4] = g1 / n1; cl[5] = b1 / n1; }
        if (!n0 || !n1) return false;
    }
    return true;
}
const th = { e: 0, d: 0 };
const thSel = new Uint8Array(16), sN = new Float64Array(8);
/** Offsets of the four paint colours: [cluster, sign]. */
const PT = [[0, 0], [1, 1], [1, 0], [1, -1]], PH = [[0, 1], [0, -1], [1, 1], [1, -1]];
/** Best distance for two quantised colours (4 bit); selectors in thSel. */
function fitTH(P, a, b, d0, d1) {
    const ar = x4(a[0]), ag = x4(a[1]), ab = x4(a[2]), br = x4(b[0]), bg = x4(b[1]), bb = x4(b[2]);
    th.e = Infinity;
    for (let d = d0; d <= d1; d++) {
        const s = DIST[d]; let e = 0;
        for (let i = 0; i < 16 && e < th.e; i++) {
            const w = W[i]; if (!w) { sel[i] = P === PT ? 2 : 0; continue; }
            let m = Infinity, k = 0;
            for (let j = 0; j < 4; j++) {
                const o = P[j][1] * s, v = P[j][0] ? pe(i, br + o, bg + o, bb + o) : pe(i, ar + o, ag + o, ab + o);
                if (v < m) { m = v; k = j; }
            }
            sel[i] = k; e += w * m;
        }
        if (e < th.e) { th.e = e; th.d = d; thSel.set(sel); }
    }
}
/** Both colours moved to the mean of (pixel - offset); null when unchanged. */
function moved(P, a, b, d) {
    sN.fill(0);
    for (let i = 0; i < 16; i++) { const w = W[i]; if (!w) continue; const p = P[thSel[i]], o = p[1] * DIST[d], k = p[0] * 4; sN[k] += w * (R[i] - o); sN[k + 1] += w * (G[i] - o); sN[k + 2] += w * (B[i] - o); sN[k + 3] += w; }
    const f = (k, old) => (sN[k + 3] ? [q(c8(sN[k] / sN[k + 3]), 15), q(c8(sN[k + 1] / sN[k + 3]), 15), q(c8(sN[k + 2] / sN[k + 3]), 15)] : old);
    const n = [f(0, a), f(4, b)];
    return n[0].join() === a.join() && n[1].join() === b.join() ? null : n;
}
function packT(a, b, d) {
    const ra = a[0] >> 2, rb = a[0] & 3, over = ra + rb >= 4;
    pack(((over ? 7 : 0) << 29) | (ra << 27) | ((over ? 0 : 1) << 26) | (rb << 24) | (a[1] << 20) | (a[2] << 16) | (b[0] << 12) | (b[1] << 8) | (b[2] << 4) |
        ((d >> 1) << 2) | 2 | (d & 1), thSel);
}
function packH(a, b, d) {
    // The lowest distance bit is the order of the two colours: swap them (and the selectors) when it does not fit.
    const v = (c) => (c[0] << 8) | (c[1] << 4) | c[2];
    if ((v(a) >= v(b) ? 1 : 0) !== (d & 1)) { const t = a; a = b; b = t; for (let i = 0; i < 16; i++) thSel[i] ^= 2; }
    if ((v(a) >= v(b) ? 1 : 0) !== (d & 1)) return false;       // equal colours
    const ga = a[1] >> 1, lo2 = ((a[1] & 1) << 1) | (a[2] >> 3), b3 = a[2] & 7, over = lo2 + (b3 >> 1) >= 4;
    pack(((ga >= 4 ? 1 : 0) << 31) | (a[0] << 27) | (ga << 24) | ((over ? 7 : 0) << 21) | (lo2 << 19) | ((over ? 0 : 1) << 18) | (b3 << 15) |
        (b[0] << 11) | (b[1] << 7) | (b[2] << 3) | ((d >> 2) << 2) | 2 | ((d >> 1) & 1), thSel);
    return true;
}
function tryTH() {
    if (!clusters()) return;
    const c0 = [q(cl[0], 15), q(cl[1], 15), q(cl[2], 15)], c1 = [q(cl[3], 15), q(cl[4], 15), q(cl[5], 15)];
    for (let mode = 0; mode < 3; mode++) {
        const P = mode < 2 ? PT : PH;
        let a = mode === 1 ? c1 : c0, b = mode === 1 ? c0 : c1, d0 = 0, d1 = 7;
        for (let it = 0; it < 4; it++) {
            fitTH(P, a, b, d0, d1);
            const d = th.d;
            const n = moved(P, a, b, d);
            if (th.e < best.err) { const e = th.e; if (mode < 2) { packT(a, b, d); best.err = e; } else if (packH(a, b, d)) best.err = e; }
            if (!n) break;
            a = n[0]; b = n[1]; d0 = Math.max(0, d - 1); d1 = Math.min(7, d + 1);
        }
    }
}
// Planar least squares over the counted pixels: colour = O + x/4 (H-O) + y/4 (V-O).
function tryPlanar() {
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    const t = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], C = [R, G, B];
    for (let i = 0; i < 16; i++) {
        const w = W[i]; if (!w) continue;
        const x = i >> 2, y = i & 3; n += w; sx += w * x; sy += w * y; sxx += w * x * x; syy += w * y * y; sxy += w * x * y;
        for (let c = 0; c < 3; c++) { const v = w * C[c][i]; t[c][0] += v; t[c][1] += v * x; t[c][2] += v * y; }
    }
    const det = n * (sxx * syy - sxy * sxy) - sx * (sx * syy - sxy * sy) + sy * (sx * sxy - sxx * sy);
    if (n < 6 || Math.abs(det) < 1e-6) return;
    const o = [], h = [], v = [], M = [63, 127, 63];
    for (let c = 0; c < 3; c++) {
        const p = t[c][0], qx = t[c][1], qy = t[c][2];
        const a = (p * (sxx * syy - sxy * sxy) - sx * (qx * syy - sxy * qy) + sy * (qx * sxy - sxx * qy)) / det;
        const gx = (n * (qx * syy - sxy * qy) - p * (sx * syy - sxy * sy) + sy * (sx * qy - qx * sy)) / det;
        const gy = (n * (sxx * qy - qx * sxy) - sx * (sx * qy - qx * sy) + p * (sx * sxy - sxx * sy)) / det;
        o.push(q(a, M[c])); h.push(q(a + 4 * gx, M[c])); v.push(q(a + 4 * gy, M[c]));
    }
    const E = [x6, x7, x6], O = o.map((k, c) => E[c](k)), HH = h.map((k, c) => E[c](k)), V = v.map((k, c) => E[c](k));
    let e = 0;
    for (let i = 0; i < 16 && e < best.err; i++) {
        const w = W[i]; if (!w) continue; const x = i >> 2, y = i & 3;
        e += w * pe(i, (x * (HH[0] - O[0]) + y * (V[0] - O[0]) + 4 * O[0] + 2) >> 2, (x * (HH[1] - O[1]) + y * (V[1] - O[1]) + 4 * O[1] + 2) >> 2, (x * (HH[2] - O[2]) + y * (V[2] - O[2]) + 4 * O[2] + 2) >> 2);
    }
    if (e >= best.err) return;
    best.err = e;
    const dr = ((o[0] & 3) << 1) | (o[1] >> 6), g6 = o[1] & 63, dg = ((g6 & 3) << 1) | (o[2] >> 5), b43 = (o[2] >> 3) & 3, b210 = o[2] & 7, over = b43 + (b210 >> 1) >= 4;
    best.hi = (((dr >= 4 ? 1 : 0) << 31) | (o[0] << 25) | ((o[1] >> 6) << 24) | ((dg >= 4 ? 1 : 0) << 23) | (g6 << 17) | ((o[2] >> 5) << 16) | ((over ? 7 : 0) << 13) | (b43 << 11) |
        ((over ? 0 : 1) << 10) | (b210 << 7) | ((h[0] >> 1) << 2) | 2 | (h[0] & 1)) >>> 0;
    best.lo = ((h[1] << 25) | (h[2] << 19) | (v[0] << 13) | (v[1] << 6) | v[2]) >>> 0;
}
const aSel = new Uint8Array(16), aBest = new Uint8Array(16);
function alphaBlock(out, p, lo, hi) {
    let base = lo, mul = 1, tab = 13;
    if (lo === hi) aBest.fill(4);
    else {
        let be = Infinity;
        for (let t = 0; t < 16 && be > 0; t++) {
            const T = EAC[t], span = T[7] - T[3], m0 = Math.max(1, Math.min(15, Math.round((hi - lo) / span)));
            for (let m = Math.max(1, m0 - 1); m <= Math.min(15, m0 + 1); m++) {
                const mid = Math.round((lo + hi) / 2 - (T[7] + T[3]) / 2 * m);
                for (let b = mid - 2; b <= mid + 2; b += 2) {
                    const bb = c8(b); let e = 0;
                    for (let i = 0; i < 16 && e < be; i++) {
                        let me = Infinity, k = 0;
                        for (let j = 0; j < 8; j++) { const d = A[i] - c8(bb + T[j] * m), v = d * d; if (v < me) { me = v; k = j; } }
                        aSel[i] = k;
                        e += (A[i] === 0 || A[i] === 255) ? me * 3 : me;     // clear stays clear, solid stays solid
                    }
                    if (e < be) { be = e; base = bb; mul = m; tab = t; aBest.set(aSel); }
                }
            }
        }
    }
    out[p] = base; out[p + 1] = (mul << 4) | tab;
    let acc = 0, bits = 0, o = p + 2;
    for (let i = 0; i < 16; i++) { acc = (acc << 3) | aBest[i]; bits += 3; while (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255; acc &= (1 << bits) - 1; } }
}
/**
 * One 4x4 block from an RGBA image (stride in pixels) at x, y into out at p.
 * clearWeight: how much the colour of alpha-0 pixels counts (0; about 0.2 when
 * the picture is filtered). Returns the weighted squared colour error.
 */
function encodeBlock(px, stride, x, y, out, p, clearWeight) {
    let lo = 255, hi = 0, same = true, any = false, f = -1;
    for (let cx = 0, i = 0; cx < 4; cx++) for (let cy = 0; cy < 4; cy++, i++) {
        const s = ((y + cy) * stride + x + cx) * 4, a = px[s + 3];
        R[i] = px[s]; G[i] = px[s + 1]; B[i] = px[s + 2]; A[i] = a; W[i] = a ? 0.35 + 0.65 * a / 255 : clearWeight || 0;
        if (a < lo) lo = a; if (a > hi) hi = a;
        if (W[i]) { any = true; if (f < 0) f = i; else if (R[i] !== R[f] || G[i] !== G[f] || B[i] !== B[f]) same = false; }
    }
    alphaBlock(out, p, lo, hi);
    best.err = Infinity; best.hi = 2; best.lo = 0;
    if (any) {
        tryEtc1(0);
        if (best.err > 60) tryEtc1(1);
        if (best.err > 160 && !same) { tryPlanar(); if (best.err > 160) tryTH(); }
        else if (same && best.err > 0) tryPlanar();     // a flat colour: 6/7/6 bit planar is nearer than 5 bit
    } else best.err = 0;
    out[p + 8] = best.hi >>> 24; out[p + 9] = (best.hi >>> 16) & 255; out[p + 10] = (best.hi >>> 8) & 255; out[p + 11] = best.hi & 255;
    out[p + 12] = best.lo >>> 24; out[p + 13] = (best.lo >>> 16) & 255; out[p + 14] = (best.lo >>> 8) & 255; out[p + 15] = best.lo & 255;
    return best.err;
}

/** Decodes one block into an RGBA image (tests, statistics). */
function decodeBlock(src, p, px, stride, x, y) {
    const hi = src.readUInt32BE(p + 8), lo = src.readUInt32BE(p + 12), T = EAC[src[p + 1] & 15], mul = src[p + 1] >> 4;
    const bit = (n, w) => (n >= 32 ? (hi >>> (n - 32)) : (lo >>> n)) & ((1 << w) - 1), sg = (v) => (v > 3 ? v - 8 : v);
    let acc = 0, bits = 0, o = p + 2;
    const col = [];
    const idx = (i) => (((lo >>> (16 + i)) & 1) << 1) | ((lo >>> i) & 1);
    const put = (i, r, g, b) => { col[i] = [c8(r), c8(g), c8(b)]; };
    const diff = bit(33, 1), r = bit(59, 5), dr = sg(bit(56, 3)), g = bit(51, 5), dg = sg(bit(48, 3)), b = bit(43, 5), db = sg(bit(40, 3));
    const bad = (v) => v < 0 || v > 31;
    if (diff && bad(r + dr)) {
        const c1 = [x4((bit(59, 2) << 2) | bit(56, 2)), x4(bit(52, 4)), x4(bit(48, 4))], c2 = [x4(bit(44, 4)), x4(bit(40, 4)), x4(bit(36, 4))], d = DIST[(bit(34, 2) << 1) | bit(32, 1)];
        for (let i = 0; i < 16; i++) { const k = idx(i); if (!k) put(i, c1[0], c1[1], c1[2]); else { const s = k === 1 ? d : k === 2 ? 0 : -d; put(i, c2[0] + s, c2[1] + s, c2[2] + s); } }
    } else if (diff && bad(g + dg)) {
        const a1 = [bit(59, 4), (bit(56, 3) << 1) | bit(52, 1), (bit(51, 1) << 3) | bit(47, 3)], a2 = [bit(43, 4), bit(39, 4), bit(35, 4)];
        const v = (q3) => (q3[0] << 8) | (q3[1] << 4) | q3[2], d = DIST[(bit(34, 1) << 2) | (bit(32, 1) << 1) | (v(a1) >= v(a2) ? 1 : 0)];
        for (let i = 0; i < 16; i++) { const k = idx(i), c = k < 2 ? a1 : a2, s = k & 1 ? -d : d; put(i, x4(c[0]) + s, x4(c[1]) + s, x4(c[2]) + s); }
    } else if (diff && bad(b + db)) {
        const O = [x6(bit(57, 6)), x7((bit(56, 1) << 6) | bit(49, 6)), x6((bit(48, 1) << 5) | (bit(43, 2) << 3) | bit(39, 3))];
        const Hh = [x6((bit(34, 5) << 1) | bit(32, 1)), x7(bit(25, 7)), x6(bit(19, 6))], V = [x6(bit(13, 6)), x7(bit(6, 7)), x6(bit(0, 6))];
        for (let i = 0; i < 16; i++) { const X = i >> 2, Y = i & 3, f = (c) => (X * (Hh[c] - O[c]) + Y * (V[c] - O[c]) + 4 * O[c] + 2) >> 2; put(i, f(0), f(1), f(2)); }
    } else {
        const c1 = diff ? [x5(r), x5(g), x5(b)] : [x4(bit(60, 4)), x4(bit(52, 4)), x4(bit(44, 4))];
        const c2 = diff ? [x5(r + dr), x5(g + dg), x5(b + db)] : [x4(bit(56, 4)), x4(bit(48, 4)), x4(bit(40, 4))], flip = bit(32, 1);
        for (let i = 0; i < 16; i++) {
            const s = (flip ? (i & 3) >> 1 : i >> 3), c = s ? c2 : c1, m = MOD[s ? bit(34, 3) : bit(37, 3)], k = idx(i), v = m[k & 1] * (k & 2 ? -1 : 1);
            put(i, c[0] + v, c[1] + v, c[2] + v);
        }
    }
    for (let i = 0; i < 16; i++) {
        while (bits < 3) { acc = ((acc << 8) | src[o++]) & 0xffff; bits += 8; }
        bits -= 3; const k = (acc >> bits) & 7, d = ((y + (i & 3)) * stride + x + (i >> 2)) * 4;
        px[d] = col[i][0]; px[d + 1] = col[i][1]; px[d + 2] = col[i][2]; px[d + 3] = c8(src[p] + T[k] * mul);
    }
}
module.exports = { encodeBlock, decodeBlock };
