'use strict';
// mgu-gamestation-storage: keeps GameStation's large games outside the app's disk quota.
// The car gives every OAP app a fixed quota on /var/opt (about 120 MiB for GameStation), too small for a DS,
// PlayStation or Neo Geo CD game. Every other user has a quota too (nobody: 400 MB), only root has none, so
// this service runs as root without capabilities (see the unit) with the app group 12202, which has no group
// quota, and writes the games on the app's behalf to ROOT/roms/<console>/<file> (folders 2750, files 0640: the
// app reads them, only the service writes). Node 8, no dependencies.
//
// Protocol on the Unix socket (0660, app group), one request per connection, JSON lines:
//   {"op":"put","kind":"nds","name":"Game.nds","size":N,"replace":false} then exactly N raw bytes
//       -> {"staged":"<temporary file>","size":N}   the app checks the file, then sends
//   {"op":"commit"} -> {"ok":true,"name":"Game.nds","path":"..."}   or   {"op":"discard"} -> {"ok":true}
//   {"op":"delete","kind":"nds","name":"Game.nds"} -> {"ok":true} / {"ok":false}  (false: no such game)
//   {"op":"info"} -> {"ok":true,"root":"...","free":bytes,"reserve":bytes,"maxFile":bytes,"version":"..."}
// Errors: {"error":"text","code":"EEXIST"|"ENOSPC"|"EINVAL"|...}. A connection closed before commit drops the upload.
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFile} = require('child_process');

const VERSION = '0.1.1';
const SOCKET = process.env.MGU_GAMESTATION_STORAGE_SOCKET || '/run/mgu-gamestation-storage/store.sock';
const ROOT = process.env.MGU_GAMESTATION_STORAGE_ROOT || '/var/opt/mgu-gamestation-games';
const MAX_FILE = 1024 * 1024 * 1024;          // the largest GameStation game is 800 MiB (CD images)
const RESERVE = 2 * 1024 * 1024 * 1024;       // /var/opt is shared with the car: always leave 2 GiB free
const MAX_HEADER = 1024;

