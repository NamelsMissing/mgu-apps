'use strict';

const SOURCE = 'de.bmw.infotainment.entertainment.mediasource.MediaSource';
const MENU = 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState';
const unwrap = v => v && typeof v === 'object' ? (v.name || v.value) : v;
const clean = v => v == null ? '' : String(v).replace(/\0/g,'').trim();

function classify(item) {
    const type = clean(unwrap(item.playerType)).toUpperCase();
    const icon = clean(unwrap(item.iconKind)).toUpperCase();
    const label = clean(item.displayText || item.name);
    if (/tuner|radio|dab|^fm(?:$|[_\d])|^am(?:$|[_\d])/i.test([item.instanceId,item.sourceId].filter(Boolean).join(' ')) ||
        /^[0-5]$|^TUNER_(AM|FM|RADIO|DAB|SXM|TRF|PRESETS)/.test(type) ||
        /^(3|4|5|6|7|8|FM|AM|DAB|RADIO|PRESETS|SDARS|TRF)$/.test(icon) ||
        /^(FM|AM|DAB\+?|Radio|FM Radio|AM Radio|DAB Radio)$/i.test(label)) return 'Radio';
    if (/^(12|USB)$/.test(icon) || /usb/i.test(item.instanceId || '') ||
        /^USB(?:\b|\d)/i.test(label) || /^USB/.test(type)) return 'USB';
    return '';
}

// Treat the initial snapshot and refreshes of the same selection as observations.
function selections(stop) {
    const items = new Map();
    let last, pending = false;
    function consume() {
        if (!pending || !items.has(last)) return;
        pending = false;
        const kind = items.get(last);
        if (kind) stop(kind);
    }
    function select(id) {
        id = clean(id);
        if (id === last) return;
        pending = last !== undefined && !!id;
        last = id;
        consume();
    }
    function list(rows, key) {
        if (!Array.isArray(rows)) return;
        items.clear();
        for (const row of rows) if (row && clean(row[key])) items.set(clean(row[key]), classify(row));
        consume();
    }
    return { select, list, current: () => items.get(last), reset() { pending = false; } };
}

function watchSources(ctx, stop) {
    const source = selections(stop), menu = selections(stop);
    function watch(iface, inst, handlers) {
        ctx.signals.watch(iface, inst, handlers, ctx.log).then(s => {
            if (s && s.error) ctx.log.warn('Source monitor: ' + s.error);
        }).catch(e => ctx.log.warn(String(e)));
    }
    watch(SOURCE, '1', {
        sources: v => source.list(Array.isArray(v) ? v : v && v.sources, 'sourceId'),
        activeSourceId: v => source.select(typeof v === 'string' ? v : v && (v.activeSourceId || v.value)),
    });
    watch(MENU, 'HMI_CID', { menu(v) {
        if (!v || (v.sink !== undefined && v.sink !== 0 && v.sink !== 'FRONT')) return;
        if (v.selectedEntryId != null) menu.select(v.selectedEntryId);
        menu.list(v.menuEntries, 'id');
    } });
    return {
        reset() { source.reset(); menu.reset(); },
        current() { return source.current() === undefined ? menu.current() : source.current(); },
    };
}


module.exports = { watchSources, classify };
