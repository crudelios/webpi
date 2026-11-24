#!/usr/bin/env node
/* Dev-only helper: keep the dictionaries honest.

   node tools/check_i18n.mjs

   Evaluates the I18N literal out of static/app.js (offline, no deps) and
   reports keys missing from either side, keys nobody asks for, and
   {placeholder} mismatches — the classic break when a language is added or a
   string is reworded. Exits non-zero so it can gate a commit.
*/
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../static/app.js", import.meta.url), "utf8");
const start = src.indexOf("const I18N = {");
if (start < 0) { console.error("I18N literal not found in static/app.js"); process.exit(2); }
// take the literal up to the line that closes it ("};" at column 0)
const end = src.indexOf("\n};", start);
const body = src.slice(start + "const ".length, end + 2);
let I18N;
try { I18N = new Function("return " + body)(); }
catch (e) { console.error("could not evaluate the I18N literal:", e.message); process.exit(2); }

const langs = Object.keys(I18N);
const keys = Object.fromEntries(langs.map(l => [l, Object.keys(I18N[l])]));
// the T() fallback chain is: current language -> pt -> the key itself, so a
// key missing from `pt` shows English text in Portuguese. English is the
// default and must be the complete one.
const reference = langs.includes("en") ? "en" : langs[0];
let bad = 0;

const braces = (l, k) => new Set((String(I18N[l][k]).match(/\{[a-z_]+\}/g) || []));
for (const l of langs) {
  const missing = keys[reference].filter(k => !keys[l].includes(k));
  const extra = keys[l].filter(k => !keys[reference].includes(k));
  if (missing.length) { bad = 1; console.log(`${l}: MISSING ${missing.length} key(s): ${missing.join(", ")}`); }
  if (extra.length) { bad = 1; console.log(`${l}: extra key(s) not in ${reference}: ${extra.join(", ")}`); }
  for (const k of keys[l]) {
    if (!keys[reference].includes(k)) continue;
    const norm = (set) => [...set].map(x => x.slice(1, -1)).sort().join(", ");
    const a = norm(braces(reference, k)), b = norm(braces(l, k));
    if (a !== b) { bad = 1; console.log(`${l}.${k}: placeholders [${b}] vs ${reference} [${a}]`); }
  }
  // PL() needs both a _s and a _p form for every countable noun it is used with
  const bases = new Set(keys[l].filter(k => k.endsWith("_s") || k.endsWith("_p")).map(k => k.slice(0, -2)));
  for (const b of bases) for (const suf of ["_s", "_p"])
    if (!keys[l].includes(b + suf)) { bad = 1; console.log(`${l}: PL('${b}') needs ${b}${suf}`); }
}

// keys that no T()/PL()/data-i18n asks for anywhere (dead, or a typo on one
// side). Text lives in app.js AND index.html; keys can also be composed
// ('del_err_' + code), so a mentioned literal ending in `_` counts as a prefix.
const files = ["../static/app.js", "../static/index.html"].map(u =>
  readFileSync(new URL(u, import.meta.url), "utf8"));
const mentioned = new Set();
for (const src of files) for (const m of src.matchAll(/'([a-z0-9_]+)'/g)) mentioned.add(m[1]);
const prefixes = [...mentioned].filter(k => k.endsWith("_"));
const dataAttrs = new Set();
for (const src of files) for (const m of src.matchAll(/data-i18n(?:-ph|-tt)?="([a-z0-9_]+)"/g)) dataAttrs.add(m[1]);
const used = (k) => mentioned.has(k) || dataAttrs.has(k) || prefixes.some(p => k.startsWith(p));
for (const l of langs) {
  const dead = keys[l].filter(k => !used(k) && !used(k.slice(0, -2)));
  if (dead.length) console.log(`${l}: never referenced: ${dead.join(", ")}`);
}
console.log(bad ? "NOT OK" : `OK — ${langs.join(", ")}: ${keys[reference].length} keys each`);
process.exit(bad);
