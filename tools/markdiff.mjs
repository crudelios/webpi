#!/usr/bin/env node
// tools/markdiff.mjs — what a marked bump actually changes on screen.
//
// The app renders pi's markdown with `marked.parse()` and then sanitizes with
// DOMPurify (static/app.js, renderMessage). The CSS and several harness guards read
// the SHAPE of that HTML, so "just bump the version" is only safe once someone has
// looked at the shape. This renders one corpus through two builds and diffs it.
//
//   node tools/markdiff.mjs static/vendor/marked.umd.js /tmp/old/marked.min.js
//
// The corpus is what pi actually produces in this app — headings, tables, task
// lists, fenced code with a language, blockquotes, nested lists, single newlines
// (breaks: true is set in app.js), raw HTML inside the markdown, and the markdown
// characters that must never turn into markup.
import { readFileSync } from 'node:fs';

const [a, b] = process.argv.slice(2);
if (!a || !b) {
  console.error('usage: node tools/markdiff.mjs <new umd> <old umd>');
  process.exit(1);
}

function load(file) {
  const src = readFileSync(file, 'utf8');
  const mod = { exports: {} };
  new Function('module', 'exports', 'window', 'globalThis', src)(mod, mod.exports, {}, globalThis);
  const m = mod.exports.marked || mod.exports;
  m.setOptions({ breaks: true });        // exactly what app.js does
  return m;
}

const CORPUS = [
  // what pi produces in this app
  '# Título', '## Título dois', 'paragraph with **bold**, *em*, `code`, ~~strike~~',
  'line one\nline two (breaks:true)', 'hard break with two trailing spaces  \nafter',
  '- a\n- b\n  - nested\n1. one\n2. two', '- [ ] todo\n- [x] done',
  '3. starts at three', '\t- tab indented',
  '| a | b |\n|---|---|\n| 1 | 2 |',
  '| l | c | r |\n|:---|:-:|---:|\n| 1 | 2 | 3 |',        // alignment: attrs?
  '```js\nconst x = 1;\n```', '```\nno language\n```', '~~~\ntilde fence\n~~~',
  '> quoted\n> more\n>\n> para', '> q\n> ```js\ncode inside\n```',
  '---', '***', '___', 'setext\n======', 'setext2\n------',
  'text with <script>alert(1)</script> and <b>raw</b>', '<div class="x">\nhi\n</div>',
  '[link](https://example.com "title")', '![img](/static/icon-192.png)',
  'auto https://example.com link', 'autolink <https://example.com>', 'www.not-a-link.com',
  'ref [y][x] and [x]: /url "t"', 'escaped \\*not em\\* & entities &amp; < > &#x27;',
  '_under_score_ snake_case_words a_b_c', 'a<br>b', '<!-- html comment -->',
  'table-ish | pipes', '   four-space code\n\ttab code\n',
  'empty-ish: ', ' ', '#', '', '**a** *b* `c` ~~d~~', 'a | b\nc \\| d',
  '&copy; &#8212; "smart quotes" \'apos\'', '[q](/b "ti\'tle")',
  'x'.repeat(400), 'π acentuação — RTL: مرحبا', 'footnote-ish [^1]\n\n[^1]: note',
  'CRLF um\r\nCRLF dois\r\n', 'nested\n\n- level1\n  - level2\n    - level3\n',
  '1. ordered\n   > quote inside a list item\n2. next',
].map(x => String(x));


function renderOne(m, part) { return m.parse(String(part)); }

const parts = CORPUS.flat();
const A = load(a), B = load(b);
let changed = 0, blocks = 0;
for (let i = 0; i < parts.length; i++) {
  const ua = String(A.parse(String(parts[i]))).split('\n');
  const ub = String(B.parse(String(parts[i]))).split('\n');
  blocks++;
  if (ua.join('\n') === ub.join('\n')) continue;
  changed++;
  console.log(`\n--- bloco ${i}: ${JSON.stringify(String(parts[i]).slice(0, 70))}`);
  const n = Math.max(ua.length, ub.length);
  for (let k = 0; k < n; k++) {
    if (ua[k] !== ub[k]) console.log(`  - ${ua[k] ?? ''}\n  + ${ub[k] ?? ''}`);
  }
}
const tags = (s) => [...new Set(s.match(/<\/?[a-zA-Z][^>\s]*/g) || [])].sort();
const join = (m) => parts.map(p => m.parse(String(p))).join('\n');
const ta = new Set(tags(join(A))), tb = new Set(tags(join(B)));
console.log('\nmarcas só na primeira versão (precisa de CSS novo):');
console.log('  ', [...tb].filter(x => !ta.has(x)).join(' ') || '(nenhuma)');
console.log('marcas que desaparecem (CSS que as lê fica a procurar nada):');
console.log('  ', [...ta].filter(x => !tb.has(x)).join(' ') || '(nenhuma)');
console.log(`\n${changed} de ${blocks} blocos com HTML diferente`);
