'use strict';
// Service history of the head unit for MotorScope (GPL-3.0-or-later, decoding
// taken over from the Vehicle Data app). It is read through BMW's own
// ServiceHistory interface and never written. Vehicle Data may read it at the
// same time: each app has its own proxy. Node 8 compatible.
const IFACE = 'com.harman.infotainment.systemfunctions.servicehistory.ServiceHistory';
const INSTANCE = 'SystemFunctionsServiceHistoryInst1';
const MAX_SETS = 60, MAX_ENTRIES = 30;
const CBS_SCOPES = {
    0: 'RESERVIERT', 1: 'OELSERVICE', 2: 'BREMSBELAEGE_V', 3: 'BREMSFLUESSIGKEIT', 4: 'MIKROFILTER',
    5: 'RESERVE', 6: 'BREMSBELAEGE_H', 7: 'DIESELPARTIKELFILTER', 9: 'GETRIEBEOEL', 10: 'ZUENDKERZEN_ADAPTIV',
    13: 'NOX_ADDITIV', 16: 'ZUENDKERZEN', 17: 'SICHTPRUEFUNGEN', 18: 'KUEHLFLUESSIGKEIT', 19: 'H2_CHECK',
    20: 'UEBERGABEDURCHSICHT', 21: 'EINFAHRKONTROLLE', 22: 'ADDITIV_FUER_DIESELPARTIKELFILTER', 23: 'WASSERFILTER',
    32: 'HU_HAUPTUNTERSUCHUNG', 33: 'AU_ABGASUNTERSUCHUNG', 35: 'GETRIEBEOEL_HAUPTGETRIEBE', 100: 'SICHTPRUEFUNG_ADAPTIV',
};
const HISTORY_STATUS = { SERVICE_PERFORMED: 1, SERVICE_CARRIED_OUT_LATE: 2, SERVICE_INCOMPLETE: 3 };
const READ_STATUS = { 0: 'E_OK', 1: 'E_FILE_DOES_NOT_EXIST', 2: 'E_FILE_IS_EMPTY', 3: 'E_NO_READ_PERMISSION' };

const uint = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : null);

/** CBS item -> { code, name }: the interface reports numbers or enum names. */
function item(v) {
    const n = typeof v === 'string' && /^\d{1,5}$/.test(v) ? Number(v) : v;
    if (Number.isInteger(n)) return { code: n, name: CBS_SCOPES[n] || null };
    if (typeof v !== 'string') return { code: null, name: null };
    const code = Object.keys(CBS_SCOPES).find((k) => CBS_SCOPES[k] === v);
    return { code: code === undefined ? null : Number(code), name: v.slice(0, 60) };
}
const visitStatus = (v) => (typeof v === 'string' ? HISTORY_STATUS[v] || null : uint(v, 255));

function isoDate(y, m, d) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCMonth() === m - 1 ? t.toISOString().slice(0, 10) : null;
}

/** readServiceHistory result -> { status, sets } in the Diag Link v1 format, newest first. Throws when it is not one. */
function decode(r) {
    const status = r && (typeof r.statusOperation === 'string' ? r.statusOperation : READ_STATUS[r.statusOperation]);
    if (!status || (status === 'E_OK' && !Array.isArray(r.dataSets))) throw new Error('unknown answer format');
    const sets = (Array.isArray(r.dataSets) ? r.dataSets : []).slice(0, MAX_SETS).map((s) => {
        const d = s && s.dateOfService || {}, dealer = s && s.dealerInfo || {};
        const entries = Array.isArray(s && s.serviceEntries) ? s.serviceEntries : Array.isArray(s && s.entries) ? s.entries : [];
        return {
            date: isoDate(d.yearOfService, d.monthOfService, d.dayOfService),
            km: uint(s && s.mileage, 0xFFFFFFF0),
            dealer: typeof dealer.dealerNumber === 'string' ? dealer.dealerNumber.trim().slice(0, 40) : '',
            dealerType: typeof dealer.whichDealer === 'number' || typeof dealer.whichDealer === 'string' ? dealer.whichDealer : null,
            status: visitStatus(s && s.serviceStatus),
            correction: uint(s && s.correctionNumber, 0xFFFFFFFF),
            services: entries.slice(0, MAX_ENTRIES).map((e) => Object.assign(item(e && e.serviceText), {
                status: visitStatus(e && e.serviceStatusPos),
                remainingKm: uint(e && e.remainingDistance, 0xFFFFFFF0),
                remainingTime: uint(e && e.remainingTime, 0xFFFFFFF0),
            })),
        };
    });
    sets.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.km || 0) - (a.km || 0));
    return { status, sets };
}

/**
 * send(message) hands a reading to the service (tasu-relay.js). request(id) reads
 * again: requests during a reading are answered by one further reading that starts
 * after them, so the newest id never gets an older state.
 */
function start(options) {
    const io = options.signals || require('./kit/signals'), log = options.log || { info() {}, warn() {} };
    const send = options.send, wait = options.startDelayMs === undefined ? 8000 : options.startDelayMs;
    let proxy = null, busy = false, again = false, wanted = 0, stopped = false, timer = null;
    const state = { state: 'none', count: 0, readAt: null };

    function drop() {
        const p = proxy; proxy = null;
        if (p && p.shutdown) Promise.resolve().then(() => p.shutdown()).catch(() => {});
    }
    async function once() {
        if (!proxy) {
            proxy = await io.proxy(IFACE, INSTANCE);
            try { await io.on(proxy, 'serviceHistoryUpdated', () => read(), log); }
            catch (e) { log.warn('service history: no change notification: ' + e); }
        }
        return decode(await io.call(proxy, 'readServiceHistory', {}, 8000));
    }
    async function read() {
        if (stopped) return;
        if (busy) { again = true; return; }
        busy = true;
        do {
            again = false;
            const id = wanted;
            let message;
            state.state = 'reading';
            try {
                const h = await once();
                message = { type: 'history', id, ok: true, status: h.status, sets: h.sets };
                state.state = 'ok'; state.count = h.sets.length; state.readAt = Date.now();
            } catch (e) {
                drop();
                log.warn('service history: ' + e);
                message = { type: 'history', id, ok: false, code: 'read_failed' };
                state.state = 'error';
            }
            if (!stopped) send(message);
        } while (again && !stopped);
        busy = false;
    }
    return {
        state: () => Object.assign({}, state),
        /** The relay is connected: numbering starts again with each connection. */
        connected() { wanted = 0; clearTimeout(timer); timer = setTimeout(read, wait); },
        disconnected() { clearTimeout(timer); },
        request(id) { if (typeof id === 'number' && id > wanted) wanted = id; clearTimeout(timer); read(); },
        read,
        stop() { stopped = true; clearTimeout(timer); drop(); },
    };
}

module.exports = { start, decode, IFACE, INSTANCE };