function plainName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 120 && !/[\/\\\0\n\r]/.test(name) &&
        name[0] !== '.' && name.trim() === name && /\.[A-Za-z0-9]{2,4}$/.test(name);
}
function plainKind(kind) { return typeof kind === 'string' && /^[a-z0-9]{2,12}$/.test(kind); }
function mkdir(p, mode) { try { fs.mkdirSync(p, mode); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
function failure(message, code) { const e = new Error(message); e.code = code || 'EINVAL'; return e; }

/** Free bytes for ROOT (busybox df -k; Node 8 has no statfs). */
function freeSpace(root, callback) {
    execFile('df', ['-k', root], {timeout: 5000}, (err, stdout) => {
        if (err) return callback(err);
        const lines = String(stdout).trim().split('\n'), cells = (lines[lines.length - 1] || '').trim().split(/\s+/);
        // Filesystem 1K-blocks Used Available Use% Mounted (a long device name can wrap onto its own line)
        const avail = Number(cells.length >= 6 ? cells[cells.length - 3] : cells[2]);
        if (!(avail >= 0)) return callback(failure('df gave no free space'));
        callback(null, avail * 1024);
    });
}

function serve(options) {
    const o = options || {};
    const socketPath = o.socket || SOCKET, root = o.root || ROOT, log = o.log || console;
    const maxFile = o.maxFile || MAX_FILE, reserve = o.reserve === undefined ? RESERVE : o.reserve;
    const free = o.freeSpace || (cb => freeSpace(root, cb));
    const roms = path.join(root, 'roms');
    mkdir(root, 0o2750); mkdir(roms, 0o2750);
    // Uploads that were cut by a restart.
    try {
        fs.readdirSync(roms).forEach(kind => {
            const dir = path.join(roms, kind);
            try { fs.readdirSync(dir).filter(n => n.indexOf('.upload-') === 0).forEach(n => fs.unlinkSync(path.join(dir, n))); } catch (_) { /* not a folder */ }
        });
    } catch (e) { log.error('[mgu-gamestation-storage] cleanup: ' + e.message); }

    const server = net.createServer({allowHalfOpen: false}, client => {
        let header = '', request = null, upload = null, closed = false;
        const send = value => { if (!client.destroyed) client.write(JSON.stringify(value) + '\n'); };
        const refuse = e => { send({error: e.message, code: e.code || 'EIO', errno: typeof e.errno === 'number' ? e.errno : undefined}); client.end(); };
        const drop = () => {
            if (!upload) return;
            const u = upload; upload = null;
            if (u.stream) u.stream.destroy();
            if (!u.committed) fs.unlink(u.tmp, () => {});
        };
        client.on('close', () => { closed = true; drop(); });
        client.on('error', () => { closed = true; drop(); });

        const lines = () => {
            for (;;) {
                const end = header.indexOf('\n');
                if (end < 0) { if (header.length > MAX_HEADER) client.destroy(); return; }
                const line = header.slice(0, end);
                header = header.slice(end + 1);
                let msg = null;
                try { msg = JSON.parse(line); } catch (_) { msg = null; }
                if (!msg || typeof msg.op !== 'string') return refuse(failure('Bad request'));
                if (!request) { request = msg; start(msg); return; }
                if (upload && upload.staged && (msg.op === 'commit' || msg.op === 'discard')) return finish(msg.op === 'commit');
                return refuse(failure('Unexpected ' + msg.op));
            }
        };
        const start = msg => {
            if (msg.op === 'info') {
                return free((err, bytes) => {
                    if (err) return refuse(err);
                    send({ok: true, root, free: bytes, reserve, maxFile, version: VERSION}); client.end();
                });
            }
            if (!plainKind(msg.kind) || !plainName(msg.name)) return refuse(failure('Unsupported console or file name'));
            const dir = path.join(roms, msg.kind), file = path.join(dir, msg.name);
            if (msg.op === 'delete') {
                return fs.unlink(file, err => {
                    if (err && err.code !== 'ENOENT') return refuse(err);
                    if (!err) log.log('[mgu-gamestation-storage] deleted ' + msg.kind + '/' + msg.name);
                    send({ok: !err}); client.end();
                });
            }
            if (msg.op !== 'put') return refuse(failure('Unknown request'));
            const size = msg.size;
            if (!(Number.isInteger(size) && size > 0 && size <= maxFile)) return refuse(failure('Unsupported size'));
            if (!msg.replace && fs.existsSync(file)) return refuse(failure('A game with this name already exists.', 'EEXIST'));
            upload = {tmp: path.join(dir, '.upload-' + crypto.randomBytes(12).toString('hex')), file, size, got: 0,
                receiving: true, staged: false, committed: false, replace: !!msg.replace, kind: msg.kind, name: msg.name, queue: []};
            client.pause();
            free((err, bytes) => {
                if (closed || !upload) return;
                if (err) return refuse(err);
                if (bytes - size < reserve) return refuse(failure('Not enough free space on the car (' + Math.floor(bytes / 1048576) + ' MB free).', 'ENOSPC'));
                try { mkdir(dir, 0o2750); } catch (e) { return refuse(e); }
                const stream = fs.createWriteStream(upload.tmp, {flags: 'wx', mode: 0o640});
                upload.stream = stream;
                stream.on('error', e => { log.error('[mgu-gamestation-storage] ' + msg.kind + '/' + msg.name + ': ' + e.message); refuse(e); drop(); });
                const rest = Buffer.from(header, 'latin1');
                header = '';
                if (rest.length) receive(rest);
                client.resume();
            });
        };
        const receive = part => {
            const u = upload;
            if (!u || !u.receiving) return;
            const take = Math.min(part.length, u.size - u.got);
            if (take > 0) {
                u.got += take;
                if (!u.stream.write(take === part.length ? part : part.slice(0, take))) {
                    client.pause(); u.stream.once('drain', () => client.resume());
                }
            }
            if (u.got < u.size) return;
            u.receiving = false;
            const extra = part.slice(take);
            u.stream.end(() => {
                client.resume();        // a last write may have paused it, and no 'drain' follows end()
                if (!upload) return;
                u.stream = null; u.staged = true;
                send({staged: u.tmp, size: u.size});
                header += extra.toString('latin1');
                lines();
            });
        };
        const finish = commit => {
            const u = upload;
            if (!commit) { drop(); send({ok: true}); client.end(); return; }
            try {
                if (u.replace) fs.renameSync(u.tmp, u.file);
                else fs.linkSync(u.tmp, u.file);
                u.committed = true;
                if (!u.replace) fs.unlinkSync(u.tmp);
            } catch (e) { drop(); return refuse(e.code === 'EEXIST' ? failure('A game with this name already exists.', 'EEXIST') : e); }
            upload = null;
            log.log('[mgu-gamestation-storage] stored ' + u.kind + '/' + u.name + ' (' + u.size + ' bytes)');
            send({ok: true, name: u.name, path: u.file}); client.end();
        };
        client.on('data', part => {
            if (upload && upload.receiving && upload.stream) return receive(part);
            header += part.toString('latin1');
            if (upload && upload.receiving) return;      // waiting for the free-space check
            lines();
        });
    });
    try { fs.unlinkSync(socketPath); } catch (_) { /* none */ }
    server.listen(socketPath, () => {
        try { fs.chmodSync(socketPath, 0o660); } catch (e) { log.error('[mgu-gamestation-storage] chmod: ' + e.message); }
        log.log('[mgu-gamestation-storage] ' + VERSION + ' listening on ' + socketPath + ', games in ' + roms);
    });
    return server;
}

if (require.main === module) {
    const server = serve();
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
}

module.exports = {serve, freeSpace, plainName, plainKind, SOCKET, ROOT, VERSION};
