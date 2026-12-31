'use strict';
/**
 * Child process that prepares an animation (0.10.0), so that decoding and
 * compressing never hold up the needles. Message in: { path | data (base64),
 * out, opts }; messages out: { progress }, { done } or { error }. Ends by itself
 * and when the app goes away.
 */
const fs = require('fs');
const A = require('./anim_build.js');
process.on('disconnect', () => process.exit(0));
process.on('message', (job) => {
    try {
        const g = A.build(job.path ? fs.readFileSync(job.path) : Buffer.from(job.data, 'base64'), job.opts);
        let told = 0, r = g.next();
        for (; !r.done; r = g.next()) if (Date.now() - told > 300) { told = Date.now(); process.send({ progress: r.value }); }
        fs.writeFileSync(job.out + '.tmp', A.serialize(r.value));
        fs.renameSync(job.out + '.tmp', job.out);
        process.send({ done: true }, () => process.exit(0));
    } catch (e) { process.send({ error: String(e && e.message || e) }, () => process.exit(1)); }
});
