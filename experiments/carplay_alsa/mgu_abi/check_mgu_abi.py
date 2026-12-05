#!/usr/bin/env python3
"""Fail unless a shared object can load on the MGU's glibc 2.27.

glibc 2.27 keeps dlsym & co. in libdl.so.2 and the pthread functions in
libpthread.so.0. A reference recorded against libc.so.6 (what a current glibc
produces) makes ld.so abort with "symbol ... version GLIBC_2.2.5 not defined
in file libc.so.6". Checks:
  * every GLIBC_x version needed is <= 2.27
  * dl* symbols are bound to libdl.so.2, pthread_* to libpthread.so.0
"""
import re
import subprocess
import sys

def run(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True).stdout

def ver(v):
    return tuple(int(x) for x in v.split('_', 1)[1].split('.'))

def expected_owner(name):
    if name in ('dlsym', 'dlopen', 'dlclose', 'dlerror', 'dlvsym', 'dladdr'):
        return 'libdl.so.2'
    if name.startswith('pthread_'):
        return 'libpthread.so.0'
    return None

def main(path):
    owner_of_index, needs, cur = {}, {}, None
    for line in run('readelf', '-V', '-W', path).splitlines():
        m = re.search(r'File: (\S+)', line)
        if m:
            cur = m.group(1); needs.setdefault(cur, set()); continue
        m = re.search(r'Name: (\S+)\s+Flags: \S+\s+Version: (\d+)', line)
        if m and cur:
            owner_of_index[m.group(2)] = cur; needs[cur].add(m.group(1))
    errors = []
    for f, vs in needs.items():
        errors += ['%s needs %s' % (f, v) for v in vs if v.startswith('GLIBC_') and ver(v) > (2, 27)]
    for line in run('readelf', '--dyn-syms', '-W', path).splitlines():
        cols = line.split()
        if len(cols) >= 8 and cols[6] == 'UND' and '@' not in cols[7] and cols[4] != 'WEAK':
            errors.append('%s has no symbol version (link it against mgu_abi stubs)' % cols[7])
        m = re.search(r'\sUND\s+([A-Za-z0-9_]+)@(\S+) \((\d+)\)', line)
        if not m:
            continue
        name, idx = m.group(1), m.group(3)
        want = expected_owner(name)
        got = owner_of_index.get(idx)
        if want and got != want:
            errors.append('%s is bound to %s, needs %s' % (name, got, want))
    for f in sorted(needs):
        print('%s: %s' % (f, ' '.join(sorted(needs[f], key=ver))))
    if errors:
        print('\n'.join('ERROR: ' + e for e in errors))
        return 1
    print('OK: loadable on glibc 2.27')
    return 0

if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
