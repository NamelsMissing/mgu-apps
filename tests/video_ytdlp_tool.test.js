'use strict';

// The optional Store tool mgu-video-ytdlp: catalog entry (optional, not required by Video Hub), files, the
// README's sha256, Video Hub looks in its folder, and the wrapper: yt-dlp runs in Python 3.12 with Node as its
// JavaScript runtime, warns without Node, and fails clearly without Python.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'native/video-ytdlp');
const comp = JSON.parse(fs.readFileSync(path.join(dir, 'component.json'), 'utf8'));
const repo = JSON.parse(fs.readFileSync(path.join(root, 'mgu-repo.json'), 'utf8'));
const tool = repo.components.find(e => e.id === 'mgu-video-ytdlp');
const hub = repo.components.find(e => e.id === 'mgu_video_hub');

assert.ok(tool, 'catalog lists mgu-video-ytdlp');
assert.strictEqual(tool.path, 'native/video-ytdlp');
assert.strictEqual(tool.version, comp.version);
assert.strictEqual(tool.optional, true);
assert.deepStrictEqual(tool.requires, comp.requires);
assert.deepStrictEqual(comp.requires, {'mgu-python': '1.0.2', 'jap-node22': '22.23.4'});
assert.ok(!hub.requires['mgu-video-ytdlp'], 'Video Hub installs without it (jap-node22 is from another source)');
comp.files.forEach(f => assert.ok(fs.existsSync(path.join(dir, f.path)), f.path + ' exists'));
assert.strictEqual(comp.files.find(f => f.path === 'yt-dlp').mode, '0755');
const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'ytdlp.pyz'))).digest('hex');
assert.ok(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').indexOf(sha) >= 0, 'README carries the pyz sha256 ' + sha);
const version = /YTDLP_VERSION=(\S+)/.exec(fs.readFileSync(path.join(dir, 'build.sh'), 'utf8'))[1];
assert.ok(comp.title.indexOf(version) >= 0 && tool.title.indexOf(version) >= 0, 'titles name yt-dlp ' + version);
assert.ok(fs.readFileSync(path.join(root, 'apps/mgu_video_hub/main.js'), 'utf8').indexOf("'/var/opt/mgu-video-ytdlp/current'") >= 0);

// the wrapper, with the host's Python 3.12 and Node standing in for mgu-python and jap-node22
const which = n => { try { return cp.execFileSync('sh', ['-c', 'command -v ' + n], {encoding:'utf8'}).trim(); } catch (_) { return null; } };
const py = which('python3.12'), node = process.execPath, wrapper = path.join(dir, 'yt-dlp');
const run = env => cp.spawnSync(wrapper, ['--version'], {env:Object.assign({PATH:'/usr/bin:/bin'}, env), encoding:'utf8'});
let r = run({MGU_YTDLP_PYTHON:'/nonexistent/python3'});
assert.strictEqual(r.status, 127); assert.ok(/needs mgu-python/.test(r.stderr));
if (py) {
    r = run({MGU_YTDLP_PYTHON:py, MGU_YTDLP_NODE:node});
    assert.strictEqual(r.status, 0, r.stderr); assert.strictEqual(r.stdout.trim(), version);
    r = run({MGU_YTDLP_PYTHON:py, MGU_YTDLP_NODE:'/nonexistent/node'});
    assert.strictEqual(r.status, 0); assert.ok(/Node\.js 22 .* is missing/.test(r.stderr));
    // Node is handed to yt-dlp as its JavaScript runtime
    const v = cp.spawnSync(wrapper, ['-v', '--simulate', '--socket-timeout', '1', 'https://127.0.0.1:9/watch?v=xxxxxxxxxxx'],
        {env:{PATH:'/usr/bin:/bin', MGU_YTDLP_PYTHON:py, MGU_YTDLP_NODE:node, NO_PROXY:'*'}, encoding:'utf8', timeout:60000});
    assert.ok(/JS runtimes: node-/.test(v.stderr), 'JS runtime node:\n' + v.stderr.slice(0, 600));
} else console.log('(no python3.12 here: wrapper run with Python skipped)');
console.log('mgu-video-ytdlp tests passed: catalog (optional), files, sha256, wrapper with Python 3.12 and Node');
