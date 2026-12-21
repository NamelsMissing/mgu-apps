'use strict';
// Large games outside the app's disk quota: the mgu-gamestation-storage service (native/gamestation-storage/server.js),
// the app's client (storage_client.js), the library that lists and reads both folders, and a phone upload
// through the controller server into the service's folder.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const {PassThrough} = require('stream');
const {serve, plainName} = require('../native/gamestation-storage/server');
const {StorageClient} = require('../apps/mgu_gamestation/storage_client');
const {Library} = require('../apps/mgu_gamestation/library');
const {ControllerServer} = require('../apps/mgu_gamestation/controller_server');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-storage-'));
const root = path.join(tmp, 'games'), data = path.join(tmp, 'data'), sock = path.join(tmp, 'store.sock');
fs.mkdirSync(data);
const quiet = {log() {}, error() {}, info() {}, warn() {}};
const MB = 1048576;
let freeBytes = 40 * 1024 * MB;

/** A PlayStation ISO (2048-byte sectors, primary volume descriptor at sector 16) of `sectors` sectors. */
function iso(sectors) {
    const b = Buffer.alloc(sectors * 2048);
    b[16 * 2048] = 1; b.write('CD001', 16 * 2048 + 1, 'ascii'); b[16 * 2048 + 6] = 1;
    return b;
}
function stageAndPublish(library, kind, name, bytes, replace) {
    const upload = library.stageDisc(kind, name, replace, bytes.length);
    return new Promise((resolve, reject) => {
        upload.stream.on('error', reject);
        upload.stream.on('finish', () => Promise.resolve(upload.publish()).then(resolve, reject));
        // in pieces, as from the phone
        for (let i = 0; i < bytes.length; i += 70000) upload.stream.write(bytes.slice(i, i + 70000));
        upload.stream.end();
    }).then(v => { upload.discard(); return {upload, value: v}; }, e => { upload.discard(); throw e; });
}
function response() {
    return Object.assign(new EventEmitter(), {status: null, body: null, headers: {},
        setHeader(k, v) { this.headers[k] = v; }, writeHead(n, h) { this.status = n; Object.assign(this.headers, h || {}); }, end(b) { this.body = b; if (this.done) this.done(); }});
}
function phoneUpload(server, kind, name, body, replace) {
    return new Promise(resolve => {
        const req = new PassThrough();
        req.socket = {remoteAddress: '172.16.222.20'};
        req.method = 'POST';
        req.url = '/rom?t=' + server.token + '&platform=' + kind + '&name=' + encodeURIComponent(name) + (replace ? '&replace=1' : '');
        req.headers = {'content-length': String(body.length)};
        const res = response();
        res.done = () => resolve(res);
        server.request(req, res);
        req.write(body.slice(0, 5000));
        setTimeout(() => req.end(body.slice(5000)), 5);
    });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

async function main() {
    // The Store tool: a service as nobody with the app group, its folder prepared as root before the start.
    const dir = path.join(__dirname, '../native/gamestation-storage');
    const component = JSON.parse(fs.readFileSync(path.join(dir, 'component.json'), 'utf8'));
    const unit = fs.readFileSync(path.join(dir, 'mgu-gamestation-storage.service'), 'utf8');
    assert.strictEqual(component.id, 'mgu-gamestation-storage');
    assert.ok(component.files.some(f => f.path === 'server.js') && component.units[0].name === 'mgu-gamestation-storage.service');
    // 0.1.1: every user but root has a quota on /var/opt (nobody: 400 MB), so root, but without any capability.
    assert.ok(/^User=root$/m.test(unit) && /^Group=12202$/m.test(unit) && /^UMask=0027$/m.test(unit), 'root (no quota), app group');
    assert.ok(/^CapabilityBoundingSet=$/m.test(unit) && /^NoNewPrivileges=yes$/m.test(unit) && /^ProtectSystem=strict$/m.test(unit) &&
        /^ReadWritePaths=\/var\/opt\/mgu-gamestation-games$/m.test(unit), 'no capabilities, writes only to its folder');
    assert.ok(/^ExecStartPre=\+\/bin\/sh -c '.*chown -R root:12202 \/var\/opt\/mgu-gamestation-games .*chmod 2750/m.test(unit), 'folder prepared before the start');
    assert.ok(/^ExecStart=\/usr\/bin\/node \/var\/opt\/mgu-gamestation-storage\/current\/server\.js$/m.test(unit));
    const repo = JSON.parse(fs.readFileSync(path.join(__dirname, '../mgu-repo.json'), 'utf8'));
    const text = JSON.stringify(repo);
    const tool = (repo.components || repo.apps || []).concat(repo.tools || []).find(c => c.id === 'mgu-gamestation-storage');
    assert.ok(tool && tool.version === component.version && tool.path === 'native/gamestation-storage', 'listed in mgu-repo.json');
    const app = (repo.components || repo.apps || []).find(c => c.id === 'mgu_gamestation');
    assert.strictEqual(app.requires['mgu-gamestation-storage'], component.version, 'GameStation requires the storage tool');
    assert.ok(text.indexOf('"mgu-gamestation-storage"') >= 0);

    assert.ok(plainName('Pokemon - Black Version 2 (USA, Europe) (NDSi Enhanced).nds'));
    assert.ok(!plainName('../x.nds') && !plainName('.hidden.nds') && !plainName('a/b.nds') && !plainName('noext'));

    // A leftover temporary file of a cut upload is removed at the start.
    fs.mkdirSync(root); fs.mkdirSync(path.join(root, 'roms')); fs.mkdirSync(path.join(root, 'roms', 'ps1'));
    fs.writeFileSync(path.join(root, 'roms', 'ps1', '.upload-old'), 'x');
    const server = serve({socket: sock, root, log: quiet, reserve: 2 * 1024 * MB, freeSpace: cb => cb(null, freeBytes)});
    await new Promise(resolve => server.on('listening', resolve));
    try {
        assert.deepStrictEqual(fs.readdirSync(path.join(root, 'roms', 'ps1')), [], 'leftover upload removed');
        assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o660, 'socket for the app group only');
        const client = new StorageClient({socket: sock, root});
        assert.ok(client.up());
        const info = await client.info();
        assert.strictEqual(info.free, freeBytes);
        assert.strictEqual(info.root, root);

        const library = new Library(data, {storage: client});
        assert.ok(library.storageUp());
        // A large disc goes to the service's folder, readable by the app, not counted in the app's quota.
        const disc = iso(600);
        const done = await stageAndPublish(library, 'ps1', 'Big Disc.iso', disc, false);
        assert.ok(done.upload.storage, 'staged through the service');
        const file = path.join(root, 'roms', 'ps1', 'Big Disc.iso');
        assert.ok(fs.readFileSync(file).equals(disc), 'every byte arrived');
        assert.strictEqual(fs.statSync(file).mode & 0o777, 0o640, 'read-only for the app group');
        assert.deepStrictEqual(fs.readdirSync(path.join(root, 'roms', 'ps1')), ['Big Disc.iso'], 'no temporary file left');
        assert.ok(!fs.existsSync(path.join(data, 'roms', 'ps1', 'Big Disc.iso')), 'nothing in the app folder');
        let games = library.list('ps1');
        assert.deepStrictEqual(games.map(g => [g.name, g.size, g.storage]), [['Big Disc.iso', disc.length, true]]);
        assert.strictEqual(library.read('ps1', 'Big Disc.iso'), path.resolve(file), 'the core gets the stored path');

        // Same name again: refused before any byte; replace overwrites.
        assert.throws(() => library.stageDisc('ps1', 'Big Disc.iso', false, disc.length), e => e.code === 'EEXIST');
        const disc2 = iso(610);
        await stageAndPublish(library, 'ps1', 'Big Disc.iso', disc2, true);
        assert.strictEqual(fs.statSync(file).size, disc2.length, 'replaced');

        // Not a disc: the app's check refuses the staged file, the service drops it.
        let refused = null;
        try { await stageAndPublish(library, 'ps1', 'Bad.iso', Buffer.alloc(40 * 2048), false); } catch (e) { refused = e; }
        assert.ok(refused && refused.code === 'INVALID_DISC', refused && refused.message);
        await wait(50);
        assert.deepStrictEqual(fs.readdirSync(path.join(root, 'roms', 'ps1')), ['Big Disc.iso'], 'refused upload removed');

        // The car keeps 2 GiB free on /var/opt.
        freeBytes = 2 * 1024 * MB + 100;
        refused = null;
        try { await stageAndPublish(library, 'ps1', 'Other.iso', iso(600), false); } catch (e) { refused = e; }
        assert.ok(refused && refused.code === 'ENOSPC' && /Not enough free space/.test(refused.message), refused && refused.message);
        freeBytes = 40 * 1024 * MB;

        // A connection that ends before the commit leaves nothing behind.
        const cut = client.stage('ps1', 'Cut.iso', 300000, false);
        cut.stream.write(Buffer.alloc(100000));
        await wait(50);
        cut.discard();
        await wait(80);
        assert.deepStrictEqual(fs.readdirSync(path.join(root, 'roms', 'ps1')), ['Big Disc.iso'], 'cut upload removed');

        // Requests the service refuses.
        await client.request({op: 'delete', kind: 'ps1', name: '../../x.iso'}).then(() => { throw new Error('accepted'); }, e => assert.ok(/Unsupported/.test(e.message)));
        await client.request({op: 'put', kind: 'ps1', name: 'Huge.iso', size: 2 * 1024 * MB}).then(() => { throw new Error('accepted'); },
            e => assert.ok(/Unsupported size/.test(e.message)));

        // A phone upload through the controller server lands in the service's folder.
        const phone = new ControllerServer(data, {}, quiet, {port: 0, netStatusPort: 0, library});
        const nds = iso(700);
        let res = await phoneUpload(phone, 'ps1', 'Phone Disc.iso', nds, false);
        assert.strictEqual(res.status, 201, String(res.body));
        assert.ok(fs.readFileSync(path.join(root, 'roms', 'ps1', 'Phone Disc.iso')).equals(nds));
        res = await phoneUpload(phone, 'ps1', 'Phone Disc.iso', nds, false);
        assert.strictEqual(res.status, 409, 'already there');
        const listed = JSON.parse(phone.catalog ? JSON.stringify(phone.catalog()) : '{}');
        if (listed.games) assert.deepStrictEqual(listed.games.ps1.map(g => g.name), ['Big Disc.iso', 'Phone Disc.iso']);

        // Deleting a stored game: hidden at once, deleted by the service.
        assert.strictEqual(library.remove('ps1', 'Phone Disc.iso'), true);
        assert.deepStrictEqual(library.list('ps1').map(g => g.name), ['Big Disc.iso'], 'hidden at once');
        await wait(80);
        assert.ok(!fs.existsSync(path.join(root, 'roms', 'ps1', 'Phone Disc.iso')), 'deleted by the service');
        assert.strictEqual(library.remove('ps1', 'Phone Disc.iso'), false);

        // A copy in the app's own folder wins over the stored one, and nothing breaks without the service.
        fs.mkdirSync(path.join(data, 'roms')); fs.mkdirSync(path.join(data, 'roms', 'ps1'));
        fs.writeFileSync(path.join(data, 'roms', 'ps1', 'Big Disc.iso'), iso(40));
        games = library.list('ps1');
        assert.deepStrictEqual(games.map(g => [g.name, g.storage]), [['Big Disc.iso', false]], 'one entry, the app folder first');
        fs.unlinkSync(path.join(data, 'roms', 'ps1', 'Big Disc.iso'));
        const offline = new Library(data, {storage: new StorageClient({socket: path.join(tmp, 'none.sock'), root})});
        assert.ok(!offline.storageUp());
        assert.deepStrictEqual(offline.list('ps1').map(g => g.name), ['Big Disc.iso'], 'stored games stay playable');
        const local = offline.stageDisc('ps1', 'Small.iso', false, 40 * 2048);
        assert.ok(!local.storage, 'without the service uploads go to the app folder');
        local.discard();
        assert.throws(() => offline.remove('ps1', 'Big Disc.iso'), /not running/);
        const full = new ControllerServer(data, {}, quiet, {port: 0, netStatusPort: 0, library: offline});
        assert.ok(/install or update it in the MGU Store/.test(full.fullText()));
        assert.ok(!/MGU Store/.test(phone.fullText()), 'with the service no Store hint');
        assert.strictEqual(phone.catalog().storage, true);
        assert.strictEqual(full.catalog().storage, false, 'the phone page shows that the tool is missing');
        if (phone.close) phone.close();
        if (full.close) full.close();
    } finally {
        server.close();
    }
    console.log('ok: GameStation Game Storage: service, client, library and phone uploads outside the app quota');
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
