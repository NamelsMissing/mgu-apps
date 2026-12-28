'use strict';
// Builds the Diag Link service (Go, Linux amd64) and records its checksums.
//   node tools/build_diag_link.js           build and update component.json
//   node tools/build_diag_link.js --check   only compare the committed files
// Go 1.24.7 reproduces the committed binary byte for byte.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const dir = path.join(__dirname, '..', 'native', 'diag-link');
const prebuilt = path.join(dir, 'prebuilt');
const manifest = path.join(prebuilt, 'component.json');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Hash over everything that ends up in the binary (line endings normalised, tests excluded). */
function sourceHash() {
    const hash = crypto.createHash('sha256');
    fs.readdirSync(dir).filter((name) => name === 'go.mod' || name.endsWith('.js') || (name.endsWith('.go') && !name.endsWith('_test.go'))).sort()
        .forEach((name) => hash.update(name + '\0' + fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n') + '\0'));
    return hash.digest('hex');
}
/** List of differences between component.json and the files beside it. */
function problems() {
    const component = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const out = component.files.filter((f) => sha256(fs.readFileSync(path.join(prebuilt, f.from || f.path))) !== f.sha256).map((f) => f.path + ': checksum differs');
    if (component.sourceSha256 !== sourceHash()) out.push('source changed since the last build');
    return out;
}
function build() {
    const env = Object.assign({}, process.env, { GOOS: 'linux', GOARCH: 'amd64', CGO_ENABLED: '0', GOTOOLCHAIN: 'local' });
    const r = spawnSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', path.join(prebuilt, 'diag-link'), '.'], { cwd: dir, env, stdio: 'inherit' });
    if (r.error) throw r.error;
    if (r.status !== 0) process.exit(r.status || 1);
    const component = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    component.files.forEach((f) => { f.sha256 = sha256(fs.readFileSync(path.join(prebuilt, f.from || f.path))); });
    component.sourceSha256 = sourceHash();
    fs.writeFileSync(manifest, JSON.stringify(component, null, 2) + '\n');
    console.log('Built Diag Link service ' + component.version);
}

if (require.main === module) {
    if (process.argv[2] === '--check') {
        const list = problems();
        if (list.length) { console.error(list.join('\n')); process.exit(1); }
        console.log('Diag Link service: binary, checksums and source match');
    } else build();
}
module.exports = { problems };
