'use strict';
// Retro Cores 0.7.1: no core may import a symbol that the MGU's glibc 2.27 has only in librt (shm_open & co.).
// A newer build host binds those to libc.so.6, and the car's loader then refuses the core
// ("symbol shm_open version GLIBC_2.2.5 not defined in file libc.so.6", the DS core of 0.7.0).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '../native/gamestation-retro');

/** Undefined dynamic symbols of an ELF64 little-endian shared object: [name]. */
function imports(file) {
    const b = fs.readFileSync(file);
    assert.strictEqual(b.toString('latin1', 1, 4), 'ELF', file);
    const shoff = Number(b.readBigUInt64LE ? b.readBigUInt64LE(0x28) : b.readUInt32LE(0x28));
    const shentsize = b.readUInt16LE(0x3a), shnum = b.readUInt16LE(0x3c);
    const sections = [];
    for (let i = 0; i < shnum; i++) {
        const o = shoff + i * shentsize;
        sections.push({type: b.readUInt32LE(o + 4), offset: b.readUInt32LE(o + 0x18), size: b.readUInt32LE(o + 0x20),
            link: b.readUInt32LE(o + 0x28), entsize: b.readUInt32LE(o + 0x38)});
    }
    const dynsym = sections.find(s => s.type === 11);       // SHT_DYNSYM
    assert.ok(dynsym, 'dynamic symbols in ' + file);
    const strtab = sections[dynsym.link], out = [];
    for (let o = dynsym.offset; o < dynsym.offset + dynsym.size; o += dynsym.entsize) {
        const name = b.readUInt32LE(o), shndx = b.readUInt16LE(o + 6);
        if (!name || shndx !== 0) continue;
        const start = strtab.offset + name;
        out.push(b.toString('latin1', start, b.indexOf(0, start)));
    }
    return out;
}

const cores = fs.readdirSync(DIR).filter(n => /\.so$/.test(n)).concat(['mgu-gamestation-retro']);
assert.ok(cores.indexOf('nds.so') >= 0 && cores.length > 15);
const bad = [];
cores.forEach(name => {
    const list = imports(path.join(DIR, name));
    assert.ok(list.length > 10, name + ' has imports');
    list.filter(s => /^(shm_open|shm_unlink|mq_\w+|aio_\w+|timer_\w+)$/.test(s)).forEach(s => bad.push(name + ': ' + s));
});
assert.deepStrictEqual(bad, [], 'symbols that glibc 2.27 has only in librt');
const component = JSON.parse(fs.readFileSync(path.join(DIR, 'component.json'), 'utf8'));
assert.strictEqual(component.version, '0.7.1');
console.log('ok: Retro Cores 0.7.1: no core imports librt-only symbols (' + cores.length + ' binaries)');
