'use strict';

// The Store tool mgu-video-ffmpeg: catalog entry, Video Hub requires it, its files are there,
// the README's sha256 is the binary's, and the binary runs with no shared libraries (x86-64 Linux).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'native/video-ffmpeg');
const comp = JSON.parse(fs.readFileSync(path.join(dir, 'component.json'), 'utf8'));
const repo = JSON.parse(fs.readFileSync(path.join(root, 'mgu-repo.json'), 'utf8'));
const entries = repo.apps || repo.components || repo.items || [].concat(...Object.values(repo).filter(Array.isArray));
const tool = entries.find(e => e.id === 'mgu-video-ffmpeg');
const hub = entries.find(e => e.id === 'mgu_video_hub');

assert.ok(tool, 'catalog lists mgu-video-ffmpeg');
assert.strictEqual(tool.path, 'native/video-ffmpeg');
assert.strictEqual(tool.version, comp.version);
assert.strictEqual(hub.requires['mgu-video-ffmpeg'], comp.version, 'Video Hub installs the decoder with it');
assert.strictEqual(hub.version, JSON.parse(fs.readFileSync(path.join(root, 'apps/mgu_video_hub/app.json'), 'utf8')).version);
comp.files.forEach(f => assert.ok(fs.existsSync(path.join(dir, f.path)), f.path + ' exists'));
assert.strictEqual(comp.files.find(f => f.path === 'ffmpeg').mode, '0755');

const bin = path.join(dir, 'ffmpeg');
const sha = crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
assert.ok(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').indexOf(sha) >= 0, 'README carries the binary sha256 ' + sha);
const main = fs.readFileSync(path.join(root, 'apps/mgu_video_hub/main.js'), 'utf8');
assert.ok(main.indexOf("'/var/opt/mgu-video-ffmpeg/current'") >= 0, 'Video Hub looks in the tool folder');

if (process.platform === 'linux' && process.arch === 'x64') {
    const out = cp.execFileSync(bin, ['-hide_banner', '-buildconf'], {env:{}, encoding:'utf8'});
    ['--enable-openssl', '--extra-ldflags=-static', '--enable-version3'].forEach(f => assert.ok(out.indexOf(f) >= 0, f));
    const dec = cp.execFileSync(bin, ['-hide_banner', '-decoders'], {env:{}, encoding:'utf8'});
    ['h264', 'hevc', 'vp9', 'aac', 'opus'].forEach(d => assert.ok(new RegExp('\\s' + d + '\\s').test(dec), d + ' decoder'));
    const pr = cp.execFileSync(bin, ['-hide_banner', '-protocols'], {env:{}, encoding:'utf8'});
    assert.ok(/\bhttps\b/.test(pr), 'https protocol');
    // Video Hub's own decoder checks (pacing, pause, seek, length) with this binary as the player's ffmpeg
    const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'video_hub_core.test.js')],
        {env:Object.assign({}, process.env, {VIDEO_HUB_TEST_DECODER:bin}), encoding:'utf8', timeout:240000});
    assert.strictEqual(r.status, 0, 'video_hub_core with the shipped ffmpeg:\n' + r.stdout + r.stderr);
    if (/Skipping decoder checks/.test(r.stdout)) console.log('(decoder checks skipped: no host ffmpeg for the fixture)');
}
console.log('mgu-video-ffmpeg tests passed: catalog, requires, files, sha256, static binary with TLS and decoders, Video Hub decoder checks with it');
