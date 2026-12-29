'use strict';
// The last video and where it was, for MODE pressed twice (issue #29, by DieterGoebel1). Only the library's or the
// link list's own key is kept: a path or URL out of this file never reaches the decoder.
const fs = require('fs');
const path = require('path');

const SAVE_MS = 30000;      // while a video plays; stopping, another source and the app's end save at once

module.exports = function resumeStore(dir, log, options) {
    const file = path.join(dir, 'resume.json'), now = options && options.now || (() => process.uptime() * 1000);
    let last = null, nextWrite = 0, seq = 0;
    try {
        const r = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (r && ['local', 'youtube'].indexOf(r.type) >= 0 && typeof r.id === 'string' && Number.isFinite(r.seconds) && r.seconds >= 0)
            last = {type: r.type, id: r.id, seconds: r.seconds};
    } catch (e) { if (e.code !== 'ENOENT') log.warn('[VideoHub] resume.json: ' + e.message); }
    const failed = e => log.warn('[VideoHub] resume.json not saved: ' + (e.code || e.message));

    /** In the background while a video plays: a write to the flash that blocks would hold up picture and sound. */
    function write(atOnce) {
        const text = JSON.stringify(last), n = ++seq, temp = file + '.tmp' + n % 2;
        if (atOnce) {
            try { fs.writeFileSync(temp, text); fs.renameSync(temp, file); } catch (e) { failed(e); }
            return;
        }
        fs.writeFile(temp, text, e => {
            if (e) return failed(e);
            if (n !== seq) return;                              // a newer write came after
            fs.rename(temp, file, err => { if (err && n === seq) failed(err); });
        });
    }
    /** Called often: remembers where the video is. atOnce: it is about to stop. A finished video starts again at 0. */
    function save(video, atOnce) {
        const source = video.source;
        if (!source || (!video.playing && !video.ended) || video.error) return;
        const seconds = video.ended ? 0 : video.position;
        if (!Number.isFinite(seconds) || seconds < 0) return;
        const same = !!last && last.type === source.type && last.id === source.id;
        if (same && last.seconds === seconds) return;
        if (same && !atOnce && !video.ended && !video.paused && now() < nextWrite) return;
        nextWrite = now() + SAVE_MS;
        last = {type: source.type, id: source.id, seconds};
        write(atOnce);
    }
    return {save, read: () => last};
};
