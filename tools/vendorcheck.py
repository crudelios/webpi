#!/usr/bin/env python3
"""vendorcheck.py — the three vendored libraries are the app's whole dependency list.

`static/vendor/` is the entire third-party surface of this app (AGENTS, "100 %
offline"), and it is served as it is: nothing rebuilds it, nothing fetches it. So the
one question worth asking automatically is "is what we ship still the artifact we
said we shipped?" — because a hand-edit to a minified vendor file is invisible in a
diff and un-auditable afterwards.

The manifest (tools/vendor.json) records, per file: the npm package and version, the
file inside the tarball it came from, the sha256 of the bytes we ship, the sha512 of
the tarball (npm's own `integrity` form), and the date that comparison was made.

  python3 tools/vendorcheck.py

Nothing here touches the network: it verifies our bytes against the record. Making a
new record is deliberately a human act — download, compare, write down what you
compared. That is the part worth keeping expensive.
"""
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HEAD = 700          # enough for the version banner of a minified build


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    try:
        manifest = json.loads((ROOT / 'tools' / 'vendor.json').read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        print(f'vendor.json unreadable: {exc}')
        return 1
    bad = 0
    total = 0
    for v in manifest['vendors']:
        f = ROOT / v['local']
        if not f.is_file():
            print(f'  FAIL {v["local"]}: em falta')
            bad += 1
            continue
        got = sha256(f)
        ok = got == v['sha256']
        total += f.stat().st_size
        note = ''
        if v.get('version_in_file'):
            head = f.read_bytes()[:HEAD].decode('utf-8', 'replace')
            if v['version'] not in head:
                ok = False
                note = f' · versão {v["version"]} não declarada no ficheiro'
        elif v['version'] not in f.read_bytes().decode('utf-8', 'replace'):
            note = ' · (sem versão no ficheiro: o hash é a única prova)'
        print(f'  {"ok  " if ok else "FAIL"} {v["package"]:10s} {v["version"]:8s} '
              f'{f.stat().st_size:7d} B  {got[:16]}…{note}')
        if not ok:
            print(f'       esperado {v["sha256"][:16]}…  (tarball {v["tarball_sha512"][:16]}…, '
                  f'verificado a {v["verified"]})')
            bad += 1
    print(f'{len(manifest["vendors"])} ficheiros, {total // 1024} KB · {bad} problema(s)')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
