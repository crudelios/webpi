#!/usr/bin/env node
// tools/markshot.mjs — the visual half of a marked bump, decided by pixels.
//
// markdiff.mjs compares the HTML the two builds emit; this compares what the READ-
// ER sees: the same markdown corpus, the app's REAL app.css and its real bubble
// markup (.msg / .md), rendered by the old build and by the new one, screenshotted
// at a fixed window. If the two PNGs are identical, the bump changed nothing a
// human could notice — and "nothing a human could notice" stops being an opinion.
//
//   node tools/markshot.mjs <old umd> <new umd>
import { readFileSync, writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const BROWSERS = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable',
  path.join(os.homedir(), '.cache/ms-playwright/chromium-1148/chrome-linux/chrome')];
let browser = null;
for (const b of BROWSERS) {
  try { execFileSync(b, ['--version'], { stdio: 'ignore' }); browser = b; break; } catch {}
}
if (!browser) { console.error('no headless chromium'); process.exit(1); }

const argv = process.argv.slice(2);
const SKIP = argv.includes('--skip') ? argv[argv.indexOf('--skip') + 1].split(',').map(Number) : [];
const [oldU, newU] = argv.filter(x => !x.startsWith('--') && !/^\d+(,\d+)*$/.test(x));
const css = readFileSync('static/app.css', 'utf8');
const purify = readFileSync('static/vendor/purify.min.js', 'utf8');
const corpus = [
  '# Título', 'text with **bold**, *em*, `code`, ~~strike~~', 'one\ntwo (breaks)',
  '- a\n- b\n  - nested', '- [x] done\n- [ ] todo',
  '| a | b |\n|:--|--:|\n| 1 | 2 |',
  '```js\nconst x = 1;\n```', '> quoted\n> ```js\ncode inside a quote\n```',
  '---', '[link](https://example.com "t")', 'auto https://example.com here',
  'escaped \\*not em\\* & < >', '&copy; — "quotes"', 'a<br>b',
].filter((_, i) => !SKIP.includes(i))
  .map(t => `<div class="msg asst"><div class="md">${t.replace(/[&<>]/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</div></div>`);

function page(vendor) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
<script>${readFileSync(vendor, 'utf8')}</script><script>${purify}</script>
<main id="chat">${corpus.join('')}</main>
<script>
  for (const md of document.querySelectorAll('.md')) {
    const src = md.textContent;
    md.innerHTML = DOMPurify.sanitize(marked.parse(src));
  }
</script></body></html>`;
}

const W = 520, H = 1400;
for (const [tag, file] of [['old', oldU], ['new', newU]]) {
  writeFileSync(`/tmp/markshot-${tag}.html`, page(file));
  execFileSync(browser, ['--headless=new', '--no-sandbox', '--disable-gpu',
    `--window-size=${W},${H}`, `--screenshot=/tmp/markshot-${tag}.png`,
    `file:///tmp/markshot-${tag}.html`], { stdio: 'ignore' });
}
const a = readFileSync('/tmp/markshot-old.png'), b = readFileSync('/tmp/markshot-new.png');
// A guard that compares two BLANK pages is the vacuous kind AGENTS warns about, so
// the ink is counted and printed. (PNG decode by hand: the repo has no image deps.)
function ink(buf) {
  let i = 8, W = 0, H = 0, ct = 0, idat = Buffer.alloc(0);
  while (i < buf.length) {
    const ln = buf.readUInt32BE(i), typ = buf.toString('ascii', i + 4, i + 8), data = buf.subarray(i + 8, i + 8 + ln);
    if (typ === 'IHDR') { W = data.readUInt32BE(0); H = data.readUInt32BE(4); ct = data[9]; }
    else if (typ === 'IDAT') idat = Buffer.concat([idat, data]);
    i += 12 + ln;
  }
  const raw = zlib.inflateSync(idat), bpp = ct === 6 ? 4 : 3, st = W * bpp;
  const rows = new Set(); let dark = 0;
  let prev = Buffer.alloc(st), pos = 0;
  for (let y = 0; y < H; y++) {
    const f = raw[pos], line = Buffer.from(raw.subarray(pos + 1, pos + 1 + st)); pos += 1 + st;
    for (let x = 0; x < st; x++) {
      const A = x >= bpp ? line[x - bpp] : 0, B = prev[x], C = x >= bpp ? prev[x - bpp] : 0;
      if (f === 1) line[x] = (line[x] + A) & 255;
      else if (f === 2) line[x] = (line[x] + B) & 255;
      else if (f === 3) line[x] = (line[x] + ((A + B) >> 1)) & 255;
      else if (f === 4) { const p = A + B - C, pa = Math.abs(p - A), pb = Math.abs(p - B), pc = Math.abs(p - C);
        line[x] = (line[x] + (pa <= pb && pa <= pc ? A : pb <= pc ? B : C)) & 255; }
      for (let c = 0; c < bpp; c++) if (line[x - x % bpp + c] < 200) { dark++; break; }
    }
    rows.add(line.toString('latin1')); prev = line;
  }
  return { dark, distinctRows: rows.size, W, H };
}
const ia = ink(a), ib = ink(b);
console.log(` tinta: old ${ia.dark} px escuros, ${ia.distinctRows} linhas distintas · new ${ib.dark}, ${ib.distinctRows}`
  + ` (janela ${ia.W}x${ia.H})`);
if (ia.dark < 500 || ia.distinctRows < 20) {
  console.log('  a página está essencialmente VAZIA — comparar pixels não prova nada');
  process.exit(1);
}
console.log(`páginas: ${(a.length / 1024).toFixed(1)} KB / ${(b.length / 1024).toFixed(1)} KB`);
console.log(a.equals(b)
  ? 'PIXELS IDÊNTICOS — o salto não muda nada do que o leitor vê'
  : 'os pixels diferem: precisar de olhar para /tmp/markshot-{old,new}.png');
