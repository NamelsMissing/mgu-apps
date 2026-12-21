'use strict';
// Large games through the mgu-gamestation-storage service (native/gamestation-storage/server.js), which writes
// them as nobody outside the app's ~120 MiB disk quota to /var/opt/mgu-gamestation-games/roms/<console>/.
// The app only reads that folder (group 12202); writing and deleting go through the service's socket.
const net = require('net');
const fs = require('fs');
const path = require('path');
const {Writable} = require('stream');

const SOCKET = '/run/mgu-gamestation-storage/store.sock';
const ROOT = '/var/opt/mgu-gamestation-games';

class StorageClient {
    constructor(options) {
        const o = options || {};
        this.socket = o.socket || SOCKET;
        this.root = o.root || ROOT;
    }
    romDir(kind) { return path.join(this.root, 'roms', kind); }
    /** The service is installed and running (its socket exists). */
    up() { try { return fs.statSync(this.socket).isSocket(); } catch (_) { return false; } }

    /** One request, one answer: {"op":"info"|"delete",...}. */
    request(msg, timeoutMs) {
        return new Promise((resolve, reject) => {
            const sock = net.connect(this.socket);
            let buf = '', done = false;
            const end = (err, value) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); if (err) reject(err); else resolve(value); };
            const timer = setTimeout(() => end(new Error('GameStation storage service does not answer')), timeoutMs || 10000);
            sock.on('error', e => end(new Error('GameStation storage service: ' + (e.code || e.message))));
            sock.on('close', () => end(new Error('GameStation storage service closed the connection')));
            sock.on('data', d => {
                buf += d.toString('utf8');
                const i = buf.indexOf('\n');
                if (i < 0) return;
                let v = null;
                try { v = JSON.parse(buf.slice(0, i)); } catch (_) { return end(new Error('GameStation storage service: bad answer')); }
                if (v.error) return end(errorOf(v));
                end(null, v);
            });
            sock.write(JSON.stringify(msg) + '\n');
        });
    }
    info() { return this.request({op: 'info'}); }
    remove(kind, name) { return this.request({op: 'delete', kind, name}).then(v => !!v.ok); }

    /**
     * Stage an upload of `size` bytes: {stream, publish(check), discard()} like Library.stageDisc, but
     * publish is asynchronous: check(tempFile) runs on the staged file (throw to refuse), then the service
     * commits it. 'finish' on the stream comes once the service holds every byte.
     */
    stage(kind, name, size, replace) {
        const sock = net.connect(this.socket);
        let buf = '', waiting = null, failed = null, closed = false, staged = null;
        const answers = [];
        const deliver = (err, v) => { const w = waiting; waiting = null; if (w) w(err, v); else answers.push([err, v]); };
        const next = callback => { if (answers.length) { const a = answers.shift(); callback(a[0], a[1]); } else if (closed) callback(failed || new Error('GameStation storage service closed the connection')); else waiting = callback; };
        sock.on('data', d => {
            buf += d.toString('utf8');
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i); buf = buf.slice(i + 1);
                let v = null;
                try { v = JSON.parse(line); } catch (_) { v = {error: 'bad answer'}; }
                if (v.error) { failed = errorOf(v); stream.destroy(failed); deliver(failed); }
                else deliver(null, v);
            }
        });
        const gone = e => {
            closed = true;
            if (!failed) failed = new Error('GameStation storage service: ' + (e && (e.code || e.message) || 'connection closed'));
            if (waiting) deliver(failed);
        };
        sock.on('error', gone);
        sock.on('close', () => gone());
        sock.write(JSON.stringify({op: 'put', kind, name, size, replace: !!replace}) + '\n');
        const stream = new Writable({
            write(chunk, enc, callback) {
                if (failed) return callback(failed);
                if (sock.write(chunk)) callback(); else sock.once('drain', () => callback());
            },
            final(callback) {
                next((err, v) => {
                    if (err) return callback(err);
                    if (!v || typeof v.staged !== 'string') return callback(new Error('GameStation storage service: no staged file'));
                    staged = v.staged;
                    callback();
                });
            }
        });
        stream.on('error', () => {});
        return {
            stream,
            temp: () => staged,
            publish(check) {
                return new Promise((resolve, reject) => {
                    try { if (check) check(staged); } catch (e) {
                        sock.write(JSON.stringify({op: 'discard'}) + '\n'); sock.end();
                        return reject(e);
                    }
                    next((err, v) => {
                        sock.end();
                        if (err) return reject(err);
                        resolve(v && v.path);
                    });
                    sock.write(JSON.stringify({op: 'commit'}) + '\n');
                });
            },
            discard() { stream.destroy(); sock.destroy(); }
        };
    }
}

function errorOf(v) {
    const e = new Error(String(v.error || 'GameStation storage service error'));
    if (v.code) e.code = v.code;
    if (typeof v.errno === 'number') e.errno = v.errno;
    return e;
}

module.exports = {StorageClient, SOCKET, ROOT};
