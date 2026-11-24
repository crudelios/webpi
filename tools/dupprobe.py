#!/usr/bin/env python3
"""dupprobe.py — how much of app.js's narration is retyped from the docs.

    python3 tools/dupprobe.py            # the number, plus the worst blocks
    python3 tools/dupprobe.py --json     # machine-readable
    python3 tools/dupprobe.py --evidence # which PROOF (quotes, dates, numbers) in
                                         # those blocks has no twin in the docs

Why a tool and not an ad-hoc script: the number is quoted in docs/HISTORY.md
(266 -> 247 duplicated lines), so the probe has to stay runnable, and because I
wrote this measurement twice badly before — once rebuilding the docs' 7-gram set
inside the per-line loop, which with a 3 400-line HISTORY.md never finished (five
hours of CPU for a one-second job). The set is built ONCE here. Nothing else is
clever: two texts, a word normaliser, a 7-word window.

A duplicated line is not automatically wrong: a comment that states a rule and a
doc that states the same rule drift apart, which is why AGENTS.md wants the local
invariant plus a pointer here, and the *why* (dates, screenshots, measurements)
in HISTORY.md. This counts; it does not decide.
"""
import json
import re
import sys

APP = 'static/app.js'
DOCS = ['AGENTS.md', 'docs/HISTORY.md']
WORDS = 7            # a shared run this long is the same sentence, not the same word


def norm(s):
    return re.sub(r'[^a-z0-9 ]', ' ', s.lower())


def ngrams(text, n=WORDS):
    w = norm(text).split()
    return {' '.join(w[i:i + n]) for i in range(len(w) - n + 1)}


def comment_blocks(lines):
    out, cur = [], []
    for i, l in enumerate(lines):
        if l.strip().startswith('//'):
            cur.append((i + 1, l))
        elif cur:
            out.append(cur)
            cur = []
    if cur:
        out.append(cur)
    return out


def main():
    as_json = '--json' in sys.argv
    want_evidence = '--evidence' in sys.argv
    app = open(APP, encoding='utf-8').read()
    docs = ''.join(open(p, encoding='utf-8').read() for p in DOCS)
    docset = ngrams(docs)                    # ONCE — this is the whole performance story
    lines = app.split('\n')
    blocks = comment_blocks(lines)
    marked = [[(ln, l, bool(ngrams(l) & docset)) for ln, l in b] for b in blocks]
    dup = sum(1 for b in marked for _, _, d in b if d)
    worst = [b for b in marked if sum(1 for _, _, d in b if d) >= 2]

    if as_json:
        print(json.dumps({'lines_total': len(lines), 'comment_blocks': len(blocks),
                          'duplicated_lines': dup, 'blocks_with_2plus': len(worst)}))
        return 0

    print(f'{len(lines)} linhas · {len(blocks)} blocos de comentário · '
          f'{dup} linhas partilham ≥{WORDS} palavras com os docs · {len(worst)} blocos com ≥2')
    for b in sorted(worst, key=len, reverse=True):
        n = sum(1 for _, _, d in b if d)
        print(f'\n  {b[0][0]}-{b[-1][0]} ({len(b)} ln, {n} duplicadas)')
        for ln, l, d in b:
            if d:
                print(f'    {ln}: {l.strip()[:100]}')
    if want_evidence:
        hist = ''.join(open(p, encoding='utf-8').read() for p in ['docs/HISTORY.md'])
        nh = norm(hist)
        miss = []
        for b in worst:
            txt = '\n'.join(l for _, l, _ in b)
            ev = re.findall(r'«[^»]{6,140}»|\b\d{4}-\d\d-\d\d\b|measured[^.;]{0,80}|\b\d+(?:\.\d+)?\s?(?:px|ms|s\b|KB|vh|em)\b', txt)
            for e in ev:
                if norm(e) not in nh:
                    miss.append((b[0][0], e))
        print(f'\nprova sem equivalente em docs/HISTORY.md: {len(miss)}')
        for ln, e in miss[:40]:
            print(f'  {ln}: {e[:110]}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
