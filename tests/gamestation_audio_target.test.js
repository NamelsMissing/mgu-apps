'use strict';
// PCM Output 0.5.0: "targetMs" of a play request, --target-ms of the helper (Video Hub asks for 300 ms, so that a
// hold-up of the app of 0.2 s is not heard). Without it everything stays at 96 ms (Game Station). The helper's
// source is compiled with the host's cc against the libasound double, on any Linux.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn, spawnSync} = require('child_process');
const {serve, DEVICES} = require('../native/gamestation-audio/server');
const {spawnService} = require('../apps/mgu_video_hub/car_socket');
const {CAR_TARGET_MS} = require('../apps/mgu_video_hub/video_bridge');

const ROOT = path.join(__dirname, '..'), RATE = 48000;
const DEVICE = 'plug:smartx:CarLifeMedia_CF_48_STEREO';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** An app that hands on its sound in real time, `lead` ms ahead, and is held up for `block` ms every second. */
async function play(helper, dir, args, lead, block) {
    const child = spawn(helper, args.concat('test-endpoint'), {env: Object.assign({}, process.env, {LD_LIBRARY_PATH: dir})});
    let text = '', sent = 0;
    child.stdout.on('data', d => { text += d; });
    child.stdin.on('error', () => {});
    const closed = new Promise(resolve => child.once('close', resolve)), start = Date.now();
    let next = start + 1000;
    while (Date.now() - start < 4000) {
        const want = Math.floor((Date.now() - start + lead) * RATE / 1000) - sent;
        if (want > 0) { child.stdin.write(Buffer.alloc(want * 4, 1)); sent += want; }
        await sleep(16);
        if (Date.now() >= next) { next += 1000; await sleep(block); }
    }
    child.kill('SIGTERM');
    await closed;
    const lines = text.trim().split('\n').map(line => JSON.parse(line));
    return lines[lines.length - 1];
}

async function helperTarget(dir) {
    const helper = path.join(dir, 'helper');
    let built = spawnSync('cc', ['-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', '-o', helper,
        path.join(ROOT, 'native/gamestation-audio/pcm_output.c'), '-ldl'], {encoding: 'utf8'});
    assert.strictEqual(built.status, 0, built.stderr);
    built = spawnSync('cc', ['-shared', '-fPIC', '-o', path.join(dir, 'libasound.so.2'),
        path.join(__dirname, 'gamestation_alsa_clock_mock.c')], {encoding: 'utf8'});
    assert.strictEqual(built.status, 0, built.stderr);
    for (const bad of ['95', '401', '-300', '300x', '']) {
        const r = spawnSync(helper, ['--target-ms', bad, 'test-endpoint'], {encoding: 'utf8', env: Object.assign({}, process.env, {LD_LIBRARY_PATH: dir})});
        assert.strictEqual(r.status, 2, 'refused: ' + bad);
        assert.ok(/--target-ms takes 96 to 400/.test(r.stderr), r.stderr);
    }
    const [usual, more] = await Promise.all([play(helper, dir, [], 100, 200), play(helper, dir, ['--target-ms', '300'], 304, 200)]);
    assert.strictEqual(usual.targetFrames, RATE * 0.096, 'without the option: 96 ms as before');
    assert.ok(usual.starved >= 2, 'an app held up for 0.2 s is heard with 96 ms: ' + usual.starved);
    assert.strictEqual(more.targetFrames, RATE * 0.3);
    assert.strictEqual(more.starved + more.underruns + more.silenceFrames, 0, 'and not with 300 ms');
}

async function serviceTarget(dir) {
    const helper = path.join(dir, 'fake-helper'), socket = path.join(dir, 's');
    fs.writeFileSync(helper, '#!/bin/sh\necho "{\\"args\\":\\"$*\\"}"\nexec cat >/dev/null\n', {mode: 0o755});
    const server = serve({socket, helper, log: {log() {}, error() {}}, devices: DEVICES});
    await new Promise(resolve => server.on('listening', resolve));
    const args = (cmd, extra) => new Promise((resolve, reject) => {
        const child = spawnService(cmd, DEVICE, socket, extra);
        child.on('error', reject);
        child.stdout.once('data', d => { child.kill(); resolve(JSON.parse(String(d)).args); });
    });
    try {
        assert.strictEqual(await args('play', {targetMs: CAR_TARGET_MS}), '--target-ms ' + CAR_TARGET_MS + ' ' + DEVICE);
        assert.strictEqual(await args('play'), DEVICE, 'Game Station\'s request: as before');
        for (const bad of [95, 401, 300.5, '300', null]) assert.strictEqual(await args('play', {targetMs: bad}), DEVICE, 'ignored: ' + bad);
        assert.strictEqual(await args('probe', {targetMs: 300}), '--probe ' + DEVICE);
    } finally { server.close(); }
}

async function main() {
    if (process.platform !== 'linux') { console.log('skip: needs Linux'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-target-'));
    try {
        await helperTarget(dir);
        await serviceTarget(dir);
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
    const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8')).components;
    const component = JSON.parse(fs.readFileSync(path.join(ROOT, 'native/gamestation-audio/component.json'), 'utf8'));
    assert.strictEqual(catalog.find(c => c.id === 'mgu-gamestation-audio').version, component.version);
    assert.strictEqual(catalog.find(c => c.id === 'mgu_video_hub').requires['mgu-gamestation-audio'], '0.5.0', 'the Store brings the larger reserve with Video Hub');
    console.log('ok: PCM Output keeps 96 ms, or what the player asks for (targetMs, --target-ms), and rides out a held-up app with 300 ms');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
