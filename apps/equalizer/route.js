'use strict';
// AudioManager lists used by the Diagnose page (which BMW source plays to the front speakers).
const ok = (reply) => reply && (reply.amError === 'E_OK' || reply.amError === 0);
const connected = (link) => link.connectionState === 'CS_CONNECTED' || link.connectionState === 2;
async function list(call, am, method, keys) {
    const reply = await call(am, method);
    const key = ok(reply) && keys.find((k) => Array.isArray(reply[k]));
    if (!key || reply[key].length > 128 || reply[key].some((entry) => !entry || typeof entry !== 'object'))
        throw new Error('AudioManager: ' + method + ' nicht verfügbar.');
    return reply[key];
}
function connections(call, am) { return list(call, am, 'getListMainConnections', ['listConnections', 'listMainConnections']); }
function sources(call, am) { return list(call, am, 'getListMainSources', ['listMainSources']); }
module.exports = { sources, connections, connected };
