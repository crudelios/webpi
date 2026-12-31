#!/usr/bin/env node
/* Dev-only helper (NOT part of the runtime): drive the real UI in headless
 * Chromium and measure what the eye cannot judge — scroll pins, box heights,
 * where the reader ends up when content grows under them.
 *
 *   node tools/uitest.mjs [--scenario core|area|deep|all|<name>|<a+b>] [--shots] [--keep] [--port 8901]
 *   (no --scenario = core: the default is the behaviour tier, never the ~6 min suite)
 *
 * TIERS (see the verification budget in AGENTS.md — pick the cheapest tier the diff fits):
 *   core   the behaviour guards: order merge lazy resume reload resync compact tail net lang write bash shell named
 *   area   one region's geometry/gestures: sep pin nav side groups bulk composer drawer windows tables — run ONE, the one
 *          whose region is in the diff, never the tier, unless the region was rewritten
 *   deep   the slow fixtures and the push wiring: push real
 *   all    everything (~6 min) — only after a page-global or shared machinery changed
 *   <a+b>  exactly those scenarios (nav+side)
 * A scenario is a probe, not a ritual: words/colours/one size token need a syntax check and
 * an eyeball, not Chromium.
 *
 * It builds a throwaway sandbox (copies server.py + static/ into /tmp, points
 * pi_bin at tools/pi_idle.py), opens the page, then feeds the client's own
 * handlePiEvent() with synthetic pi events — deterministic, no model, no SSE
 * replay noise. Prints a table and (with --shots) writes /tmp/webpi-ui-*.png.
 * Needs node + a headless Chromium (the same one tools/make_icons.py uses).
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";


// --- paint check: decode a PNG strip and count bright (text) pixels ----------
// the bug class here is "painted outside the box", which no structural assertion
// sees: the overflow of a scroll container can escape its clip in Chromium.
import { inflateSync } from "node:zlib";
function pngDecode(buf) {
  let p = 8, w = 0, h = 0, ch = 0, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString("ascii", p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ch = data[9]; }
    else if (type === "IDAT") idat.push(data);
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  // colorType is NOT bytes-per-pixel: RGB=2 costs 3 channels, RGBA=6 costs 4.
  // Reading bpp = colorType silently mis-decoded every screenshot (the row
  // filters then smear the image and the bright-pixel counts are noise).
  const bpp = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[ch] || ch, stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0, b = y ? out[(y - 1) * stride + x] : 0,
            c = (x >= bpp && y) ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      out[y * stride + x] = v & 255;
    }
  }
  return { w, h, bpp, px: (x, y) => out[y * stride + x * bpp] };
}
async function brightPixelsBelow(rect) {
  const shot = await cdp("Page.captureScreenshot", { format: "png", clip: {
    x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height), scale: 1 } });
  const img = pngDecode(Buffer.from(shot.data, "base64"));
  let n = 0;
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (img.px(x, y) > 110) n++;
  return n;
}
const ROOT = path.resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const SCENARIO = arg("scenario", "core"), PORT = Number(arg("port", 8901));   // no args = the behaviour tier, never the whole suite

// --- scenario tiers --------------------------------------------------------
// One list per tier, so the triage table in AGENTS.md and the runner cannot drift apart.
// A scenario lives in exactly one tier: core = what pi does and what the reader ends up
// seeing, area = one region's geometry (run the one you touched), deep = slow/infra.
const TIERS = {
  core: ["order", "merge", "lazy", "resume", "reload", "resync", "compact", "tail",
         "net", "lang", "write", "bash", "shell", "named"],
  area: ["sep", "pin", "nav", "side", "groups", "bulk", "composer", "drawer", "windows",
         "tables", "sel", "favs"],
  deep: ["push", "real"],
};
const ALL_SCENARIOS = [...TIERS.core, ...TIERS.area, ...TIERS.deep];
const WANT = new Set(
  SCENARIO === "all" ? ALL_SCENARIOS
  : (TIERS[SCENARIO] ? TIERS[SCENARIO]
     // a tier name inside a `+` list expands to its members. It used to be kept as a
     // token that no scenario ever matches: `--scenario core+windows` silently ran ONE
     // scenario and looked like thirteen had passed (measured 2026-11-23, when the
     // core tier went missing from a verification I believed had run).
     : SCENARIO.split(/[+,\s]+/).filter(Boolean).flatMap(n => TIERS[n] || [n])));
const want = (n) => WANT.has(n);
{
  // a typo'd name silently runs NOTHING, which reads like «all good» — a name that is not
  // a tier and not a scenario is an error, never an empty run
  const known = new Set([...ALL_SCENARIOS, ...Object.keys(TIERS)]);
  const junk = SCENARIO !== "all" ? [...WANT].filter(n => !known.has(n)) : [];
  if (junk.length) {
    console.error(`unknown scenario(s): ${junk.join(" ")}\n  tiers: ${Object.keys(TIERS).join("|")} "all"\n  names: ${ALL_SCENARIOS.join(" ")}`);
    process.exit(1);
  }
}
const T0 = Date.now();

const FIX = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures_bash_calls.json"), "utf8"));
const SHOTS = argv.includes("--shots"), KEEP = argv.includes("--keep");
const TAIL = argv.includes("--tail");       // print the whole event log of the compat-tail probe
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable",
  path.join(os.homedir(), ".cache/ms-playwright/chromium-1148/chrome-linux/chrome")];
const browser = BROWSERS.find(b => (b.startsWith("/") ? true : spawnSync("which", [b]).status === 0));
if (!browser) { console.error("no headless chromium (same requirement as tools/make_icons.py)"); process.exit(1); }

// ---- sandbox ------------------------------------------------------------ //
const box = mkdtempSync("/tmp/webpi_uitest_");
cpSync(path.join(ROOT, "server.py"), path.join(box, "server.py"));
cpSync(path.join(ROOT, "static"), path.join(box, "static"), { recursive: true });
mkdirSync(path.join(box, "sessions")); mkdirSync(path.join(box, "proj"));
writeFileSync(path.join(box, "config.json"), JSON.stringify({
  host: "127.0.0.1", port: PORT, sessions_dir: path.join(box, "sessions"),
  // an explicit push block, even though push stays OFF here: with no block the
  // defaults put the endpoint store at ~/.config/webpi/push.json — the REAL one —
  // and the language probe below subscribes and unsubscribes through it. A test
  // must never touch the live store.
  push: { enabled: false, vapid_key: path.join(box, "vapid.pem") },
  pi_bin: path.join(ROOT, "tools", "pi_idle.py") }));
// a leftover sandbox from a crashed run holds the port; without this the run
// hangs silently for minutes (navigate to a dead server, no output at all)
if ((await fetch(`http://127.0.0.1:${PORT}/api/status`).catch(() => null))?.ok) {
  console.error(`port ${PORT} is already serving — a leftover sandbox from a crashed run? `
    + `pass --port <n>, or clear it with: kill $(pgrep -f 'webpi_uitest_[A-Z]') `
    + `(the [A-Z] keeps the pattern from matching the shell that runs it; never a bare pkill python — AGENTS)`);
  process.exit(1);
}
const server = spawn("python3", [path.join(box, "server.py")], { cwd: box, stdio: "ignore" });
let up = false;
for (let i = 0; i < 40; i++) { await sleep(250);
  const r = await fetch(`http://127.0.0.1:${PORT}/api/status`).catch(() => null);
  if (r?.ok) { up = true; break; } }
if (!up) { server.kill(); rmSync(box, { recursive: true, force: true });
  console.error(`the sandbox server never came up on ${PORT}`); process.exit(1); }

// ---- CDP (no driver library: node has fetch + WebSocket) ----------------- //
const chrome = spawn(browser, ["--headless=new", "--no-sandbox", "--disable-gpu",
  `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${box}/prof`, "--window-size=520,700", "about:blank"],
  { stdio: "ignore" });
// a scenario that throws must not leave the sandbox holding the port (that is
// how a later run ended up hanging with no output at all)
process.on("exit", () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} });
let target;
for (let i = 0; i < 60 && !target; i++) { await sleep(300);
  try { target = await (await fetch(`http://127.0.0.1:${PORT + 1}/json/new?about:blank`, { method: "PUT" })).json(); } catch {} }
if (!target) { console.error("chromium gave no CDP target"); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map();
ws.onmessage = (m) => { const o = JSON.parse(m.data); if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); } };
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, (o) => res(o.result ?? o)); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr, why) => {
  // WHY=true: an awaited expression that rejects asynchronously comes back with NO call
  // frames (CDP gives an empty stackTrace for a promise rejection), which left the
  // scenarios printing «Cannot read properties of null» with no place to look. Wrapping
  // keeps the stack of the code that actually threw.
  if (why) expr = `(async () => { try { return await (${expr}); } ` +
                  `catch (e) { return { __err: String((e && e.stack) || e).split('\\n').slice(0, 7).join(' | ') }; } })()`;
  const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    // the WHY, not just the what: an eval that throws in the page used to print one
    // line and no location, which turned a one-line typo into a full round of guessing
    const fr = (r.exceptionDetails.stackTrace?.callFrames || []).slice(0, 4)
      .map(f => `${f.functionName || '(anon)'}:${f.lineNumber + 1}`).join(' < ');
    console.log("PAGE-ERR", (r.exceptionDetails.exception?.description || "").slice(0, 200),
                fr ? "| pilha: " + fr : '');
    console.log("  expr:", expr.replace(/\s+/g, " ").slice(0, 700));
  }
  return r.result?.value; };
// a scenario may leave the page reloading (sessionReady() reloads on purpose):
// never evaluate against a page that is not there
async function pageReady(tag) {
  let good = 0;
  for (let i = 0; i < 40; i++) {
    // During a reload the app script may not have executed yet; reading its
    // top-level let bindings then is a loading state, not a page exception.
    const st = await ev(`(() => { try { return typeof chat + '|' + document.readyState + '|' + (streaming ? 'busy' : 'idle'); } catch { return 'loading'; } })()`);
    if (st === 'object|complete|idle') {           // a reload scheduled by an
      if (++good >= 3) return true;                // earlier scenario can still land
    } else { good = 0; if (i === 0) console.log(`  (${tag}: page not ready (${st}) — waiting for the reload to land)`); }
    await sleep(250);
  }
  return false;
}
await cdp("Page.enable");
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
await sleep(1600);
await ev(`document.getElementById('pathInput').value='${box}/proj'; document.getElementById('goBtn').click(); 1`);
await sleep(600);
await ev(`document.getElementById('newSessBtn').click(); 1`); await sleep(500);

const probe = `(() => { const c = document.getElementById('chat');
  const box = (s) => { const b = [...c.querySelectorAll(s)].pop(); if (!b) return null;
    return { h: Math.round(b.clientHeight), top: Math.round(b.scrollTop), sh: b.scrollHeight,
             stick: b.__stick, more: b.classList.contains('more') }; };
  return { gap: Math.round(c.scrollHeight - c.scrollTop - c.clientHeight), pageH: c.scrollHeight,
           targs: box('.targs'), tres: box('.tres') }; })()`;
const send = (e) => ev(`(handlePiEvent(${JSON.stringify(e)}), new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`);
const at = async (tag) => { const p = await ev(probe); console.log(`${tag.padEnd(26)} pageGap=${String(p.gap).padStart(5)} pageH=${String(p.pageH).padStart(5)} args=${JSON.stringify(p.targs)} res=${JSON.stringify(p.tres)}`); return p; };
const shot = async (name, clipSel) => { if (!SHOTS) return;
  // an optional element selector crops the shot (the header band is 40px of a 900px
  // page: uncropped, the one thing being judged is 4% of the pixels)
  let opt = { format: "png" };
  if (clipSel) {
    const r = await ev(`(() => { const b = document.querySelector('${clipSel}').getBoundingClientRect();
      return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }; })()`);
    opt = { format: "png", clip: Object.assign(r, { scale: 2 }) };
  }
  writeFileSync(`/tmp/webpi-ui-${name}.png`, Buffer.from((await cdp("Page.captureScreenshot", opt)).data, "base64"));
  console.log("  shot:", `/tmp/webpi-ui-${name}.png`); };

const text = (n) => { for (let i = 0; i < n; i++) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `resposta ${i} `.repeat(8) } }); };

await at("baseline");
text(12); await at("after long answer");

if (want("write")) {
  const file = Array.from({ length: 140 }, (_, i) => `def f${i}():\n    return ${i * 7}`).join("\n");
  const j = JSON.stringify({ path: "gen.py", content: file });
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", id: "w1", toolName: "write", contentIndex: 1 } });
  for (let i = 0; i < j.length; i += 200) await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", id: "w1", contentIndex: 1, delta: j.slice(i, i + 200) } });
  await at("write: args streamed");
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", id: "w1", contentIndex: 1, toolCall: { id: "w1", name: "write", arguments: { path: "gen.py", content: file } } } });
  await at("write: BODY SWAP");            // pageGap must stay 0
  await send({ type: "tool_execution_end", toolCallId: "w1", isError: false, durationMs: 320, result: { content: "wrote gen.py" } });
  await shot("write");
}

if (want("bash")) {
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", id: "b1", toolName: "bash", contentIndex: 2 } });
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", id: "b1", contentIndex: 2, toolCall: { id: "b1", name: "bash", arguments: { command: "make -j8" } } } });
  await send({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: {} });
  for (let i = 0; i < 60; i++)
    await send({ type: "tool_execution_update", toolCallId: "b1", partialResult: { content: [{ type: "text", text: Array.from({ length: i + 1 }, (_, k) => `gcc -c src/mod${k}.c -o build/mod${k}.o`).join("\n") }] } });
  await at("bash: streamed x60");           // page must stop growing, box follows
  await ev(`(() => { const b=[...document.querySelectorAll('.tres')].pop(); b.scrollTop -= 170; b.dispatchEvent(new Event('scroll')); })()`);
  await at("bash: reader holds the box");   // stick:false, pageGap unchanged
  await send({ type: "tool_execution_update", toolCallId: "b1", partialResult: { content: [{ type: "text", text: Array.from({ length: 80 }, (_, k) => `gcc -c src/mod${k}.c -o build/mod${k}.o`).join("\n") }] } });
  await at("bash: stream keeps going");
  await ev(`(() => { const c=document.getElementById('chat'); c.scrollTop -= 420; c.dispatchEvent(new Event('scroll')); })()`);
  await send({ type: "tool_execution_update", toolCallId: "b1", partialResult: { content: [{ type: "text", text: Array.from({ length: 95 }, (_, k) => `gcc -c src/mod${k}.c -o build/mod${k}.o`).join("\n") }] } });
  await at("bash: reader left the bottom"); // pageGap must stay wide (pin dropped)
  await shot("bash");
}

if (want("lang")) {
  // the picker is built from LANGS; a switch must re-translate the chrome and
  // everything baked at use time, and no raw key may ever reach the screen
  // the profile is per-run, so LANG starts at its default ('en') here
  const pick = await ev(`(() => { const s = document.getElementById('langSel');
    return [...s.options].map(o => o.value + '=' + o.textContent); })()`);
  const before = await ev(`(() => { const t = (s) => (document.querySelector(s) || {}).textContent;
    const tt = (s) => (document.querySelector(s) || {}).title;
    return { h2: t('aside h2'), rows: t('#sessionList'), ph: document.getElementById('input').placeholder,
             tt: tt('#closeMenu'), steer: T('who_user_steer'), dbg: LANG + '/' + (localStorage.getItem('webpi:lang') || '-') + '/' + document.getElementById('langSel').value + '/' + T('dir') }; })()`);
  // labels drawn INSIDE the chat must follow the switch too (the words pi wrote
  // never do): who, reasoning, the tool stat word, the compaction divider, the
  // busy line. Built with the real producers, not hand-written HTML.
  await ev(`(() => {
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear(); HIST_TOOLS = new Map();
    addMsgMd('user', T('who_user'), 'o texto que o utilizador escreveu', 'who_user');
    addThinkingMd('o pensamento do pi', null, null, null);
    const a = toolCard('bash', { command: 'ls' }, true, { key: 'running', tail: ' 3s' });
    const b = toolCard('read', { path: '/x' }, true, { key: 'tool_error', tail: ' · 8s' });
    addStatCount(b.querySelector('.tstat'), '·', '12', 'line', 12);
    const c = toolCard('write', { path: '/y' }, true, { key: 'interrupted' });
    c.dataset.interrupted = '1';
    const d = toolCard('resultado', null, false, null, 'lbl_result');
    chat.appendChild(compactCard({ tokensBefore: 123456, summary: 'resumo da compactacao' }));
    showBusy();
    return 1;
  })()`);
  await sleep(600);   // past the busy line's grace: the line is painted
  const readChat = `(() => {
    const t = (sel) => { const e = document.querySelector(sel); return e ? e.textContent.trim() : null; };
    return { who: t('.msg.user .who'), think: t('.msg.thinking summary .tlbl'),
             run: t('.msg.tool:nth-of-type(3) .tstat'), err: t('.msg.tool:nth-of-type(4) .tstat'),
             cut: t('.msg.tool:nth-of-type(5) .tstat'), orphan: t('.msg.tool:nth-of-type(6) summary b'),
             compact: t('.compactCard summary .tlbl'), tokens: t('.compactCard summary .cdet'),
             busy: t('.busy .bproc'),
             piWords: [t('.msg.user .md'), t('.msg.thinking .md'), t('.compactCard .md')] };
  })()`;
  const chatEn = await ev(readChat);
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'pt'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(300);
  const after = await ev(`(() => { const t = (s) => (document.querySelector(s) || {}).textContent;
    const tt = (s) => (document.querySelector(s) || {}).title;
    return { h2: t('aside h2'), rows: t('#sessionList'), ph: document.getElementById('input').placeholder,
             tt: tt('#closeMenu'), steer: T('who_user_steer'),
             leaks: [...document.querySelectorAll('[data-i18n]')].map(e => e.textContent.trim())
               .filter(x => /^[a-z0-9_]+$/.test(x)) }; })()`);
  const chatPt = await ev(readChat);
  const same = ["h2", "ph", "tt"].filter(k => before[k] === after[k]);
  // every label we drew changed, and nothing pi wrote moved
  const keys = ["who", "think", "run", "err", "cut", "orphan", "compact", "tokens", "busy"];
  const stale = keys.filter((k) => chatEn[k] === chatPt[k] || chatEn[k] == null);
  const moved = chatEn.piWords.filter((w, i) => w !== chatPt.piWords[i]);
  const linesOk = /12 lin/.test(chatPt.err) && /12 lin/.test(chatEn.err);
  // a raw i18n key on screen always keeps its underscore (who_user, lbl_result)
  const noRawKeys = keys.every((k) => chatPt[k] && !/_/.test(chatPt[k]));
  // the bubble header of a steered turn is chrome, not words pi wrote: it must
  // follow the language, and the English word must not survive in Portuguese
  const steerOk = before.steer !== after.steer && !/\bsteer\b/i.test(after.steer) && /\bsteer\b/i.test(before.steer);
  const ok = same.length === 0 && after.leaks.length === 0 && pick.length >= 2 && /^en\//.test(before.dbg) && steerOk;
  void chatEn;
  console.log(`language switch              picker=${JSON.stringify(pick)}`);
  console.log(`                             en=${JSON.stringify(before)}`);
  console.log(`                             pt=${JSON.stringify(after)}`);
  console.log(`                             steer label: ${JSON.stringify(before.steer)} → ${JSON.stringify(after.steer)}`);
  console.log(`  labels in the chat         en=${JSON.stringify(chatEn)}`);
  console.log(`                             pt=${JSON.stringify(chatPt)}`);
  console.log(`                             stale after the switch: ${JSON.stringify(stale)} (want []), pi's own words moved: ${JSON.stringify(moved)} (want []), «12 linhas» ${linesOk}, raw keys on screen ${!noRawKeys}`);
  console.log(`                             ${ok && stale.length === 0 && moved.length === 0 && linesOk && noRawKeys ? "labels changed (chat included), no raw key leaked, pi's words untouched" : "PROBLEM — check the switch handler"}`);
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'en'; s.dispatchEvent(new Event('change')); })()`);
}

if (want("compact")) {
  // The real button and the real pager, over a session tree with two
  // compactions, with the bridge stubbed (pi_idle answers nothing, and 4 MB of
  // entries over a real SSE adds nothing to what this checks).
  const cmp = `(async () => {
    const mk = (i, parent) => ({ type: 'message', id: 'e' + i, parentId: parent,
      message: { role: i % 3 === 0 ? 'user' : 'assistant',
        content: (i === 20
          ? [{ type: 'text', text: 'volta 20' }, { type: 'toolCall', id: 't9', name: 'bash', arguments: { command: 'ls' } }]
          : [{ type: 'text', text: 'volta ' + i }]),
        timestamp: Date.now() - (60 - i) * 6e5 } });
    const ent = []; let prev = null;
    for (let i = 0; i < 60; i++) {
      if (i === 12 || i === 42) { ent.push({ type: 'compaction', id: 'c' + i, parentId: prev,
        tokensBefore: 123456, summary: 'resumo antigo ' + i, firstKeptEntryId: 'e' + (i - 6) }); prev = 'c' + i; }
      ent.push(mk(i, prev)); prev = 'e' + i;
    }
    const realPost = window.postCommand;
    // The bridge is stubbed for every command this scenario sends, so no 15s
    // timeout warning ever lands mid-scenario. ST is mutable: it is how a
    // get_state answer can say "compacting" or "not compacting" on demand.
    const ST = { compact: false };
    const ANSWERS = {
      get_entries: () => ({ entries: ent, leafId: 'e59' }),
      get_messages: () => ({ messages: [] }),
      get_state: () => ({ model: { id: 'test', input: [] }, thinkingLevel: 'off',
                           isStreaming: false, isCompacting: ST.compact }),
      get_available_thinking_levels: () => ({ levels: ['off'] }),
      get_available_models: () => ({ models: [] }),
      get_commands: () => ({ commands: [] }),
      get_session_stats: () => ({ tokens: {}, contextUsage: {} }),
    };
    window.postCommand = (cmd, cb) => (ANSWERS[cmd.type])
      ? cb({ type: 'response', success: true, data: ANSWERS[cmd.type]() }) : realPost(cmd, cb);
    chat.innerHTML = '';
    // the live window OPENS with an orphan toolResult: its call (e5) lives in
    // the paged branch. That orphan card is the first element under the
    // marker — the landmark the pager used to insert against — and the dedup
    // removes it exactly when e5 is rendered: the landmark died mid-chunk,
    // the marker froze on «a carregar…» and the rest of the batch landed at
    // the END of the chat. Two reported symptoms, one cause.
    renderMessage({ role: 'toolResult', toolCallId: 't9', content: [{ type: 'text', text: 'saída do ls' }], timestamp: Date.now() });
    for (let i = 36; i < 60; i++) renderMessage(mk(i, null).message);
    // The NEWER compaction is never paged to: get_messages hands it over as a
    // compactionSummary message. If that role is dropped, half the compactions
    // in a session are invisible — which is what the user reported.
    renderMessage({ role: 'compactionSummary', summary: 'resumo vivo', tokensBefore: 246077, timestamp: Date.now() });
    setupFrontier(true);
    const live = chat.querySelector('.compactCard');
    const liveInfo = { present: !!live, text: live ? live.querySelector('summary').textContent.trim() : '' };
    chat.lastElementChild.__tail = true;   // nothing loaded may land after the newest bubble
    let tailIntact = false, t9summaries = [];
    const steps = [];
    for (let n = 0; n < 6; n++) {
      const m = chat.querySelector('.chatTop');
      if (!m || m.classList.contains('end')) break;
      m.click();
      await new Promise(r => setTimeout(r, 900));
      const m2 = chat.querySelector('.chatTop');
      steps.push({ kids: chat.childElementCount, markerFirst: chat.firstElementChild === m2,
        label: m2.textContent, end: m2.classList.contains('end'),
        cards: chat.querySelectorAll('.compactCard').length,
        oldestUnderMarker: (m2.nextElementSibling && (m2.nextElementSibling.textContent || '').slice(0, 12)) || '' });
    }
    tailIntact = chat.lastElementChild.__tail === true;   // checked NOW, before later phases add dividers
    t9summaries = [...chat.querySelectorAll('details')].map(d => (d.querySelector('summary') || {}).textContent || '');
    // A live compaction must mark itself where it happened, immediately — not
    // only after a reload. Two states: with a marker already at the top, and in
    // a session that had never been compacted (no marker at all).
    const cardsBefore = chat.querySelectorAll('.compactCard').length;
    handlePiEvent({ type: 'compaction_end', result: { summary: 'resumo ao vivo', firstKeptEntryId: 'e30',
      tokensBefore: 150000, estimatedTokensAfter: 30000 } });
    await new Promise(r => setTimeout(r, 200));
    const withMarker = { added: chat.querySelectorAll('.compactCard').length - cardsBefore,
      lastIsDivider: chat.lastElementChild.classList.contains('compactCard') };
    chat.innerHTML = ''; BRANCH = null; BRANCH_CUT = 0;
    if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
    handlePiEvent({ type: 'compaction_end', result: { summary: 'resumo', firstKeptEntryId: 'e1',
      tokensBefore: 90000, estimatedTokensAfter: 20000 } });
    await new Promise(r => setTimeout(r, 200));
    const fresh = { cards: chat.querySelectorAll('.compactCard').length,
      topMarker: !!chat.querySelector('.chatTop.end'),
      markerText: (chat.querySelector('.chatTop') || {}).textContent || '' };
    // the 🗜 lines must not litter the chat either: "running" stays while it runs,
    // the outcome line fades out after — and the compaction must OUTLIVE the
    // page that was open when it started (the reported bug: a reconnect wiped the
    // chat and the notice with it, while the server kept compacting).
    // A line whose fade has started is no longer a notice the reader can see, so
    // every count here ignores fading ones (fadeMsg removes the node ~0.7s later).
    const standing = () => [...chat.querySelectorAll('[data-kind=compact_running]')]
      .filter(e => !e.__gone).length;
    ST.compact = true;                                  // the server IS compacting
    handlePiEvent({ type: 'compaction_start', reason: 'threshold' });
    const running = standing();
    fullResync();                                       // the real reconnect path
    await new Promise(r => setTimeout(r, 900));         // wipe + redraw is a round trip
    const afterWipe = standing();
    const runLine = chat.querySelector('[data-kind=compact_running]');
    handlePiEvent({ type: 'compaction_end', result: { summary: 'resumo', tokensBefore: 100, estimatedTokensAfter: 50 } });
    const straightAway = runLine ? !!runLine.__gone : false;  // fade at its end
    ST.compact = false;
    await new Promise(r => setTimeout(r, 300));
    // a page that was never here: no event, only the state, must still say it
    compacting = false; compactNotice = null;
    for (const el of chat.querySelectorAll('[data-kind=compact_running]')) el.remove();
    ST.compact = true; refreshState();
    await new Promise(r => setTimeout(r, 400));
    const fromState = standing();
    const stateFull = (chat.querySelector('[data-kind=compact_running]:not([data-gone])') || {}).textContent || '';
    // the reason word belongs to the compaction that ended, so a state-raised
    // line must not carry it (a reason always sits in parentheses)
    const stateHasParens = stateFull.indexOf('(') !== -1;
    // and the mirror case: it finished while the window was closed
    ST.compact = false; refreshState();
    await new Promise(r => setTimeout(r, 400));
    const cleared = standing();
    await new Promise(r => setTimeout(r, 7000));   // the outcome line gets 6s to be read
    const leftover = [...chat.querySelectorAll('.msg.warn')].map(e => e.textContent.trim());
    window.postCommand = realPost;
    const t9cards = t9summaries.filter(x => /bash/.test(x)).length;
    return { liveInfo, steps, withMarker, fresh, notices: { running, straightAway, leftover,
             afterWipe, fromState, cleared, stateHasParens },
             tailIntact, t9cards, t9summaries }; })()`;
  const got = await ev(cmp) || {};
  const rows = got.steps || [];
  console.log("compaction pager");
  console.log("  the live compaction summary renders as a card: " +
    (got.liveInfo && got.liveInfo.present ? 'yes — "' + got.liveInfo.text + '"' : 'MISSING'));
  for (const r of rows) console.log(`  kids=${String(r.kids).padStart(4)} first=${r.markerFirst} cards=${r.cards} oldest="${r.oldestUnderMarker}"  ${r.end ? "[rótulo final] " : ""}${r.label}`);
  const ok = rows.length >= 2 && rows[rows.length - 1].end && rows.every(r => r.markerFirst)
    && got.liveInfo && got.liveInfo.present
    && rows[rows.length - 1].cards >= rows.length   // one card per compaction, not one in total
    && got.tailIntact === true && got.t9cards === 1;  // nothing stranded below, the pair merged
  const live = got.withMarker, fresh = got.fresh;
  console.log("  a live compaction marks itself at once: " +
    (live && live.added === 1 && live.lastIsDivider ? 'yes — divider appended at the cut' : 'MISSING') +
    "; in a never-compacted session the top marker appears: " +
    (fresh && fresh.topMarker ? '"' + fresh.markerText + '"' : 'MISSING'));
  const nn = got.notices || {};
  const ok3 = nn.running === 1 && nn.straightAway === true && nn.afterWipe === 1
    && nn.fromState === 1 && nn.cleared === 0 && nn.stateHasParens === false
    && Array.isArray(nn.leftover) && nn.leftover.length === 0;
  console.log(`  \u{1F5DC} lines: running ${nn.running} → still there after the reconnect wipe: ${nn.afterWipe}` +
    ` → raised by get_state alone: ${nn.fromState} (no stale reason word: ${nn.stateHasParens === false}) → gone when the state says so: ${nn.cleared}` +
    `; fade started at its end: ${nn.straightAway}; warn lines left after 7s: ${JSON.stringify(nn.leftover)} (want none)`);
  const ok2 = live && live.added === 1 && live.lastIsDivider && fresh && fresh.cards === 1 && fresh.topMarker;
  console.log(`  pager landmark died mid-chunk: nothing stranded under the newest bubble: ${got.tailIntact}, ` +
    `call+orphan became one card: ${got.t9cards === 1}, marker reached the final label: ${rows.length && rows[rows.length-1].end} (all want true)`);
  console.log(`  ${ok && ok2 && ok3 ? "OK — pager advances, every compaction leaves a card, the 🗜 notice outlives the page, notices fade (live ones too)"
    : "PROBLEM — pager, compaction cards or fading notices missing"}`);
}


if (want("tail")) {
  // the bubble at the bottom is the one the reader meets when they come back:
  // it must never be auto-collapsed, but everything behind it still closes
  const tail = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    chat.innerHTML = ''; liveAssistantEl = null; liveText = '';
    for (let i = 0; i < 6; i++) appendLive('parágrafo comprido '.repeat(30) + String.fromCharCode(10));
    await wait(120);
    const id = 't1';
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: id, toolName: 'bash', contentIndex: 1 } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: id, contentIndex: 1, toolCall: { id: id, name: 'bash', arguments: { command: 'sleep 5 && echo done' } } } });
    handlePiEvent({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: {} });
    await wait(80);
    const card = liveTools.get(id).el;
    chat.scrollTop = 0; chat.dispatchEvent(new Event('scroll'));   // the reader looks above
    handlePiEvent({ type: 'tool_execution_update', toolCallId: id, partialResult: { content: [{ type: 'text', text: 'a correr…' }] } });
    await wait(200);
    const r1 = { tail: chat.lastElementChild === card, offscreen: card.getBoundingClientRect().top > chat.getBoundingClientRect().bottom,
      openWhileTail: card.querySelector('details').open };
    handlePiEvent({ type: 'tool_execution_end', toolCallId: id, isError: false, durationMs: 5000, result: { content: [{ type: 'text', text: 'done' }] } });
    // a newer bubble lands after it (the next tool call of the same turn): the
    // card stops being the tail and, being off-screen, has to collapse again
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 't2', toolName: 'bash', contentIndex: 2 } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 't2', contentIndex: 2, toolCall: { id: 't2', name: 'bash', arguments: { command: 'sleep 3' } } } });
    await wait(260);
    const cr = chat.getBoundingClientRect(), kr = card.getBoundingClientRect(); void cr; void kr;
    const r2 = { tail: chat.lastElementChild === card, openAfterNewer: card.querySelector('details').open,
      dbg: { prevIsCard: true, cardTop: Math.round(kr.top), chatBottom: Math.round(cr.bottom),
             offscreen: kr.top > cr.bottom, stick: stickBottom, scrollTop: Math.round(chat.scrollTop),
             lastKind: chat.lastElementChild.className } };
    // the same for a reasoning bubble that ends while it is the tail
    document.getElementById('keepThink').checked = false;   // «mostrar sempre» OFF on purpose
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 9 } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 9, delta: 'a pensar nisto. ' } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 9, content: 'a pensar nisto.' } });
    await wait(120);
    const think = [...chat.querySelectorAll('.msg.thinking')].pop();
    document.getElementById('keepThink').checked = false;
    const rThink = { tail: chat.lastElementChild === think, keepOption: document.getElementById('keepThink').checked,
      open: think.querySelector('details').open, last: chat.lastElementChild.className };
    const other = toolCard('bash', { command: 'outra' }, true, '✓ 1s');
    closeAllTools();
    await wait(120);
    const r3 = { olderCardsClosed: [...chat.querySelectorAll('.msg.tool details')].filter(d => !d.open).length,
      totalCards: chat.querySelectorAll('.msg.tool').length };
    return { r1, r2, rThink, r3 }; })()`;
  const t = await ev(tail) || {};
  const ok = t.r1 && t.r1.offscreen && t.r1.openWhileTail && t.r2 && !t.r2.tail && !t.r2.openAfterNewer
    && t.rThink && t.rThink.tail && !t.rThink.keepOption && t.rThink.open;
  console.log("tail bubble");
  console.log(`  running tool, off-screen while it is the tail  → open=${t.r1 && t.r1.openWhileTail} (want true)`);
  console.log(`  once a newer bubble lands after it            → open=${t.r2 && t.r2.openAfterNewer} (want false)`);
  console.log(`  reasoning bubble ending while it is the tail  → open=${t.rThink && t.rThink.open} (want true; keep-always off=${t.rThink && !t.rThink.keepOption}, tail=${t.rThink && t.rThink.tail}, last=${t.rThink && t.rThink.last})`);
  console.log(`  at turn end: ${t.r3 ? t.r3.olderCardsClosed + ' of ' + t.r3.totalCards + ' cards closed' : 'n/a'}`);
  console.log(`  ${ok ? "OK — the tail is spared, the rest still collapses" : "PROBLEM — tail rule broken"}`);
}

if (want("resume")) {
  // The link died and came back while pi was working: fullResync() wipes the chat
  // and rebuilds it from the session file, where every card is born CLOSED and a
  // tool call with no recorded result reads as "interrupted". Two reported
  // symptoms: the bubble the reader actually meets at the bottom arrived shut,
  // and a bash that had been running for minutes said «Interrompido» while its
  // output kept flowing into a SECOND card born under it. The bridge is stubbed
  // (pi_idle has no history), which is also the only way to hand over a session
  // file where b1 has no toolResult yet.
  const res = await ev(`(async () => {
    const w = (ms) => new Promise(r => setTimeout(r, ms));
    document.getElementById('keepThink').checked = false;   // «mostrar sempre» OFF: the redraw rule must still open it
    // (1) the live turn as it was before the link died: a bash streaming output.
    // pi_idle never answers a prompt, so the base fixture above left a live assistant
    // bubble that never ended — this story starts clean or that bubble is re-anchored
    // after the history and the tool card stops being the tail (a first run did exactly
    // that and read as «the redraw shut the running card»).
    chat.innerHTML = '';
    liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; liveMsgEls = [];
    handlePiEvent({ type: 'agent_start' });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'b1', toolName: 'bash', contentIndex: 0 } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', id: 'b1', contentIndex: 0, delta: JSON.stringify({ command: 'make -j8' }) } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'b1', contentIndex: 0, toolCall: { id: 'b1', name: 'bash', arguments: { command: 'make -j8' } } } });
    handlePiEvent({ type: 'tool_execution_start', toolCallId: 'b1', toolName: 'bash', args: {} });
    for (let i = 1; i <= 4; i++)
      handlePiEvent({ type: 'tool_execution_update', toolCallId: 'b1', partialResult: { content: [{ type: 'text', text: 'gcc -c m' + i + '.c' }] } });
    await w(150);
    const liveOpen = chat.querySelector('.msg.tool details').open;
    // (2) pi's own history for that same turn: the call is there, its result is
    // NOT — and /api/session_times has no duration for it
    const MSGS = [
      { role: 'user', content: 'corre o build', timestamp: Date.now() - 9e5 },
      { role: 'assistant', timestamp: Date.now() - 8e5, content: [
        { type: 'thinking', thinking: 'vou correr o build.' },
        { type: 'text', text: 'a compilar.' },
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'make -j8' } }] }];
    const realPost = window.postCommand, realApi = window.api;
    const ANS = {
      get_messages: () => ({ messages: MSGS }),
      get_state: () => ({ model: { id: 'test', input: [] }, thinkingLevel: 'off',
                          isStreaming: true, isCompacting: false }),
      get_available_thinking_levels: () => ({ levels: ['off'] }),
      get_available_models: () => ({ models: [] }),
      get_commands: () => ({ commands: [] }),
      get_session_stats: () => ({ tokens: {}, contextUsage: {} }),
    };
    window.postCommand = (c, cb) => ANS[c.type] ? cb({ type: 'response', success: true, data: ANS[c.type]() }) : realPost(c, cb);
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })          // no toolResult for b1 in the file
      : realApi(p);
    fullResync('ligação perdida', 'resync_probe');
    await w(1500);                                        // the redraw + the get_state answer
    const cards = () => [...chat.querySelectorAll('.msg.tool')];
    const tail = () => cards()[cards().length - 1];
    const txt = (el) => { const b = el.querySelector('.tres'); return b ? (b.textContent || '').trim()
      : '<<sem .tres: lazy=' + (!!el.__lazy) + ' open=' + el.querySelector('details').open + ' tid=' + (el.__toolId || el.__tid || '?') + '>>'; };
    const snap = () => ({ cards: cards().length, open: tail() ? tail().querySelector('details').open : null,
      stat: tail() ? tail().querySelector('.tstat').textContent.trim() : '', cut: tail() ? tail().dataset.interrupted === '1' : null,
      out: tail() ? txt(tail()) : '', think: (() => { const d = chat.querySelector('.msg.thinking details'); return d ? d.open : null; })(),
      busy: !!streaming });
    const after = snap();
    // (3) the output keeps arriving: it must land in THAT card, not in a new one
    handlePiEvent({ type: 'tool_execution_update', toolCallId: 'b1',
      partialResult: { content: [{ type: 'text', text: 'gcc -c m1.c\\ngcc -c m2.c\\ngcc -c m3.c' }] } });
    await w(200);
    const mid = snap();
    // (4) the tool ends: the same card finishes the story and is still open
    handlePiEvent({ type: 'tool_execution_end', toolCallId: 'b1', isError: false, durationMs: 90000,
      result: { content: [{ type: 'text', text: 'built ok' }] } });
    await w(200);
    const fin = snap();
    // (5) the redraw-open rule measured in the window the reader really lands in:
    // every collapsible bubble that touches the visible band must come back OPEN,
    // the ones above it stay shut. The old walk went top-down, opened the first
    // card of the band, pushed the ones under it out of the band it was still
    // measuring and left them shut — that is exactly «uns no meio colapsados,
    // outros acima expandidos», so this is the guard for the reported bug.
    handlePiEvent({ type: 'agent_settled' });
    const HIST = [];
    for (let i = 0; i < 14; i++) {
      HIST.push({ role: 'user', content: 'pergunta ' + i, timestamp: Date.now() - (14 - i) * 6e4 });
      HIST.push({ role: 'assistant', timestamp: Date.now() - (14 - i) * 6e4, content: [
        { type: 'thinking', thinking: 'a pensar no assunto ' + i },
        { type: 'toolCall', id: 'h' + i, name: 'bash', arguments: { command: 'make -j8 t' + i } }] });
      HIST.push({ role: 'toolResult', toolCallId: 'h' + i, isError: false, timestamp: Date.now(),
        content: [{ type: 'text', text: Array.from({ length: 40 }, (_, k) => 'linha de saida ' + k).join('\\n') }] });
    }
    ANS.get_messages = () => ({ messages: HIST });
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: Array.from({ length: 14 }, (_, k) => ['h' + k, 3000]), tools: [] })
      : realApi(p);
    fullResync('a reinstalar a ligação', 'resync_band');
    await w(1500);
    const cr = chat.getBoundingClientRect();
    const all = [...chat.querySelectorAll('.msg.tool, .msg.thinking')].map(e => {
      const b = e.getBoundingClientRect();
      return { open: e.querySelector('details').open,
               inBand: b.bottom > cr.top + 1 && b.top < cr.bottom - 1 };
    });
    const band = { total: all.length,
      open: all.filter(x => x.open).length,
      visibleShut: all.filter(x => x.inBand && !x.open).length,
      shut: all.filter(x => !x.open).length,
      tailOpen: (all[all.length - 1] || {}).open === true };
    window.postCommand = realPost; window.api = realApi;
    return { liveOpen, after, mid, fin, band }; })()`, true);
  const run = (s) => /running|a executar/.test(s?.stat || "");
  const ok = res && res.liveOpen && res.after.cards === 1 && res.after.open && !res.after.cut
    && run(res.after) && res.after.busy && res.after.think === true
    && /m4/.test(res.after.out) && res.mid.cards === 1 && /m3/.test(res.mid.out)
    && res.fin.cards === 1 && res.fin.open && /✓/.test(res.fin.stat)
    // the band rule: nothing the reader can see is shut, the tail is open, and it
    // is a handful of bubbles, not the whole list (a 700px window with ~340px
    // cards opens 2-4; 14 bubbles are on screen-sized worth of history here)
    && res.band && res.band.total === 28 && res.band.visibleShut === 0 && res.band.tailOpen === true
    && res.band.open >= 2 && res.band.open <= 12 && res.band.shut >= 10;
  console.log("resume: a ligação caiu e voltou A MEIO de um tool");
  console.log(`  antes (live)              : card aberto=${res && res.liveOpen} (want true)`);
  console.log(`  após o redraw             : ${res && res.after.cards} card, aberto=${res && res.after.open}, interrompido=${res && res.after.cut}, stat=${JSON.stringify(res && res.after.stat)}, raciocínio aberto=${res && res.after.think}, a processar=${res && res.after.busy} (want 1/true/false/running/false…/true/true)`);
  console.log(`  output sobrevivido        : ${JSON.stringify(res && res.after.out)} (queria o que já estava no ecrã, não vazio)`);
  console.log(`  output que continua       : ${res && res.mid.cards} card, ${JSON.stringify(res && res.mid.out)} (want 1: cai no MESMO card)`);
  console.log(`  a tool termina            : ${res && res.fin.cards} card, aberto=${res && res.fin.open}, stat=${JSON.stringify(res && res.fin.stat)} (want 1/true/✓)`);
  console.log(`  redraw numa janela real   : ${res.band && res.band.total} bolhas dobráveis, ${res.band && res.band.open} abertas, ${res.band && res.band.shut} fechadas; dentro da banda visível e fechadas: ${res.band && res.band.visibleShut} (want 0 — «uns no meio colapsados» é isto), última aberta=${res.band && res.band.tailOpen}`);
  console.log(`  ${ok ? "OK — uma bolha, aberta, a executar (não interrompida)" : "PROBLEM — o redraw fechou a última bolha ou duplicou a tool em curso"}`);
}

if (want("reload")) {
  // Two regressions reported from the phone, ONE body: a refresh in the middle of
  // something alive. Measured against a real pi (a throwaway RPC probe polling
  // get_messages every 700ms through a whole turn): the message the turn is still
  // writing is NOT in get_messages — every answer during the turn ends with the
  // turn's USER message; the assistant one appears only at its message_end. So the
  // wipe-and-repaint stranded the partial bubble (the text kept arriving into a
  // detached node: «não aparece mais nada até à bolha seguinte»), and the 🗜 line —
  // raised before the render — ended up ABOVE the history («aparece no topo»).
  const rl = await ev(`(async () => {
    const HIST = [{ role: 'user', content: [{ type: 'text', text: 'faz qualquer coisa' }], timestamp: Date.now() }];
    const realPost = window.postCommand, realApi = window.api;
    const ANS = {
      get_messages: () => ({ messages: HIST }),
      get_state: () => ({ model: { id: 'test', input: [] }, thinkingLevel: 'off',
                          isStreaming: window.__st === true, isCompacting: window.__cp === true }),
      get_available_thinking_levels: () => ({ levels: ['off'] }),
      get_available_models: () => ({ models: [] }),
      get_commands: () => ({ commands: [] }),
      get_session_stats: () => ({ tokens: {}, contextUsage: {} }),
    };
    window.postCommand = (c, cb) => ANS[c.type]
      ? cb({ type: 'response', success: true, data: ANS[c.type]() }) : realPost(c, cb);
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] }) : Promise.resolve({});
    const E = (t, extra) => ({ type: 'message_update', assistantMessageEvent: Object.assign({ type: t }, extra) });
    const out = {};
    // 1) the SSE is up before get_messages answers: the deltas land on an undrawn chat
    chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; streaming = true; window.__st = true;
    compacting = false; compactNotice = null;
    // the base fixture above streamed a live bubble of its own: an old liveAssistantEl
    // would make these deltas append to a bubble that is not part of this story
    liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; liveTools.clear(); runningExec.clear();
    handlePiEvent(E('text_delta', { delta: 'a escrever ' }));
    handlePiEvent(E('text_delta', { delta: 'ainda ' }));
    out.parked = { kids: chat.children.length, born: !!liveAssistantEl,
                   attached: liveAssistantEl ? liveAssistantEl.isConnected : null };
    // 2) the history arrives: everything at once, in order, the live bubble LAST
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    const conv = () => [...chat.querySelectorAll('.msg')].filter(e => !e.dataset.kind);
    out.draw = { msgs: conv().map(c => c.className.replace('msg ', '').split(' ')[0]),
                 last: ((conv().pop().querySelector('.md') || {}).textContent || '').replace(/\\s+/g, ' ').trim(),
                 attached: liveAssistantEl ? liveAssistantEl.isConnected : null,
                 // the moment-lines (busy, 🗜, the fading notices) belong UNDER the
                 // messages — that is what toolWatcher/syncLiveTail call the tail
                 linesBelow: (() => { const kids = [...chat.children];
                   return kids.indexOf(conv().pop()) === kids.length - [...chat.querySelectorAll('.msg')].filter(e => !e.dataset.kind).length; })() };
    // 3) the stream goes on into the SAME bubble, not a new one
    handlePiEvent(E('text_delta', { delta: 'e continua.' }));
    await new Promise(r => setTimeout(r, 250));
    out.grew = { bubbles: chat.querySelectorAll('.msg.assistant').length,
                 txt: liveAssistantEl ? liveAssistantEl.querySelector('.md').textContent.replace(/\\s+/g, ' ').trim() : null };
    // 4) its message_end: one bubble, the words once
    handlePiEvent({ type: 'message_end', message: { role: 'assistant',
      content: [{ type: 'text', text: 'a escrever ainda e continua.' }],
      usage: { input: 10, output: 5, cacheRead: 0 }, timestamp: Date.now() } });
    await new Promise(r => setTimeout(r, 250));
    out.end = { bubbles: chat.querySelectorAll('.msg.assistant').length, parked: liveMsgEls.length,
                once: [...chat.querySelectorAll('.msg.assistant .md')].map(e => e.textContent).join('').split('a escrever').length - 1 };
    // 5) the 🗜 line raised while nothing is drawn (the boot case): not alone above
    //    the history, and UNDER it once the history exists
    window.__st = false; streaming = false; window.__cp = true; compacting = true;
    compactNotice = null; compactTxt = ''; chatDrawn = false; chat.innerHTML = '';
    syncCompactNotice();
    out.beforeDraw = { painted: !!document.querySelector('[data-kind=compact_running]') };
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    out.afterDraw = { lines: chat.querySelectorAll('[data-kind=compact_running]').length,
                      last: chat.lastElementChild === compactNotice,
                      order: [...chat.children].map(c => (c.className || c.tagName).replace('msg ', '').split(' ')[0].toLowerCase()) };
    // 5) a page that was NOT there for the first part of the answer: get_messages has no
    // such message yet (it only exists at message_end) and a new SSE link gets no ring
    // replay, so the fold the BRIDGE kept is what puts the already-written words back on
    // the screen — in pi's order, and the stream then continues into the restored bubble.
    chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; liveAssistantEl = null;
    liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; compactNotice = null; window.__st = true; window.__cp = false;
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })
      : (p.indexOf('/api/live_turn') === 0
         ? Promise.resolve({ open: true, startedAt: Date.now() - 40000, truncated: false, hasTools: false,
             parts: [{ idx: 0, kind: 'text', text: 'já dizia ', ended: false },
                     { idx: 1, kind: 'thinking', text: 'a pensar primeiro ', ended: true },
                     { idx: 2, kind: 'text', text: 'e continuava assim', ended: false }] })
         : Promise.resolve({}));
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    out.fold = { msgs: conv().map(c => c.className.replace('msg ', '').split(' ')[0]),
                 texts: [...chat.querySelectorAll('.msg.assistant .md')].map(e => (e.textContent || '').replace(/\\s+/g, ' ').trim()),
                 thinks: [...chat.querySelectorAll('.msg.thinking')].map(e => ((e.querySelector('.md') || {}).textContent || '').replace(/\\s+/g, ' ').trim()),
                 age: liveStartTs ? Math.round((Date.now() - liveStartTs) / 1000) : null, segs: liveSplit,
                 dur: (() => { const t = [...chat.querySelectorAll('.msg.thinking')].pop(); return t && t.__end; })() };
    handlePiEvent(E('text_delta', { delta: ' e agora o resto' }));
    await new Promise(r => setTimeout(r, 300));
    out.grew2 = { bubbles: chat.querySelectorAll('.msg.assistant').length,
                  last: (([...chat.querySelectorAll('.msg.assistant')].pop().querySelector('.md') || {}).textContent || '').replace(/\\s+/g, ' ').trim() };

    // (6) THE ORDER THAT HAPPENS IN THE APP: the SSE is back before the fold answer lands,
    // so this page already has a bubble with the TAIL. The answer must merge into that
    // bubble (glue the missing front on), not be thrown away — that discarded-guard is what
    // made the whole feature do nothing on a real reload («continua a não aparecer»).
    chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; liveAssistantEl = null;
    liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; compactNotice = null; window.__st = true; window.__cp = false;
    let foldAnswer = null;
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })
      : (p.indexOf('/api/live_turn') === 0
         ? new Promise((res) => { foldAnswer = res; })     // in flight while the deltas arrive
         : Promise.resolve({}));
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    handlePiEvent(E('text_delta', { delta: 'e acabou.', contentIndex: 0 }));   // the tail, live
    await new Promise(r => setTimeout(r, 200));
    if (foldAnswer) foldAnswer({ open: true, startedAt: Date.now() - 30000, truncated: false,
      hasTools: false, parts: [{ idx: 0, kind: 'text',
        text: 'tudo o que já ficara escrito ali. e acabou.', ended: false }] });
    await new Promise(r => setTimeout(r, 400));
    // NO regex literal and NO backtick in this comment: the whole snippet is a JS template
    // literal, so a backslash-s here arrives at the page as a bare letter s and the replace
    // then eats every letter s on the screen (the trap AGENTS warns about) — that is what
    // made this read like the APP was losing characters. Plain string methods only.
    const lastTxt = () => ((([...chat.querySelectorAll('.msg.assistant')].pop() || {})
      .querySelector('.md') || {}).textContent || '').split(String.fromCharCode(10)).join(' ').split(' ').filter(Boolean).join(' ');
    out.merged = { bubbles: chat.querySelectorAll('.msg.assistant').length, txt: lastTxt(), live: liveText };
    handlePiEvent(E('text_delta', { delta: ' E o resto.', contentIndex: 0 }));
    await new Promise(r => setTimeout(r, 300));
    out.merged2 = { bubbles: chat.querySelectorAll('.msg.assistant').length, txt: lastTxt() };

    // (7) THE CASE THE PHONE PHOTOGRAFED (12:46/12:47): the page JOINED a message that was
    // already in flight, so everything it holds of it is a TAIL that starts mid-sentence.
    // The message then ENDS: the file suddenly knows the front the stream never gave us, and
    // the bridge drops its fold at that same message_end. The quiet redraw must leave ONE
    // bubble with the whole text, not a bubble starting mid-sentence for the rest of the
    // session — which is what the photos showed (two segments of one message, each starting
    // somewhere in the middle).
    chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; liveAssistantEl = null;
    liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; compactNotice = null; liveJoinedMid = false;
    window.__st = true; window.__cp = false;
    const FULL = 'o começo que esta página nunca viu, mais a continuação do meio para a frente.';
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })
      : (p.indexOf('/api/live_turn') === 0 ? new Promise((res) => { foldAnswer = res; }) : Promise.resolve({}));
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    handlePiEvent(E('text_delta', { delta: 'continuação do meio para a frente.', contentIndex: 0 }));
    await new Promise(r => setTimeout(r, 200));
    // the hard one: there is NOTHING to merge — the message ended inside the gap, so the
    // bridge had already reset its fold when the answer was built. Everything this page has
    // is a tail, and the front exists only in the file.
    if (foldAnswer) foldAnswer({ open: true, startedAt: Date.now() - 20000, truncated: false,
      hasTools: false, parts: [] });
    await new Promise(r => setTimeout(r, 400));
    out.joined = { bubbles: chat.querySelectorAll('.msg.assistant').length, txt: lastTxt(), flag: liveJoinedMid };
    // the message is SEGMENTED (text → thinking → text), which is what makes the phone case
    // what it is: with more than one segment, message_end deliberately does NOT paste the
    // whole message text into the last bubble (that would duplicate the earlier ones), so
    // every segment keeps its own partial text and the front stays missing for ever
    handlePiEvent(E('thinking_start', { contentIndex: 1 }));
    handlePiEvent(E('thinking_delta', { contentIndex: 1, delta: 'a pensar nisto ' }));
    handlePiEvent(E('text_delta', { delta: 'e o fim.', contentIndex: 2 }));
    await new Promise(r => setTimeout(r, 250));
    const PARTS = [{ type: 'text', text: FULL }, { type: 'thinking', thinking: 'a pensar nisto ' },
                   { type: 'text', text: 'e o fim.' }];
    HIST.push({ role: 'assistant', timestamp: Date.now(), content: PARTS });
    handlePiEvent({ type: 'message_end', message: { role: 'assistant', content: PARTS } });
    await new Promise(r => setTimeout(r, 1400));
    out.afterEnd = { msgs: conv().map(c => c.className.replace('msg ', '').split(' ')[0]),
                     first: ((([...chat.querySelectorAll('.msg.assistant')][0] || {}).querySelector('.md') || {})
                       .textContent || '').split(String.fromCharCode(10)).join(' ').split(' ').filter(Boolean).join(' '),
                     vezes: ([...chat.querySelectorAll('.msg.assistant .md')]
                       .map((e) => e.textContent || '').join('').split('continuação').length - 1) };

    // let act (7)'s quiet redraw land before wiping: the two acts share the stubbed bridge,
    // and an in-flight get_messages answer would paint act (7)'s history into act (8)'s chat
    await new Promise((r) => setTimeout(r, 1600));
    // (8) THE PHOTOGRAPHED SHAPE, at last: this page joined a message that was already
    // past its first blocks, so the bubble it holds is a LATE block's tail while the bridge
    // carries the earlier ones. Patching block by block appended the earlier blocks at the
    // END of the chat, inverting the message — two bubbles of one message with a reasoning
    // bubble between them, each starting somewhere in the middle. The rebuild must put the
    // blocks back in pi's order, one bubble each, whole.
    chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; liveAssistantEl = null;
    liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; compactNotice = null; liveJoinedMid = false;
    window.__st = true; window.__cp = false;
    const B0 = 'o primeiro bloco desta mensagem, desde o principio.';
    const TH = 'o raciocinio inteiro desta mensagem.';
    const B2 = 'e aqui esta o ultimo bloco, com a frente que a pagina nunca viu.';
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })
      : (p.indexOf('/api/live_turn') === 0 ? new Promise((res) => { foldAnswer = res; }) : Promise.resolve({}));
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    // the page only ever saw the tail of the LAST block (it joined mid-message)
    // act (7)'s history is still in the same stubbed get_messages, so measure only the
    // bubbles THIS act created
    const seenBefore = new Set([...chat.querySelectorAll('.msg')]);
    const mine = () => conv().filter((e) => !seenBefore.has(e));
    handlePiEvent(E('text_delta', { delta: 'bloco, com a frente que a pagina nunca viu.', contentIndex: 2 }));
    await new Promise(r => setTimeout(r, 200));
    if (foldAnswer) foldAnswer({ open: true, startedAt: Date.now() - 30000, truncated: false, hasTools: false,
      parts: [{ idx: 0, kind: 'text', text: B0, ended: true },
              { idx: 1, kind: 'thinking', text: TH, ended: true },
              { idx: 2, kind: 'text', text: B2, ended: false }] });
    await new Promise(r => setTimeout(r, 500));
    const flat = (e) => (e.textContent || '').split(String.fromCharCode(10)).join(' ')
      .split(' ').filter(Boolean).join(' ');
    const allTxt = mine().filter((c) => c.classList.contains('assistant')).map((c) => flat(c.querySelector('.md') || c));
    const allThink = mine().filter((c) => c.classList.contains('thinking')).map((c) => flat(c.querySelector('.md') || c));
    out.order = { msgs: mine().map((c) => c.className.replace('msg ', '').split(' ')[0]),
                  texts: allTxt, thinks: allThink, segs: liveSplit, idxs: [liveAssistantEl && liveAssistantEl.__idx] };
    void B0; void TH; void B2;

    // (9) THE FOLD ARRIVES LATE (the same symptom, the other door): the page asked while the
    // turn was open, and the answer only lands AFTER pi finished that message — the link
    // died in that gap, so message_end was broadcast to nobody and the state poll has
    // already zeroed 'streaming'. The old code threw that answer away and returned, leaving
    // every bubble of a FINISHED message as live state for the rest of the session: no
    // message_end will ever clear 'turnThink', and the next redraw's walk puts those parts at
    // the END of the chat — under the answer, which is what the phone showed 2025-11-22.
    await new Promise((r) => setTimeout(r, 1600));
    chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; liveAssistantEl = null;
    liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0;
    liveThinking.clear(); turnThink = []; compactNotice = null; liveJoinedMid = false;
    window.__st = true; window.__cp = false;
    let foldAnswer2 = null;
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })
      : (p.indexOf('/api/live_turn') === 0 ? new Promise((res) => { foldAnswer2 = res; }) : Promise.resolve({}));
    sessionReady();
    await new Promise(r => setTimeout(r, 900));
    handlePiEvent(E('text_delta', { delta: 'a resposta inteira desta conversa. ', contentIndex: 0 }));
    handlePiEvent(E('thinking_start', { contentIndex: 1 }));
    handlePiEvent(E('thinking_delta', { contentIndex: 1, delta: 'a ponderar inteira. ' }));
    await new Promise(r => setTimeout(r, 300));
    const openTurn = { bubbles: chat.querySelectorAll('.msg.assistant').length,
                       think: liveThinking.size, turn: turnThink.length };
    window.__st = false; streaming = false;          // the turn settled inside the gap
    if (foldAnswer2) foldAnswer2({ open: false, parts: [], startedAt: Date.now() - 30000,
                                   truncated: false, hasTools: false });
    await new Promise(r => setTimeout(r, 500));
    const closedLate = { bubbles: chat.querySelectorAll('.msg.assistant').length,
      think: liveThinking.size, turn: turnThink.length,
      assistant: liveAssistantEl ? 'ainda viva' : 'null', parked: liveMsgEls.length };
    // the file now has that message; the redraw that follows must not walk a single finished
    // part back into the chat (a re-appended bubble is the only thing that carries __liveMsg)
    // pi's own order: the reasoning block first, then the answer (the file is what the
    // redraw paints, so the tail of the chat is what the file says it is)
    HIST.push({ role: 'assistant', timestamp: Date.now(), content: [
      { type: 'thinking', thinking: 'a ponderar inteira.' },
      { type: 'text', text: 'a resposta inteira desta conversa.' }] });
    fullResync();
    await new Promise(r => setTimeout(r, 1500));
    const lastMsg = [...chat.querySelectorAll('.msg')].pop();
    out.lateFold = { openTurn, closedLate,
      stray: [...chat.querySelectorAll('.msg')].filter((c) => c.__liveMsg).length,
      tail: lastMsg ? lastMsg.className.replace('msg ', '').split(' ')[0] : '',
      tailTxt: flat((lastMsg && (lastMsg.querySelector('.md') || lastMsg)) || {}),
      duration: (() => { const th = [...chat.querySelectorAll('.msg.thinking')].pop();
        return th && th.__k && th.__k.durationMs != null ? 'stamped' : 'no stamp'; })() };
    window.postCommand = realPost; window.api = realApi;
    return out; })()`);
  // (10) THE RACE THE REAL SESSION SHOWS. Measured 2026-11-23 against the REAL pi: a second
  // window of the real app, reloading while that pi is mid-message, asks the real bridge and
  // is answered «open=True parts=0» — webpi.log says that for 40 of its 49 live_turn lines.
  // Why: the bridge drops the fold at message_end, and redrawing a long chat (167 bubbles)
  // takes longer than the block takes to finish, so by the time the page asks there is
  // nothing left to give back. Two witnesses are left, and the client used to use neither:
  //   * pi's own wire: the block's text_end carries the AUTHORITATIVE content of the block —
  //     exactly what thinking_end has always done for reasoning, and what the bridge's own
  //     LiveFold does server-side. The client dropped text_end on the floor.
  //   * the page's own knowledge: a delta for a content block whose *_start never arrived
  //     means this page joined that block mid-way — no clock, no slack, no guess.
  const rl2 = await ev(`(async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const realPost = window.postCommand, realApi = window.api;
    const HISTZ = [{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() }];
    window.postCommand = (c, cb) => {
      const A = { get_messages: () => ({ messages: HISTZ }),
        get_state: () => ({ model: { id: 't', input: [] }, thinkingLevel: 'off',
                            isStreaming: true, isCompacting: false }),
        get_available_thinking_levels: () => ({ levels: ['off'] }),
        get_available_models: () => ({ models: [] }), get_commands: () => ({ commands: [] }),
        get_session_stats: () => ({ tokens: {}, contextUsage: {} }) };
      return A[c.type] ? cb({ type: 'response', success: true, data: A[c.type]() }) : realPost(c, cb);
    };
    // the bridge answers an OPEN turn with NOTHING in it — the fold is already gone
    window.api = (p) => p.indexOf('/api/session_times') === 0
      ? Promise.resolve({ times: [], tools: [] })
      : Promise.resolve({ open: true, parts: [], startedAt: null, truncated: false, hasTools: false });
    const E = (t, extra) => ({ type: 'message_update', assistantMessageEvent: Object.assign({ type: t }, extra) });
    const flat = (e) => ((e && e.textContent || '').split(String.fromCharCode(10)).join(' ')
      .split(' ').filter(Boolean).join(' '));
    const mine = () => [...chat.querySelectorAll('.msg.assistant')].filter((c) => !c.classList.contains('tool'));
    const reset = () => { chat.innerHTML = ''; chatDrawn = false; liveMsgEls = []; liveAssistantEl = null;
      liveText = ''; liveSplit = 0; lastLiveBubble = null; liveStartTs = 0; liveJoinedMid = false;
      liveThinking.clear(); turnThink = []; liveTools.clear(); runningExec.clear();
      streaming = true; window.__st = true; };
    const FRONT = 'o comeco que a pagina nunca viu';
    const out = {};

    // (10a) joined mid-BLOCK; the bridge has nothing; pi closes the block with text_end,
    //       then a tool call — which is what makes liveSplit > 0 and what stops message_end
    //       from pasting the whole message text into the last segment.
    reset();
    // the tail reaches the new page BEFORE its redraw asks (that is the real order: the SSE
    // is up long before get_messages, session_times and the repaint are done)
    handlePiEvent(E('text_delta', { delta: 'a parte final que a pagina viu. ', contentIndex: 0 }));
    sessionReady();
    await w(900);
    out.tail = flat((liveAssistantEl || lastLiveBubble || {}));
    handlePiEvent(E('text_end', { contentIndex: 0, content: FRONT + ', a parte final que a pagina viu.' }));
    await w(300);
    // MEASURED HERE, before message_end and before any redraw: the block is whole the
    // moment pi closes it. (An assertion placed after message_end cannot tell the
    // text_end repair from the quiet fullResync that the mid-block signal provokes — and
    // a guard that either fix satisfies guards nothing.)
    out.atEnd = flat(liveAssistantEl || lastLiveBubble || {});
    handlePiEvent(E('toolcall_start', { contentIndex: 1, id: 'r1', toolName: 'bash' }));
    handlePiEvent(E('toolcall_end', { contentIndex: 1, toolCall: { id: 'r1', name: 'bash', arguments: { command: 'ls' } } }));
    await w(300);
    out.segs = liveSplit;
    HISTZ.push({ role: 'assistant', timestamp: Date.now(),
      content: [{ type: 'text', text: FRONT + ', a parte final que a pagina viu.' }] });
    handlePiEvent({ type: 'message_end', message: { role: 'assistant', timestamp: Date.now(),
      content: [{ type: 'text', text: FRONT + ', a parte final que a pagina viu.' }] } });
    await w(1400);
    out.repaired = { txt: mine().map(flat), vezes: mine().map(flat).join(' ').split('o comeco').length - 1 };

    // (10b) joined mid-MESSAGE, one block whole: the block this page never saw is not on
    //       its wire any more and text_end cannot invent it. The page must know IT was the
    //       late one, with no clock and no slack: a delta for a block whose *_start never
    //       arrived says exactly that, and the file knows the rest from message_end on.
    reset();
    const FIRST = 'o primeiro bloco, que esta pagina nunca viu';
    handlePiEvent(E('text_delta', { delta: 'ultimo bloco, so a cauda. ', contentIndex: 2 }));
    sessionReady();
    await w(900);
    out.midFlag = liveJoinedMid;
    HISTZ.push({ role: 'assistant', timestamp: Date.now(), content: [
      { type: 'text', text: FIRST + '.' }, { type: 'text', text: 'ultimo bloco, so a cauda. ' }] });
    handlePiEvent({ type: 'message_end', message: { role: 'assistant', timestamp: Date.now(), content: [
      { type: 'text', text: FIRST + '.' }, { type: 'text', text: 'ultimo bloco, so a cauda. ' }] } });
    await w(1500);
    out.midEnd = { txt: mine().map(flat), tem: mine().map(flat).join(' ').indexOf(FIRST) >= 0 };
    window.postCommand = realPost; window.api = realApi;
    return out; })()`);

  const FULL_TXT = 'o começo que esta página nunca viu, mais a continuação do meio para a frente.';
  const B0_TXT = 'o primeiro bloco desta mensagem, desde o principio.';
  const TH_TXT = 'o raciocinio inteiro desta mensagem.';
  const B2_TXT = 'e aqui esta o ultimo bloco, com a frente que a pagina nunca viu.';
  const ok = rl && rl.parked && rl.parked.kids === 0 && rl.parked.born === true && rl.parked.attached === false
    && rl.draw.msgs.join(',') === 'user,assistant' && /a escrever ainda/.test(rl.draw.last)
    && rl.draw.attached === true && rl.draw.linesBelow === true
    && rl.grew.bubbles === 1 && rl.grew.txt === 'a escrever ainda e continua.'
    && rl.end.bubbles === 1 && rl.end.parked === 0 && rl.end.once === 1
    && rl.beforeDraw.painted === false
    && rl.afterDraw.lines === 1 && rl.afterDraw.last === true
    && rl.fold.msgs.join(',') === 'user,assistant,thinking,assistant'
    && rl.fold.texts.join('|') === 'já dizia|e continuava assim'
    && rl.fold.thinks.join('|') === 'a pensar primeiro'
    && rl.fold.age >= 39 && rl.fold.age <= 42 && rl.fold.dur === null
    // liveSplit counts CLOSURES, exactly as the live path leaves them for a message
    // shaped text → thinking → text (one close, then the new bubble starts on its own):
    // that is what tells message_end not to paste the whole message text into the last one
    && rl.fold.segs === 1
    && rl.grew2.bubbles === 2 && rl.grew2.last === 'e continuava assim e agora o resto'
    && rl.merged.bubbles === 1 && rl.merged.txt === 'tudo o que já ficara escrito ali. e acabou.'
    && rl.merged.live === rl.merged.txt
    && rl.merged2.bubbles === 1
    && rl.merged2.txt === 'tudo o que já ficara escrito ali. e acabou. E o resto.'
    && rl.joined.flag === true && rl.joined.bubbles === 1
    && rl.afterEnd.msgs.join(',') === 'user,assistant,thinking,assistant'
    && rl.afterEnd.first === FULL_TXT && rl.afterEnd.vezes === 1
    // act (8) measures only the bubbles it created (act (7)'s history is still in the
    // same stubbed get_messages), so its own set is the three blocks, no user row
    && rl.order.msgs.join(',') === 'assistant,thinking,assistant'
    && rl.order.texts.join('|') === [B0_TXT, B2_TXT].join('|')
    && rl.order.thinks.join('|') === TH_TXT && rl.order.idxs[0] === 2
    // act (9): the fold that lands after the turn closed closes the turn, it does not
    // replay it and it does not leave a finished message's parts as live state
    // counts are NOT asserted: this act shares the stubbed HIST with the acts before it, so
    // its session legitimately contains their bubbles too (the rule: measure what the act
    // caused — and here what it caused is the live state and the absence of strays)
    && rl.lateFold.openTurn.think === 1
    && rl.lateFold.closedLate.think === 0
    && rl.lateFold.closedLate.turn === 0 && rl.lateFold.closedLate.assistant === 'null'
    && rl.lateFold.closedLate.parked === 0
    && rl.lateFold.stray === 0 && rl.lateFold.tail === 'assistant'
    && /resposta inteira/.test(rl.lateFold.tailTxt)
    // act (10): a fold that answers nothing must still leave the block whole — repaired
    // from pi's own text_end, or redrawn from the file when the block was missed entirely
    && rl2 && /o comeco que a pagina nunca viu/.test((rl2.repaired.txt || []).join(' '))
    && rl2.tail.indexOf('o comeco') < 0 && /o comeco/.test(rl2.atEnd || '')
    && rl2.repaired.vezes === 1 && rl2.tail.indexOf('o comeco') < 0 && rl2.segs === 1
    && rl2.midFlag === true && rl2.midEnd.tem === true;
  console.log(`  fold tardio    : turno aberto ${JSON.stringify(rl && rl.lateFold && rl.lateFold.openTurn)} → resposta depois de acabar: ${JSON.stringify(rl && rl.lateFold && rl.lateFold.closedLate)}; redraw seguinte: bolhas re-anexadas ${rl && rl.lateFold && rl.lateFold.stray}, última=${rl && rl.lateFold && rl.lateFold.tail} ${JSON.stringify(rl && rl.lateFold && rl.lateFold.tailTxt)} (queria tudo fechado, 0 re-anexadas e a resposta inteira por último)`);
  console.log("refresh no meio de algo vivo: a bolha em curso e a linha «a compactar»");
  console.log(`  deltas antes do histórico : ${rl && rl.parked && rl.parked.kids} filhos no chat, bolha nascida=${rl && rl.parked && rl.parked.born}, anexada=${rl && rl.parked && rl.parked.attached} (queria 0/true/false — nasce estacionada)`);
  console.log(`  com o histórico           : ${rl && rl.draw && rl.draw.msgs && rl.draw.msgs.join(' → ')} — última=${JSON.stringify(rl && rl.draw && rl.draw.last)}, anexada=${rl && rl.draw && rl.draw.attached}, linhas de momento por baixo=${rl && rl.draw && rl.draw.linesBelow} (queria user → assistant, anexada, true)`);
  console.log(`  o texto continua          : ${rl && rl.grew && rl.grew.bubbles} bolha, ${JSON.stringify(rl && rl.grew && rl.grew.txt)} (queria 1 bolha, o texto todo)`);
  console.log(`  message_end               : ${rl && rl.end && rl.end.bubbles} bolhas, estacionadas=${rl && rl.end && rl.end.parked}, «a escrever» aparece ${rl && rl.end && rl.end.once}× (queria 1/0/1)`);
  console.log(`  «a compactar» antes       : pintada=${rl && rl.beforeDraw && rl.beforeDraw.painted} (queria false — nada sozinho acima do histórico)`);
  console.log(`  «a compactar» depois      : ${rl && rl.afterDraw && rl.afterDraw.lines} linha(s), é o último elemento=${rl && rl.afterDraw && rl.afterDraw.last}; ordem ${rl && rl.afterDraw && rl.afterDraw.order.join(' → ')} (queria 1/true, sistema por baixo)`);
  console.log(`  página aberta a meio      : ${rl && rl.fold && rl.fold.msgs && rl.fold.msgs.join(' → ')}; textos ${JSON.stringify(rl && rl.fold && rl.fold.texts)}; raciocínio ${JSON.stringify(rl && rl.fold && rl.fold.thinks)}; início há ${rl && rl.fold && rl.fold.age}s, segmentos=${rl && rl.fold && rl.fold.segs}, duração do raciocínio=${JSON.stringify(rl && rl.fold && rl.fold.dur)} (queria a ordem toda, 40s reais, 1 fecho — como o caminho vivo —, null: o fold sabe o texto, não a hora do fim)`);
  console.log(`  o stream continua nele    : ${rl && rl.grew2 && rl.grew2.bubbles} bolhas de texto, última ${JSON.stringify(rl && rl.grew2 && rl.grew2.last)} (queria 2 e o texto todo na mesma bolha)`);
  console.log(`  deltas ANTES da resposta  : ${rl && rl.merged && rl.merged.bubbles} bolha, ${JSON.stringify(rl && rl.merged && rl.merged.txt)} (queria UMA bolha com a frente colada: é esta a ordem real de um refresh)`);
  console.log(`  e o stream continua      : ${rl && rl.merged2 && rl.merged2.bubbles} bolha, ${JSON.stringify(rl && rl.merged2 && rl.merged2.txt)} (a mesma bolha, tudo uma vez)`);
  console.log(`  juntou-se a meio + fim : ${rl && rl.joined && rl.joined.bubbles} bolha, flag=${rl && rl.joined && rl.joined.flag}; após o message_end: ${rl && rl.afterEnd && rl.afterEnd.msgs && rl.afterEnd.msgs.join(' → ')} primeira ${JSON.stringify(rl && rl.afterEnd && rl.afterEnd.first)} «continuação» ${rl && rl.afterEnd && rl.afterEnd.vezes}× (queria 1 e o flag true; depois: user → assistant, texto inteiro, uma vez)`);
  console.log(`  reconstruir a ordem      : ${rl && rl.order && rl.order.msgs && rl.order.msgs.join(' → ')}; textos ${JSON.stringify(rl && rl.order && rl.order.texts)}; raciocínios ${JSON.stringify(rl && rl.order && rl.order.thinks)}; idx vivo=${JSON.stringify(rl && rl.order && rl.order.idxs)} (queria a ordem dos blocos, cada um inteiro)`);
  console.log(`  fold vazio (real)   : a página segurava ${JSON.stringify(rl2 && rl2.tail)} → no fecho do bloco ${JSON.stringify(rl2 && rl2.atEnd)} → no fim da mensagem ${JSON.stringify(rl2 && rl2.repaired.txt)} «o comeco» ${rl2 && rl2.repaired.vezes}× (segmentos ${rl2 && rl2.segs}); bloco todo perdido: flag=${rl2 && rl2.midFlag} → ${JSON.stringify(rl2 && rl2.midEnd.txt)} (queria o bloco inteiro reparado pelo text_end, uma vez, e o redraw quieto quando o bloco nunca foi visto)`);
  console.log(`  ${ok ? "OK — tudo ao mesmo tempo: a bolha em curso fica no fim e continua a encher, a compactação aparece por baixo do histórico" : "PROBLEM — algo aparece sozinho, ou a bolha em curso ficou para cima / perdeu texto"}`);
}

if (want("resync")) {
  // The link died mid-message and the redraw arrives AFTER pi finished that message: the
  // history now paints it, while this page still holds the bubbles it was writing (no
  // thinking_end, no message_end ever reached it). Re-anchoring those is how the same words
  // appear twice and how a «raciocínio» lands AFTER the final text — both reported from the
  // phone («meteste-me um raciocínio depois do texto final; um refresh resolveu»).
  // The text carries markdown ON PURPOSE: the history's bubble text is RENDERED markdown
  // while liveText holds pi's raw deltas, so a byte-compare between them is not a comparison.
  const rs = await ev(`(async () => {
    const w = (ms) => new Promise(r => setTimeout(r, ms));
    const realPost = window.postCommand, realApi = window.api;
    const mk = (msgs) => { window.postCommand = (c, cb) => {
      const A = { get_messages: () => ({ messages: msgs }),
        get_state: () => ({ model: { id: 't', input: [] }, thinkingLevel: 'off',
                             isStreaming: true, isCompacting: false }),
        get_available_thinking_levels: () => ({ levels: ['off'] }),
        get_available_models: () => ({ models: [] }), get_commands: () => ({ commands: [] }) };
      return A[c.type] ? cb({ type: 'response', success: true, data: A[c.type]() }) : realPost(c, cb); }; };
    document.getElementById('keepThink').checked = false;
    chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
    liveThinking.clear(); turnThink = []; liveMsgEls = []; streaming = true; compacting = false; compactNotice = null;
    const Q = () => [...chat.querySelectorAll('.msg')];
    const kind = (c) => c.className.replace('msg ', '').split(' ')[0];
    const E = (t, extra) => ({ type: 'message_update', assistantMessageEvent: Object.assign({ type: t }, extra) });
    // (1) the turn as this page saw it — text, then reasoning, then text again; the link dies
    mk([{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() }]);
    sessionReady(); await w(700);
    handlePiEvent(E('text_delta', { delta: 'a resposta **completa**. ' }));
    handlePiEvent(E('thinking_start', { contentIndex: 1 }));
    handlePiEvent(E('thinking_delta', { contentIndex: 1, delta: 'a ponderar longo ' }));
    handlePiEvent(E('text_delta', { delta: 'e **acabou**.' }));
    await w(250);
    const before = { order: Q().map(kind), n: Q().length };
    // (2) pi finished that message while the link was down: the redraw now carries it
    mk([{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() },
        { role: 'assistant', timestamp: Date.now(), content: [
          { type: 'text', text: 'a resposta **completa**.' },
          { type: 'thinking', thinking: 'a ponderar longo ' },
          { type: 'text', text: 'e **acabou**.' }] }]);
    fullResync('a reinstalar a ligação', 'resync_band');
    await w(1400);
    const after = { order: Q().map(kind), n: Q().length,
      lastIsThinking: /thinking/.test(Q().length ? Q()[Q().length - 1].className : ''),
      thinks: Q().filter(c => /thinking/.test(c.className)).length,
      palavras: [...chat.querySelectorAll('.msg.assistant .md')].map(e => (e.textContent || '')).join('').split('completa').length - 1,
      dupThink: Q().filter(c => /thinking/.test(c.className)).map(c => ((c.__lazy && c.__lazy.text) || (c.querySelector('.md') || {}).textContent || '').replace(/\\s+/g, ' ').trim()),
      live: { txt: liveText, thinking: liveThinking.size, segs: liveSplit } };
    // (3) the harder case: the link died MID-message, so what this page has is only a prefix
    // of what pi finally wrote. The history's bubble is longer, so an exact compare can never
    // see it — and the live bubble must still go (the words are on screen in the history).
    chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
    liveThinking.clear(); turnThink = []; liveMsgEls = [];
    mk([{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() }]);
    sessionReady(); await w(700);
    handlePiEvent(E('text_delta', { delta: 'vou reler o ficheiro e depois ' }));
    await w(200);
    mk([{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() },
        { role: 'assistant', timestamp: Date.now(), content: [
          { type: 'text', text: 'vou reler o ficheiro e depois mostro o diff completo.' }] }]);
    fullResync('a reinstalar a ligação', 'resync_band'); await w(1200);
    const prefix = { n: Q().length, words: [...chat.querySelectorAll('.msg.assistant .md')].map(e => e.textContent).join('').split('reler').length - 1 };
    // (4) the SAME machinery must refuse to drop a LIVE bubble: this turn's fragment is a
    // strict prefix of an older message's words, but too short to be evidence (below
    // PREFIX_FLOOR). Dropping it would take words off the screen while pi is writing them.
    // Lowering PREFIX_FLOOR to 4 turns this act red (2 bubbles instead of 3).
    chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
    liveThinking.clear(); turnThink = []; liveMsgEls = [];
    mk([{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() },
        { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a responder aos testes unitários, um a um.' }] }]);
    sessionReady(); await w(700);
    handlePiEvent(E('text_delta', { delta: 'a responder ' }));
    await w(200);
    mk([{ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() },
        { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a responder aos testes unitários, um a um.' }] }]);
    fullResync('a reinstalar a ligação', 'resync_band'); await w(1200);
    const kept = { n: Q().length, live: liveText, tail: Q().length ? Q()[Q().length - 1].className : '' };
    window.postCommand = realPost; window.api = realApi;
    return { before, after, prefix, kept }; })()`, true);
  // Acts (5)-(7) live in their OWN eval: the whole resync fixture in one script runs past
  // the CDP evaluate timeout and comes back null (which reads like «the app lost every
  // bubble», not like «the probe never answered»). One eval per act is also the honest
  // shape: an act that rewrites the stubbed get_messages must not leak into the next act.
  const rsDeep = await ev(`(async () => {
    const w = (ms) => new Promise(r => setTimeout(r, ms));
    const realPost = window.postCommand, realApi = window.api;
    const mk = (msgs) => { window.postCommand = (c, cb) => {
      const A = { get_messages: () => ({ messages: msgs }),
        get_state: () => ({ model: { id: 't', input: [] }, thinkingLevel: 'off',
                             isStreaming: true, isCompacting: false }),
        get_available_thinking_levels: () => ({ levels: ['off'] }),
        get_available_models: () => ({ models: [] }), get_commands: () => ({ commands: [] }) };
      return A[c.type] ? cb({ type: 'response', success: true, data: A[c.type]() }) : realPost(c, cb); }; };
    document.getElementById('keepThink').checked = false;
    const Q = () => [...chat.querySelectorAll('.msg')];
    const kind = (c) => c.className.replace('msg ', '').split(' ')[0];
    const E = (t, extra) => ({ type: 'message_update', assistantMessageEvent: Object.assign({ type: t }, extra) });
    // (5) THE PHONE (2025-11-22): the page froze mid-turn while a reasoning block was still
    // OPEN, the push announced the answer, and opening the page drew the file correctly and
    // then re-appended that open reasoning bubble AFTER the final answer. The history holds
    // that same reasoning, but DEEP in the turn (one message spread over text + reasoning + a
    // dozen tool cards), and the compare only looked at the LAST 12 children — so the file's
    // copy was invisible and the live bubble was treated as new. A long turn is the normal
    // shape of a turn, not a corner case.
    const T1 = 'as portas restantes sao estas, como ja te mencionei antes.';
    const R5 = ('Factos: badge-96 existe mas nao esta declarado no manifest, e isso e o que o sino significa. '
      + 'O manifest declara badge-128 e icon-192, mas o worker so os pede quando a ligacao existe, '
      + 'e por isso e que a campainha sem ligacao desenha o sino do sistema em vez da nossa cara.');
    const calls = (n) => { const c = []; for (let i = 0; i < n; i++) c.push({ type: 'toolCall', id: 'LT' + i, name: 'bash', arguments: { command: 'echo ' + i } }); return c; };
    const res = (n) => { const m = []; for (let i = 0; i < n; i++) m.push({ role: 'toolResult', toolCallId: 'LT' + i, isError: false, content: [{ type: 'text', text: 'saida ' + i }], timestamp: Date.now() }); return m; };
    const U = () => ({ role: 'user', content: [{ type: 'text', text: 'pergunta' }], timestamp: Date.now() });
    const LONG = () => [U(),
      { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: T1 }, { type: 'thinking', thinking: R5 }].concat(calls(18)) },
      { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a resposta FINAL desta conversa.' }] }].concat(res(18));
    // 'cut' is how much of the block had arrived before the renderer froze: R5.length means
    // the block was finished (only thinking_end was missing); a smaller number means the
    // freeze landed MID-block and this page holds a PREFIX of what the file holds whole.
    const freeze = async (cut) => {
      chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
      liveThinking.clear(); turnThink = []; liveMsgEls = [];
      mk([U()]); sessionReady(); await w(700);
      handlePiEvent(E('text_delta', { delta: T1 }));
      handlePiEvent(E('thinking_start', { contentIndex: 1 }));
      handlePiEvent(E('thinking_delta', { contentIndex: 1, delta: R5.slice(0, cut) }));
      await w(200);   // NO thinking_end, NO message_end: the renderer is frozen here
    };
    await freeze(R5.length);
    const frozen = { order: Q().map(kind), openThink: liveThinking.size };
    mk(LONG());
    fullResync('a restaurar a ligacao', 'resync_deep'); await w(1400);
    const deep = {
      n: Q().length, tail: kind(Q()[Q().length - 1]),
      tailTxt: ((Q()[Q().length - 1].querySelector('.md') || {}).textContent || '').trim(),
      thinks: Q().filter(c => /thinking/.test(c.className)).length,
      thinkPos: Q().findIndex(c => /thinking/.test(c.className)),
      deepPos: Q().length - 1 - Q().findIndex(c => /thinking/.test(c.className)),
      live: { thinking: liveThinking.size, txt: liveText, segs: liveSplit },
      stray: Q().filter(c => c.__liveMsg).length,
    };
    // (5b) the freeze landed MID-block: this page holds the first 130 characters of a block
    // the file holds whole, 19 bubbles higher. Exact-only would keep it and the stray bubble
    // is back one character later, so the deep tier allows a prefix from DEEP_FLOOR.
    await freeze(130);
    mk(LONG());
    fullResync('a restaurar a ligacao', 'resync_deep'); await w(1400);
    const deepCut = { thinks: Q().filter(c => /thinking/.test(c.className)).length,
      tail: kind(Q()[Q().length - 1]), stray: Q().filter(c => c.__liveMsg).length,
      live: liveThinking.size, n: Q().length };
    // (6) the deep tier may still NOT delete a live bubble on weak evidence: the same long
    // turn, but the live reasoning is a SHORT fragment that happens to equal a deep history
    // line exactly. Words stay on the screen (a stray duplicate is the lesser evil).
    await freeze(0);
    handlePiEvent(E('thinking_delta', { contentIndex: 1, delta: 'vou reler ' }));
    await w(200);
    liveThinking.forEach((e) => { e.text = 'vou reler '; });
    const SHORTLONG = [U(),
      { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: T1 }, { type: 'thinking', thinking: 'vou reler ' }].concat(calls(18)) },
      { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a resposta FINAL desta conversa.' }] }].concat(res(18));
    mk(SHORTLONG);
    fullResync('a restaurar a ligacao', 'resync_deep'); await w(1400);
    const deepShort = { thinks: Q().filter(c => /thinking/.test(c.className)).length,
      keptTxt: liveThinking.size, tailThink: /thinking/.test(Q()[Q().length - 1].className) };
    // (7) a live bubble NOTHING was ever written into must not be shown either: the page
    // joined a turn, startLive() made the bubble, no text ever landed in it, and the redraw
    // then painted the whole turn from the file — leaving an empty assistant bubble last is
    // a bubble of nothing hanging under the answer.
    chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
    liveThinking.clear(); turnThink = []; liveMsgEls = [];
    mk([U()]); sessionReady(); await w(700);
    startLive();                       // born empty: pi is thinking before its first word
    await w(120);
    mk(LONG());
    fullResync('a restaurar a ligacao', 'resync_deep'); await w(1400);
    const emptyb = { empties: [...chat.querySelectorAll('.msg.assistant')].filter(e => !(((e.querySelector('.md') || {}).textContent || '').trim())).length,
      tail: kind(Q()[Q().length - 1]),
      tailTxt: ((Q()[Q().length - 1].querySelector('.md') || {}).textContent || '').trim(),
      live: liveAssistantEl ? 'ainda vivo' : 'null', n: Q().length };
    window.postCommand = realPost; window.api = realApi;
    return { frozen, deep, deepCut, deepShort, emptyb }; })()`, true);
  const a = (rs && rs.after) || {};
  const dpl = (rsDeep && rsDeep.deep) || {}, dsh = (rsDeep && rsDeep.deepShort) || {};
  const dcut = (rsDeep && rsDeep.deepCut) || {};
  const ebd = (rsDeep && rsDeep.emptyb) || {}, frz = (rsDeep && rsDeep.frozen) || {};
  const ok = rs && a.n === 4 && a.order.join(',') === 'user,assistant,thinking,assistant'
    && a.lastIsThinking === false && a.thinks === 1 && a.palavras === 1
    && a.live.txt === '' && a.live.thinking === 0
    && rs.prefix && rs.prefix.n === 2 && rs.prefix.words === 1
    && rs.kept && rs.kept.n === 3 && rs.kept.live === 'a responder '
    // (5) the deep case: the file's reasoning sits 19 bubbles from the end and the live copy
    // must be dropped by the walk, not re-appended after the answer
    && dpl.thinks === 1 && dpl.tail === 'assistant' && (dpl.tailTxt || '').indexOf('FINAL') !== -1
    && dpl.stray === 0 && dpl.deepPos > 12 && dpl.live && dpl.live.thinking === 0
    // (5b) a mid-block freeze: the file holds the block whole, this page half of it
    && dcut.thinks === 1 && dcut.tail === 'assistant' && dcut.stray === 0 && dcut.live === 0
    // (6) a short live fragment is still KEPT, however deep its twin sits
    && dsh.thinks === 2 && dsh.keptTxt === 1
    // (7) no empty bubble of nothing hangs under the answer
    && ebd.empties === 0 && ebd.tail === 'assistant' && (ebd.tailTxt || '').indexOf('FINAL') !== -1
    && ebd.live === 'null';
  console.log("reconexão a meio de uma mensagem que pi entretanto acabou");
  console.log(`  antes (live)   : ${rs && rs.before && rs.before.order.join(' → ')} (${rs && rs.before && rs.before.n} bolhas; a link cai aqui, sem thinking_end nem message_end)`);
  console.log(`  após o redraw  : ${a.order && a.order.join(' → ')} (${a.n} bolhas; ${a.thinks} de raciocínio; «completa» aparece ${a.palavras}×; última é raciocínio=${a.lastIsThinking})`);
  console.log(`  raciocínios    : ${JSON.stringify(a.dupThink)}  estado vivo: ${JSON.stringify(a.live)} (queria 1 bolha de cada, palavras uma vez, vivo limpo)`);
  console.log(`  prefixo (morta a meio): ${rs && rs.prefix && rs.prefix.n} bolhas, «reler» aparece ${rs && rs.prefix && rs.prefix.words}× (queria 2 bolhas, uma vez — o histórico tem a palavra toda)`);
  console.log(`  fragmento vivo: ${rs && rs.kept && rs.kept.n} bolhas, vivo=${JSON.stringify(rs && rs.kept && rs.kept.live)} última=${JSON.stringify(rs && rs.kept && rs.kept.tail)} (queria 3 e o fragmento vivo intacto: é prefixo mas curto demais para apagar)`);
  const dp = dpl, ds = dsh, eb = ebd;
  if (rsDeep && rsDeep.__err) console.log(`  (a sondagem profunda rebentou na página: ${rsDeep.__err})`);
  if (!rsDeep) console.log('  (a sondagem profunda nao devolveu nada — o eval nao respondeu)');
  console.log(`  turno longo   : congelado com ${frz.openThink} raciocínio(s) aberto(s) (${(frz.order || []).join(' → ')}); após o redraw: ${dp.n} bolhas, última=${dp.tail} ${JSON.stringify(dp.tailTxt)}, raciocínios ${dp.thinks} a ${dp.deepPos} bolhas do fim, vivas re-anexadas ${dp.stray}, mapa vivo ${JSON.stringify(dp.live)} (queria 1 raciocínio, a última assistant com a FINAL, 0 re-anexadas)`);
  console.log(`  meio do bloco : ${dcut.n} bolhas, raciocínios ${dcut.thinks}, última=${dcut.tail}, re-anexadas ${dcut.stray}, mapa vivo ${dcut.live} (queria 1 raciocínio e 0 re-anexadas: o ficheiro tem o bloco inteiro, esta página só o começo)`);
  console.log(`  fundo curto   : raciocínios ${ds.thinks}, mapa vivo ${ds.keptTxt}, última é raciocínio=${ds.tailThink} (queria 2/1/true: evidência fraca não apaga palavras vivas)`);
  console.log(`  bolha vazia   : assistant vazias ${eb.empties}, última=${eb.tail} ${JSON.stringify(eb.tailTxt)}, liveAssistantEl=${eb.live} (queria 0 e a FINAL por último)`);
  console.log(`  ${ok ? "OK — o que o histórico já pinta não é re-anexado: nem palavras repetidas, nem raciocínio depois do texto final" : "PROBLEM — bolhas vivas de uma mensagem que o histórico já tem foram re-anexadas"}`);
}

if (want("lazy")) {
  // A collapsed history bubble shows nothing but its summary, so painting its
  // body is work nobody sees: for a 200-turn redraw the measured numbers were
  // 13.4s and 90% of the DOM text inside a CLOSED body. History cards now arrive
  // with their data and no body, and materialize() paints one on the first open —
  // once, and it is kept afterwards (closes come from the automatic machinery,
  // not from the reader losing interest).
  const lz = `(async () => {
    const w = (ms) => new Promise(r => setTimeout(r, ms));
    document.getElementById('keepThink').checked = false;
    const F = String.fromCharCode(96,96,96);
    const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\\n');
    const MSGS = [];
    for (let i = 0; i < 100; i++) {
      const kind = i % 5;
      const args = kind === 0 ? { command: 'make -j8 src/dir' + i + '.c' }                // bash
        : kind === 1 ? { path: 'src/mod' + i + '.py', edits: [{ oldText: lines(40, k => 'def old' + k + '(a):\\n    return a'),
                                                                newText: lines(40, k => 'def new' + k + '(a):\\n    return a + 1') }] }   // edit (the diff is the expensive body)
        : kind === 2 ? { path: 'src/w' + i + '.py', content: lines(80, k => 'w' + k + ' = ' + k) }                                              // write (the file body)
        : kind === 3 ? { pattern: 'TODO' }                                                                                                   // other tool (JSON args)
        : { command: 'ls' };                                                                                                                 // tiny bash
      MSGS.push({ role: 'user', content: 'pergunta ' + i, timestamp: Date.now() - (100 - i) * 6e4 });
      MSGS.push({ role: 'assistant', timestamp: Date.now() - (100 - i) * 6e4, usage: { input: 900, output: 120 }, content: [
        { type: 'thinking', thinking: lines(10, k => 'pensar ' + k + ' sobre o estado do repositório e o que fazer a seguir') },
        { type: 'text', text: 'resposta ' + i + ':\\n\\n' + lines(5, k => '- ponto ' + k) + '\\n\\n' + F + 'py\\nx = ' + i + '\\n' + F },
        { type: 'toolCall', id: 'L' + i, name: ['bash','edit','write','grep','bash'][kind], arguments: args }] });
      MSGS.push({ role: 'toolResult', toolCallId: 'L' + i, isError: false, timestamp: Date.now(),
        content: [{ type: 'text', text: kind === 1 ? 'edited' : kind === 2 ? 'wrote' : lines(kind === 0 ? 300 : 20, k => 'linha de saida ' + k) }] });
    }
    // the paint spy: materialize must run ONCE per card, however many times it opens
    const realApply = window.applyToolArgs, realHist = window.histResult, realMd = window.renderMd;
    let nApply = 0, nHist = 0;
    window.applyToolArgs = (...a) => { nApply++; return realApply(...a); };
    window.histResult = (...a) => { nHist++; return realHist(...a); };
    const t0 = performance.now();
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    for (const m of MSGS) renderMessage(m);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const tLazy = performance.now() - t0;
    const inClosed = [...chat.querySelectorAll('.msg.tool, .msg.thinking')]
      .filter(e => !e.querySelector('details').open)
      .reduce((a, e) => a + (e.querySelector('.dbody') ? e.querySelector('.dbody').textContent.length : 0), 0);
    const allChars = [...chat.querySelectorAll('.msg')].reduce((a, e) => a + e.textContent.length, 0);
    const cards = [...chat.querySelectorAll('.msg.tool')];
    const thinks = [...chat.querySelectorAll('.msg.thinking')];
    const head = (c) => c.querySelector('summary b').textContent;
    // a lazy card has no body AT ALL (not just an empty one), so every box read
    // here has to survive its own absence
    const txt = (el, sel) => { const b = el.querySelector(sel); return b ? b.textContent : ''; };
    // (1) closed: no body painted anywhere, but the summary still says WHICH run
    const closed = { cards: cards.length, thinks: thinks.length,
      argsPainted: cards.filter(c => txt(c, '.targs').trim()).length,
      resPainted: cards.filter(c => txt(c, '.tres').trim()).length,
      thinkPainted: thinks.filter(t => txt(t, '.md').trim()).length,
      // nothing inside the body either: no boxes, no separators, no cut-off cues
      skeletonNodes: cards.reduce((a, c) => a + c.querySelector('.dbody').children.length, 0)
        + thinks.reduce((a, t) => a + t.querySelector('.dbody').children.length, 0),
      bodiesWithAnything: [...chat.querySelectorAll('.msg.tool, .msg.thinking')]
        .filter(e => !e.querySelector('details').open && e.querySelector('.dbody').children.length).length,
      labelsSayCommand: cards.filter(c => /\\S \\S/.test(head(c))).length,
      bareNames: cards.filter(c => !/\\S \\S/.test(head(c))).length,
      fullKept: cards.filter(c => (c.__fullResult || '').length > 0).length };
    // (2) the first open paints, and the roll lands on a real height
    const bash = cards.find(c => /^bash /.test(head(c)));
    const tOpen = performance.now();
    bash.querySelector('summary').click();
    await w(500);   // the roll
    const opened = { lazy: !!bash.__lazy, painted: !!bash.__painted,
      cmd: txt(bash, '.targs').trim(),
      cap: txt(bash, '.insep').trim(),
      boxesAfterOpen: bash.querySelectorAll('.tbox').length, fadesAfterOpen: bash.querySelectorAll('.tfade').length,
      res: txt(bash, '.tres').trim().split('\\n').length,
      divider: bash.classList.contains('hasres'), stat: bash.querySelector('.tstat').textContent.trim(),
      bodyH: Math.round(bash.querySelector('.dbody').getBoundingClientRect().height),
      targs: nApply, tres: nHist };
    // (3) close and open again: nothing is re-rendered, and the box keeps its place
    const box = bash.querySelector('.tres'); box.scrollTop = 40;
    bash.querySelector('summary').click(); await w(450);
    const shut = bash.querySelector('details').open;
    bash.querySelector('summary').click(); await w(450);
    const again = { open: bash.querySelector('details').open, wasShut: shut,
      applyCalls: nApply - opened.targs, histCalls: nHist - opened.tres,
      cmdStill: txt(bash, '.targs').trim(),
      scrollKept: box.scrollTop };
    // (4) the ⋯ of a NEVER-opened card answers from the data (never a clipped body)
    const never = cards.find(c => c !== bash && head(c).includes('src/dir'));   // a 300-line output
    const kb = never.querySelector('.kebab');
    kb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await w(120);
    const menu = { infos: [...never.querySelectorAll('.kinfo')].map(e => e.textContent),
      fullChars: (never.__fullResult || '').length, lazyStill: !!never.__lazy,
      paintedArgs: !!txt(never, '.targs').trim(), boxes: never.querySelectorAll('.tbox').length };
    document.body.click();
    // (5) a result arriving for a lazy card stays lazy; for a painted one it paints
    const lazy2 = cards.find(c => c !== bash && c.__lazy);
    renderMessage({ role: 'toolResult', toolCallId: lazy2.__tid, isError: false, timestamp: Date.now(),
      content: [{ type: 'text', text: 'chegou tarde' }] });
    const afterLazy = { lazy: !!lazy2.__lazy, painted: !!txt(lazy2, '.tres').trim(),
      full: lazy2.__fullResult, boxes: lazy2.querySelectorAll('.tbox').length };
    renderMessage({ role: 'toolResult', toolCallId: bash.__tid, isError: false, timestamp: Date.now(),
      content: [{ type: 'text', text: 'substituido' }] });
    const afterPainted = { painted: txt(bash, '.tres').trim(), lazy: !!bash.__lazy };
    // (6) the reference cost: what the SAME session costs when everything is painted
    const t1 = performance.now();
    cards.forEach(materialize);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const tPaintAll = performance.now() - t1;
    const charsAfter = [...chat.querySelectorAll('.msg')].reduce((a, e) => a + e.textContent.length, 0);
    window.applyToolArgs = realApply; window.histResult = realHist;
    return { tLazy, tPaintAll, inClosed, allChars, charsAfter, closed, opened, again,
      menu, afterLazy, afterPainted, thinkingMd: (() => { const t = thinks[0]; t.querySelector('summary').click(); return t.querySelector('.md').textContent.trim().length > 0; })() };
  })()`;
  const z = await ev(lz) || {};
  const ok = z.closed && z.closed.argsPainted === 0 && z.closed.resPainted === 0 && z.closed.thinkPainted === 0
    // the body of a closed history bubble is not merely empty: it is NOT THERE
    && z.closed.skeletonNodes === 0 && z.closed.bodiesWithAnything === 0
    // and materialize rebuilds the whole structure (2 boxes, 4 cut-off cues)
    && z.opened && z.opened.boxesAfterOpen === 2 && z.opened.fadesAfterOpen === 4
    && z.menu && z.menu.boxes === 0 && z.afterLazy && z.afterLazy.boxes === 0
    && z.closed.labelsSayCommand === z.closed.cards - z.closed.bareNames && z.closed.bareNames === 20
    && z.closed.fullKept === z.closed.cards
    && z.inClosed * 50 < z.charsAfter && z.opened && /make/.test(z.opened.cmd) && /:$/.test(z.opened.cap)
    && z.opened.res === 300 && z.opened.divider && /✓/.test(z.opened.stat) && z.opened.bodyH > 100
    && z.opened.lazy === false && z.opened.painted === true
    && z.again && z.again.open && z.again.wasShut === false && z.again.applyCalls === 0 && z.again.histCalls === 0
    && /make/.test(z.again.cmdStill) && z.again.scrollKept >= 0
    && z.menu && z.menu.lazyStill && !z.menu.paintedArgs && z.menu.fullChars > 4000
    && z.menu.infos.some(t => /300/.test(t))
    && z.afterLazy.lazy && !z.afterLazy.painted && /chegou tarde/.test(z.afterLazy.full || '')
    && /substituido/.test(z.afterPainted.painted || '') && z.thinkingMd;
  console.log("lazy bodies (history paints its body on the first open)");
  console.log(`  render of 100 turns               : ${z.tLazy && z.tLazy.toFixed(0)}ms (all painted: ${z.tPaintAll && z.tPaintAll.toFixed(0)}ms more; total ${z.tLazy && (z.tLazy + z.tPaintAll).toFixed(0)}ms)`);
  console.log(`  text in the DOM                   : ${z.allChars} rendered, ${z.charsAfter} once all bodies are painted (closed bodies hold ${z.inClosed} chars)`);
  console.log(`  while closed                      : args painted ${z.closed && z.closed.argsPainted}/0, results ${z.closed && z.closed.resPainted}/0, reasoning ${z.closed && z.closed.thinkPainted}/0; summaries naming the run ${z.closed && z.closed.labelsSayCommand}/${z.closed && z.closed.cards}; full text kept ${z.closed && z.closed.fullKept}/${z.closed && z.closed.cards} (want 0/0/0 and all)`);
  console.log(`                                    : nodes inside closed .dbody: ${z.closed && z.closed.skeletonNodes} (want 0 — no boxes, no separators, no cues), bodies with anything: ${z.closed && z.closed.bodiesWithAnything}`);
  console.log(`  first open rebuilds the structure : boxes ${z.opened && z.opened.boxesAfterOpen} (want 2), cut-off cues ${z.opened && z.opened.fadesAfterOpen} (want 4); a still-lazy card keeps ${z.menu && z.menu.boxes} boxes (want 0)`);
  console.log(`  first open                        : cmd=${JSON.stringify((z.opened && z.opened.cmd || '').slice(0, 22))}, caption=${JSON.stringify(z.opened && z.opened.cap)}, out lines=${z.opened && z.opened.res}, divider=${z.opened && z.opened.divider}, stat=${JSON.stringify(z.opened && z.opened.stat)}, body height ${z.opened && z.opened.bodyH}px (want >100: the roll landed on real content)`);
  console.log(`  close and open again              : re-rendered ${z.again && z.again.applyCalls}+${z.again && z.again.histCalls} calls (want 0), closed between: ${z.again && !z.again.wasShut}, scrollTop kept ${z.again && z.again.scrollKept}`);
  console.log(`  ⋯ of a never-opened card          : lazy=${z.menu && z.menu.lazyStill} paintedArgs=${z.menu && z.menu.paintedArgs} full ${z.menu && z.menu.fullChars} chars, infos ${JSON.stringify(z.menu && z.menu.infos)}`);
  console.log(`  result arrives                    : lazy card stays lazy (${z.afterLazy && z.afterLazy.lazy}, painted ${z.afterLazy && z.afterLazy.painted}, text kept ${z.afterLazy && (z.afterLazy.full || '').length}); painted card repaints ${JSON.stringify(z.afterPainted && z.afterPainted.painted)}; reasoning markdown on open: ${z.thinkingMd}`);
  console.log(`  ${ok ? "OK — nothing painted that nobody sees, and nothing rendered twice" : "PROBLEM — lazy bodies broken"}`);
}

if (want("order")) {
  // what pi said must be what you see: text → reasoning → tool → text, and the
  // message_end that carries the WHOLE message text must not paste it again
  const ord = `(async () => {
    chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
    const E = (t, extra) => Object.assign({ type: 'message_update', assistantMessageEvent: { type: t } }, { assistantMessageEvent: Object.assign({ type: t }, extra) });
    handlePiEvent(E('text_delta', { delta: 'antes da tool. ' }));
    handlePiEvent(E('thinking_start', { contentIndex: 1 }));
    handlePiEvent(E('thinking_delta', { contentIndex: 1, delta: 'vou usar uma tool. ' }));
    handlePiEvent(E('thinking_end', { contentIndex: 1, content: 'vou usar uma tool.' }));
    handlePiEvent(E('toolcall_start', { id: 'o1', toolName: 'bash', contentIndex: 2 }));
    handlePiEvent(E('toolcall_end', { id: 'o1', contentIndex: 2, toolCall: { id: 'o1', name: 'bash', arguments: { command: 'ls' } } }));
    handlePiEvent({ type: 'tool_execution_start', toolCallId: 'o1', toolName: 'bash', args: {} });
    handlePiEvent({ type: 'tool_execution_end', toolCallId: 'o1', isError: false, durationMs: 20, result: { content: [{ type: 'text', text: 'a.txt' }] } });
    handlePiEvent(E('text_delta', { delta: 'depois da tool. ' }));
    handlePiEvent({ type: 'message_end', message: { role: 'assistant', content: [
      { type: 'text', text: 'antes da tool. ' }, { type: 'text', text: 'depois da tool. ' }],
      usage: { input: 1200, output: 340, cacheRead: 8000 }, timestamp: Date.now() } });
    // THE RULE (AGENTS.md): a scenario counts only what it caused. This fixture wipes the
    // chat, so the chat is its own for one synchronous moment — and a redraw still walking
    // from an EARLIER scenario (batchInsert, a deferred fullResync) inserts bubbles into it
    // during the wait below. Counting chat.children then made this scenario red in a full
    // run and green alone, for a year, over a bubble it never painted. So the elements this
    // sequence produced are STAMPED, synchronously, and every measurement walks the stamp —
    // foreign nodes are counted and named, never charged to the app.
    const mine = [...chat.children];
    mine.forEach((c) => { c.__ord = 1; });
    await new Promise(r => setTimeout(r, 200));
    const own = mine.filter((c) => c.isConnected && c.__ord);
    const foreign = [...chat.children].filter((c) => !c.__ord);
    const asst = own.filter((e) => e.classList.contains('assistant'));
    return { order: own.map(c => c.className.replace('msg ', '').split(' ')[0]),  // .hasres etc. are extras
      texts: asst.map(e => (e.querySelector('.md').textContent || '').replace(/\s+/g, ' ').trim()),
      tokens: asst.map(e => (e.__k && e.__k.usage) ? e.__k.usage.output : null),
      dup: (asst.map(e => e.querySelector('.md').textContent).join('').match(/antes da tool/g) || []).length,
      html: asst.map(e => e.querySelector('.md').innerHTML),
      foreign: foreign.map((c) => c.className || c.tagName) };
  })()`;
  const o = await ev(ord) || {};
  const want = 'assistant,thinking,tool,assistant';
  const okOrder = (o.order || []).join(',') === want;
  // what matters: two separate segments, and the whole-message text that
  // message_end carries was NOT pasted into the last one (that would double it)
  const okNoDup = o.dup === 1 && (o.texts || []).length === 2
    && o.texts[0] !== o.texts[1] && o.texts[1].indexOf('ante') < 0;
  const okTokens = Array.isArray(o.tokens) && o.tokens[o.tokens.length - 1] === 340;
  console.log("message order");
  console.log(`  DOM: ${(o.order || []).join(' → ')}  (want ${want})`);
  console.log(`  segments: ${JSON.stringify(o.html)} — "antes" appears ${o.dup}× (want 1)`);
  console.log(`  tokens of the message on the last segment: ${o.tokens && o.tokens[o.tokens.length - 1]} (want 340)`);
  console.log(`  counted by identity: ${(o.order || []).length} bolhas deste cenário · ${o.foreign ? o.foreign.length : 0} de fora (${'não contadas' === '' ? '' : 'não contadas'}${o.foreign && o.foreign.length ? ': ' + o.foreign.join(', ') : ''})`);
  console.log(`  ${okOrder && okNoDup && okTokens ? "OK — segments in pi's order, no duplicated text" : "PROBLEM — ordering or duplicated text"}`);
}

if (want("sep")) {
  // the two boxes must not be neighbours, and nothing is painted before there is
  // content to paint (an empty box read as a broken strip of colour)
  const sep = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const LF = String.fromCharCode(10);
    chat.innerHTML = '';
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'S1', toolName: 'bash', contentIndex: 1 } });
    await wait(120);
    const empty = (() => { const c = chat.querySelector('.msg.tool'); return {
      cardH: Math.round(c.getBoundingClientRect().height),
      boxes: [...c.querySelectorAll('.tbox,.insep,.outsep')].filter(e => e.offsetParent !== null).length,
      painted: c.querySelector('.tbox.args').offsetParent !== null }; })();
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'S1', contentIndex: 1,
      toolCall: { id: 'S1', name: 'bash', arguments: { command: 'ls -l' + LF + 'echo fim', timeout: 90 } } } });
    handlePiEvent({ type: 'tool_execution_start', toolCallId: 'S1', toolName: 'bash', args: {} });
    await wait(150);
    const snap = () => {
      const c = chat.querySelector('.msg.tool');
      const a = c.querySelector('.targs'), r = c.querySelector('.tres'), sp = c.querySelector('.outsep');
      const cr = c.getBoundingClientRect(), ar = a.getBoundingClientRect(), rr = r.getBoundingClientRect();
      return { divider: getComputedStyle(sp).display !== 'none',
        resultShown: r.closest('.tbox').offsetParent !== null,
        gap: Math.round(rr.top - ar.bottom),
        insetL: Math.round(ar.left - cr.left), insetR: Math.round(cr.right - ar.right),
        cap: (c.querySelector('.insep').textContent || '').trim(),
        cardH: Math.round(cr.height) };
    };
    const argsOnly = snap();
    handlePiEvent({ type: 'tool_execution_end', toolCallId: 'S1', isError: false, durationMs: 12,
      result: { content: [{ type: 'text', text: 'a.txt' + LF + 'b.txt' }] } });
    await wait(200);
    const withRes = snap();
    // and a result that is empty: the box must disappear again
    const c2 = chat.querySelector('.msg.tool');
    histResult(c2, '');
    await wait(150);
    const afterEmpty = { resultShown: c2.querySelector('.tbox.res').offsetParent !== null,
      divider: getComputedStyle(c2.querySelector('.outsep')).display !== 'none' };
    // the bottom fade must fade to the BOX's colour: fading to the bubble colour
    // painted a band of another colour inside the box, hugging its bottom edge
    const c3 = chat.querySelector('.msg.tool'), a3 = c3.querySelector('.targs');
    a3.textContent = 'x'.repeat(4000); a3.scrollTop = 0; markMore(a3);
    await wait(120);
    const fade = { onWrapper: a3.closest('.tbox').classList.contains('more'),
      onBox: a3.classList.contains('more'),
      shown: a3.closest('.tbox').querySelector('.tfade:not(.up)').offsetParent !== null,
      grad: getComputedStyle(a3.closest('.tbox').querySelector('.tfade:not(.up)')).backgroundImage,
      maskOnWrapper: getComputedStyle(a3.closest('.tbox')).maskImage,
      maskOnBox: getComputedStyle(a3).maskImage,
      overlayIsSibling: getComputedStyle(a3.closest('.tbox').querySelector('.tfade')).position,
      // the invariants that broke: a mask/filter/transform on the scroller, or a
      // sticky pseudo inside it, makes this Chromium stop clipping its overflow
      clipSafe: getComputedStyle(a3).maskImage === 'none' && getComputedStyle(a3).filter === 'none'
        && getComputedStyle(a3).transform === 'none',

      box: getComputedStyle(a3).backgroundColor, card: getComputedStyle(c3).backgroundColor };
    return { empty, argsOnly, withRes, afterEmpty, fade }; })()`;
  const q = await ev(sep) || {};
  const e = q.empty || {}, b = q.argsOnly || {}, a = q.withRes || {}, z = q.afterEmpty || {};
  const ok = e.painted === false && e.boxes === 0
    && b.divider === false && b.resultShown === false && a.divider === true && a.resultShown === true
    && a.gap >= 12 && b.insetL >= 8 && b.insetR >= 8
    && /1m30s/.test(b.cap) && z.resultShown === false && z.divider === false;
  console.log("tool card boxes: inset, divider, nothing when empty");
  console.log(`  card with nothing yet : height ${e.cardH}px, painted boxes ${e.boxes} (want 0), args box painted? ${e.painted}`);
  console.log(`  command only          : caption ${JSON.stringify(b.cap)}, divider ${b.divider}, result box ${b.resultShown}, inset L/R ${b.insetL}/${b.insetR}px, card ${b.cardH}px`);
  console.log(`  with a result         : divider ${a.divider}, gap ${a.gap}px, card ${a.cardH}px`);
  console.log(`  result cleared        : result box ${z.resultShown}, divider ${z.divider} (want both false)`);
  const f = q.fade || {};
  // the cue must be an overlay that is a SIBLING of the scroller (a sticky
  // pseudo or a mask inside the scroller makes this Chromium lose the clip and
  // paint the overflowing lines outside the box)
  const toBox = f.onWrapper && f.maskOnWrapper === 'none' && f.maskOnBox === 'none'
    && f.clipSafe === true && f.shown === true && f.overlayIsSibling === 'absolute';
  console.log(`  bottom fade      : .more on the wrapper ${f.onWrapper}, overlay painted ${f.shown} (${f.overlayIsSibling}),`);
  console.log(`                     masks on wrapper/scroller: ${f.maskOnWrapper} / ${f.maskOnBox}, scroller clip-safe: ${f.clipSafe}`);
  // the same cue at the top when lines are cut off above (consistency)
  const scrolls = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const c = document.querySelector('.msg.tool'), a = c.querySelector('.targs'), w = a.closest('.tbox');
    const at = async (top) => {
      a.scrollTop = top; a.dispatchEvent(new Event('scroll')); await wait(120);
      const ups = [...w.querySelectorAll('.tfade')].filter(e => e.classList.contains('up'));
      const opa = (el) => el ? parseFloat(getComputedStyle(el).opacity) : -1;
      return { top: a.scrollTop, more: w.classList.contains('more'), moretop: w.classList.contains('moretop'),
        opDown: opa(w.querySelector('.tfade:not(.up)')), opUp: opa(w.querySelector('.tfade.up')),
        upPainted: ups.length === 1 && ups[0].offsetParent !== null,
        downPainted: [...w.querySelectorAll('.tfade')].some(e => !e.classList.contains('up') && e.offsetParent !== null),
        // the cues must be painted only when they apply: a cue that cannot be
        // switched off is the bug this guards (the bottom rule used to also match
        // the top overlay, because it carries .tfade too)
        correct: (ups.length === 1 ? ups[0].offsetParent !== null : false) === w.classList.contains('moretop')
          && [...w.querySelectorAll('.tfade')].filter(e => !e.classList.contains('up'))
               .every(e => (e.offsetParent !== null) === w.classList.contains('more')),
        box: { x: a.getBoundingClientRect().left, y: a.getBoundingClientRect().top, width: a.getBoundingClientRect().width, height: a.getBoundingClientRect().height } };
    };
    const near = a.scrollHeight - a.clientHeight - 10;   // 10px short of the end
    return { top: await at(0), mid: await at(Math.round(a.scrollHeight / 2)),
             near: await at(near), end: await at(a.scrollHeight) }; })()`);
  // pixel proof, one state at a time (the box is left wherever the last scroll
  // landed, so every sample re-scrolls first): the cue composites, and it
  // composites *partially* near the end instead of vanishing between two frames
  const bRect = scrolls && scrolls.mid && scrolls.mid.box;
  const setScroll = (v) => ev(`(() => { const a = document.querySelector('.msg.tool .targs');
    a.scrollTop = ${v}; a.dispatchEvent(new Event('scroll')); return a.scrollTop; })()`);
  const edgeOf = (yOff, h) => bRect && brightPixelsBelow({ x: bRect.x + 2, y: bRect.y + yOff, width: bRect.width - 4, height: h });
  await setScroll(Math.round((await ev("document.querySelector('.msg.tool .targs').scrollHeight")) / 2)); await sleep(150);
  const stripMidEdge = await edgeOf(bRect.height - 9, 8);          // full cue at the bottom
  await setScroll(await ev("document.querySelector('.msg.tool .targs').scrollHeight") - bRect.height - 10); await sleep(150);
  const stripNear = await edgeOf(bRect.height - 9, 8);             // cue ~0.46 there
  await setScroll(await ev("document.querySelector('.msg.tool .targs').scrollHeight")); await sleep(150);
  const stripTop = await edgeOf(1, 8);                             // full cue at the top
  const stripDeep = await edgeOf(34, 8);                           // 40px lower, no cue
  await setScroll(Math.round((await ev("document.querySelector('.msg.tool .targs').scrollHeight")) / 2)); await sleep(120);
  console.log(`  bottom edge px   : ${stripMidEdge} bright with the cue full, ${stripNear} bright 10px before the end (want brighter: the cue dissolved part-way)`);
  console.log(`  top edge px      : ${stripTop} bright under the top cue vs ${stripDeep} bright 40px lower (want fewer under the cue)`);
  // the veil hanging under a sticky bar must stay invisible at rest: that holds
  // only while the first body child's padding pays for it (--veil - --dbmt). If
  // someone deepens --veil without the padding, the caption's first lines get
  // painted over and the bubble looks smudged.
  const veilFit = await ev(`(() => {
    const c = [...document.querySelectorAll('.msg.tool')].pop(), sum = c.querySelector('summary');
    const sr = sum.getBoundingClientRect();
    const veil = parseFloat(getComputedStyle(sum, '::after').height) - sr.height;
    const first = [...c.querySelector('.dbody').children]
      .find(e => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0);
    const cs = getComputedStyle(first);
    return { veil: Math.round(veil), veilBottom: Math.round(sr.bottom + veil),
             textTop: Math.round(first.getBoundingClientRect().top + parseFloat(cs.paddingTop)) };
  })()`);
  console.log(`  veil at rest     : hangs to y ${veilFit.veilBottom}, the body's first text starts at ${veilFit.textTop} (want text at or below; veil ${veilFit.veil}px)`);
  const veilOk = veilFit.textTop >= veilFit.veilBottom;
  // the bar of an OPEN bubble is painted by summary::after / .who::after: a
  // SOLID layer plus the veil. When the solid layer is dropped the header comes
  // out page-coloured (the plate behind it is --bg) — a collapsed bubble looks
  // fine, so nothing else in the suite notices.
  const barPaint = await ev(`(() => {
    const g = (sel) => { const e = document.querySelector(sel); if (!e) return -1;
      return (getComputedStyle(e, '::after').backgroundImage.match(/linear-gradient/g) || []).length; };
    return { tool: g('.msg.tool details[open] > summary'), spoken: g('.msg > .who') }; })()`);
  console.log(`  open bar paint   : tool ${barPaint.tool} gradients, spoken ${barPaint.spoken === -1 ? 'none in this scenario' : barPaint.spoken} (want 2 each: solid bar + veil)`);
  const barPaintOk = barPaint.tool === 2 && (barPaint.spoken === 2 || barPaint.spoken === -1);
  const rampPaint = stripMidEdge !== null && stripNear !== null && stripNear > stripMidEdge
    && stripTop < stripDeep && veilOk && barPaintOk;
  await ev(`(() => { const c = document.querySelector('.msg.tool'), a = c.querySelector('.targs');
    a.scrollTop = Math.round(a.scrollHeight / 2); a.dispatchEvent(new Event('scroll')); return 1; })()`);
  await sleep(120);
  console.log(`  cue at the edges : top of box → more ${scrolls.top.more}/above ${scrolls.top.moretop}; middle → ${scrolls.mid.more}/${scrolls.mid.moretop}; 10px before the end → ${scrolls.near.more}/${scrolls.near.moretop}; end → ${scrolls.end.more}/${scrolls.end.moretop}`);
  console.log(`  the fade fades   : opacity of the bottom cue ${scrolls.top.opDown} → ${scrolls.mid.opDown} → ${scrolls.near.opDown} → ${scrolls.end.opDown}; top cue ${scrolls.top.opUp} → ${scrolls.mid.opUp} → ${scrolls.near.opUp} → ${scrolls.end.opUp}`);
  console.log(`                     consistent? top ${scrolls.top.correct} mid ${scrolls.mid.correct} end ${scrolls.end.correct}`);
  console.log(`                   overlays painted (mid): above ${scrolls.mid.upPainted}, below ${scrolls.mid.downPainted}`);
  console.log(`                   dimmed under the top overlay: ${stripTop} bright px vs ${stripDeep} px 40px lower (want fewer)`);
  const cueOk = scrolls.top.correct === true && scrolls.mid.correct === true && scrolls.end.correct === true
    && scrolls.top.moretop === false && scrolls.top.more === true
    && scrolls.end.moretop === true && scrolls.end.more === false
    && scrolls.mid.more === true && scrolls.mid.moretop === true
    && scrolls.mid.upPainted === true && scrolls.mid.downPainted === true
    && stripTop < stripDeep
    // the cue must dissolve, not snap: full at a whole fade-height of hidden
    // lines, partial near the end, gone exactly at the end
    && scrolls.top.opDown > 0.99 && scrolls.mid.opDown > 0.99
    && scrolls.near.opDown > 0.15 && scrolls.near.opDown < 0.85
    && scrolls.end.opDown === 0 && scrolls.near.opUp > scrolls.top.opUp;
  // nothing may be painted under the box: the overflowing lines must stay clipped.
  // Two states are checked: a live card, and a card that came from the reload and
  // was opened by hand (its roll is what composites the subtree on Android — that
  // is where the sticky-pseudo design leaked lines outside the box).
  const stripOf = (which) => `(() => { const c = document.querySelectorAll('.msg.tool')[${which}], a = c.querySelector('.targs'), b = a.getBoundingClientRect();
    return { x: b.left + 2, y: b.bottom + 1, width: b.width - 4, height: 13, more: a.closest('.tbox').classList.contains('more') }; })()`;
  const rolled = await ev(`(async () => {
    const LF = String.fromCharCode(10); HIST_CARDS.clear(); HIST_ORPHANS.clear(); chat.innerHTML = '';
    let CMD = ''; for (let i = 1; i <= 15; i++) CMD += 'linha ' + i + ' ' + 'abcdefgh'.repeat(6) + LF;
    renderMessage({ role: 'assistant', timestamp: Date.now(), content: [{ type: 'toolCall', id: 'X1', name: 'bash', arguments: { command: CMD } }] });
    renderMessage({ role: 'toolResult', toolCallId: 'X1', isError: false, timestamp: Date.now(), content: [{ type: 'text', text: 'saiu' }] });
    await new Promise(r => setTimeout(r, 200));
    const c = chat.querySelector('.msg.tool');
    // BEFORE opening: a history card is lazy — it carries NO body structure at
    // all, so there is no box to clip and no cue that could leak lines outside it
    const closedState = { boxes: c.querySelectorAll('.tbox').length,
      nodes: c.querySelector('.dbody').children.length,
      cues: c.querySelectorAll('.tfade').length };
    c.querySelector('summary').click();       // the real roll: materialize builds it
    await new Promise(r => setTimeout(r, 800));
    const w0 = c.querySelector('.targs').closest('.tbox');
    const openedState = { more: w0.classList.contains('more'), moretop: w0.classList.contains('moretop'),
      upPainted: w0.querySelector('.tfade.up').offsetParent !== null,
      downPainted: w0.querySelector('.tfade:not(.up)').offsetParent !== null };
    return { open: c.querySelector('details').open, closedState, openedState }; })()`);
  const strip0 = await ev(stripOf(0)), painted = strip0 && await brightPixelsBelow(strip0);
  const strip1 = await ev(stripOf(0)), paintedRolled = strip1 && await brightPixelsBelow(strip1);
  console.log(`  under the box    : ${painted} bright px in the 13px strip below it (want 0; .more=${strip0 && strip0.more})`);
  const cs = rolled && rolled.closedState, os = rolled && rolled.openedState;
  console.log(`  after a reload + a hand roll (open=${rolled && rolled.open}) : ${paintedRolled} bright px (want 0)`);
  console.log(`     a card from the reload — while closed: ${cs && cs.boxes} boxes, ${cs && cs.nodes} nodes in .dbody, ${cs && cs.cues} cues (want 0/0/0)`);
  console.log(`                                 after the hand roll: more ${os && os.more}/above ${os && os.moretop} (up painted ${os && os.upPainted}, down ${os && os.downPainted})`);
  // a lazy history card has NO body while closed (no box, no separator, no cue);
  // the whole structure — and its cues — arrive with the materialize of the open
  const cueOnReload = cs && os && cs.boxes === 0 && cs.nodes === 0 && cs.cues === 0
    && os.more === true && os.moretop === false && os.upPainted === false && os.downPainted === true;
  // ---- real TOUCH taps on the ⋯ ----
  // the halo that enlarges the target lives behind @media (hover: none), so the
  // page must be told it is on a touch device before the taps are dispatched
  await cdp("Emulation.setEmulatedMedia", { features: [
    { name: 'hover', value: 'none' }, { name: 'any-hover', value: 'none' },
    { name: 'pointer', value: 'coarse' }, { name: 'any-pointer', value: 'coarse' }] });
  await sleep(200);
  const kb = await ev(`(() => { const c = [...document.querySelectorAll('.msg.tool')].pop();
    const b = c.querySelector('.kebab'), r = b.getBoundingClientRect(), h = c.querySelector('summary').getBoundingClientRect();
    return { glyph: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
             halo: { x: Math.round(r.x - 12), y: Math.round(r.y + r.height / 2) },
             label: { x: Math.round(h.x + 24), y: Math.round(h.y + h.height / 2) },
             kbW: Math.round(r.width), kbH: Math.round(r.height),
             openBefore: c.querySelector('details').open }; })()`);
  const tap = async (pt) => {
    await cdp("Input.dispatchTouchEvent", { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y }] });
    await sleep(60);
    await cdp("Input.dispatchTouchEvent", { type: 'touchEnd', touchPoints: [] });
    await sleep(300);
    return ev(`(() => ({ menu: !!document.querySelector('.kmenu.show'),
      open: [...document.querySelectorAll('.msg.tool')].pop().querySelector('details').open }))()`);
  };
  // close the menu between taps through the app's own verb (the "tap elsewhere
  // closes it" path is a different concern; (8,8) would hit the ☰ on mobile)
  // a thrown error inside a handler is exactly what made the ⋯ die silently on
  // most bubbles (a ReferenceError in the copy options), so watch for them
  await ev(`window.addEventListener('error', e => { (window.__errs = window.__errs || []).push(e.message + ' @ ' + (e.filename || '').split('/').pop() + ':' + e.lineno); });`);
  const dismiss = async () => { await ev("hideKMenus()"); await sleep(150); };
  await dismiss();
  const tapGlyph = await tap(kb.glyph);
  await dismiss();
  const tapHalo = await tap(kb.halo);
  await dismiss();
  const tapLabel = await tap(kb.label);
  console.log(`  touch target     : the glyph box is ${kb.kbW}x${kb.kbH}px (a thumb wants ~44)`);
  console.log(`  touch taps       : glyph → menu ${tapGlyph.menu}, bubble ${kb.openBefore}→${tapGlyph.open} | 12px left of it (halo) → menu ${tapHalo.menu}, bubble ${tapHalo.open} | header label → menu ${tapLabel.menu}, bubble ${kb.openBefore}→${tapLabel.open}`);
  const errs = await ev("window.__errs || []");
  console.log(`  page errors      : ${errs.length ? errs.join(' ; ') : 'none'}`);
  const tapOk = errs.length === 0 && tapGlyph.menu === true && tapGlyph.open === kb.openBefore
    && tapHalo.menu === true && tapHalo.open === kb.openBefore
    && tapLabel.open === !kb.openBefore;
  const paintOk = painted === 0 && paintedRolled === 0;
  console.log(`  ${ok && toBox && paintOk && cueOk && cueOnReload && tapOk && rampPaint ? "OK — boxes are inset, the output is introduced, empty boxes absent, nothing painted outside, the ⋯ opens to the touch" : "PROBLEM — inset, divider, empty box, fade colour, paint outside the box, or the ⋯ does not open to the touch"}`);
}

if (want("pin")) {
  // The pinned tool header must release when the bubble's bottom reaches
  // the veil — never leave a strip of half-faded box tail under the bar
  // (the reported «sobra um pouco da parte de baixo da bolha»). The clamp
  // box is details' content box in Chromium, so --padb (2) + the header's
  // release margin (10) must equal --veil (12), while the resting look
  // keeps the 12px of room via a margin on the last painted child.
  // auto-close mechanisms off before the cards exist: the IntersectionObserver
  // fires before any ev could disconnect it, and a stray visibility reconcile
  // (onVisibleAgain -> closeAllTools) during the sequence would fake the parked state
  await ev(`chat.innerHTML=''; toolWatcher.disconnect();
    window.__realClose = closeAllTools; closeAllTools = () => {}; 1`);
  await ev(`for (let i=0;i<20;i++) renderMessage({role:'assistant',content:[{type:'text',text:'volta '+i+' palavras '.repeat(20)}]}); 1`);
  const long = Array.from({ length: 30 }, (_, k) => `linha de saida ${k} aaaa bbbb cccc dddd eeee`).join("\n");
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", id: "p1", toolName: "bash", contentIndex: 3 } });
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", id: "p1", contentIndex: 3, toolCall: { id: "p1", name: "bash", arguments: { command: "chmod +x rdhead.png && ./rdhead.png" } } } });
  await send({ type: "tool_execution_start", toolCallId: "p1", toolName: "bash", args: {} });
  await send({ type: "tool_execution_end", toolCallId: "p1", isError: false, durationMs: 900, result: { content: [{ type: "text", text: long }] } });
  // a card whose result never arrived (running/interrupted): its LAST painted
  // child is the args box, and :last-child misses the hidden result box
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", id: "p2", toolName: "bash", contentIndex: 4 } });
  await send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", id: "p2", contentIndex: 4, toolCall: { id: "p2", name: "bash", arguments: { command: "sleep 300" } } } });
  await send({ type: "tool_execution_start", toolCallId: "p2", toolName: "bash", args: {} });
  await ev(`for (let i=0;i<20;i++) renderMessage({role:'assistant',content:[{type:'text',text:'depois '+i+' palavras '.repeat(20)}]}); 1`);
  // the chat MutationObserver re-arms the watcher on every insertion (by design):
  // this scenario needs the cards immune, so defuse the closer itself
  await ev(`chat.querySelectorAll('.msg.tool').forEach(c => { c.__closeIfHidden = null; c.querySelector('details').open = true; }); 1`);

  const atRest = await ev(`(() => { const c = document.getElementById('chat');
    const [done, run] = [...c.querySelectorAll('.msg.tool')];
    const gap = (card) => { const box = [...card.querySelectorAll('.tbox')].filter(b => b.offsetParent !== null).pop();
      return Math.round(card.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom); };
    return { done: gap(done), running: gap(run) }; })()`);
  console.log(`  at-rest bottom room: done card=${atRest.done}px, running card=${atRest.running}px (want 12 each)`);
  if (SHOTS) { await ev(`const c=document.getElementById('chat'); c.scrollTop += [...c.querySelectorAll('.msg.tool')][0].getBoundingClientRect().top - c.getBoundingClientRect().top - 12; 1`); await shot("pin-atrest"); }

  const parked = await ev(`(() => { const c = document.getElementById('chat'), cTop = c.getBoundingClientRect().top;
    const card = [...c.querySelectorAll('.msg.tool')][0], sum = card.querySelector('summary');
    // park the bubble's bottom a hair past the release point: sticky
    // clamps it, the frame left on screen is the one the reader parks at
    // +13 lands the bottom one px past the clamp: the bar still sits at its
    // pin point and the frame on screen is exactly the last pinned one
    c.scrollTop += card.getBoundingClientRect().bottom - (cTop + 10 + sum.getBoundingClientRect().height + 13);
    const s = sum.getBoundingClientRect(), b = card.getBoundingClientRect();
    const box = [...card.querySelectorAll('.tres')].pop().getBoundingClientRect();
    const cs = getComputedStyle(card);
    return { pinned: Math.abs(s.top - (cTop + 10)) < 2.5, barAt: Math.round(s.top - cTop),
             tail: Math.round(b.bottom - s.bottom), boxTail: Math.round(box.bottom - s.bottom),
             veil: parseFloat(cs.getPropertyValue('--veil')),
             // stay clear of the floating up-arrow button: its bright glyph is not the card
             strip: { x: Math.round(b.left) + 20, y: Math.round(s.bottom) + 2,
                      width: Math.max(40, Math.round(b.width) - 90),
                      height: Math.max(1, Math.round(b.bottom - s.bottom) - 2) } }; })()`);
  const bright = await brightPixelsBelow(parked.strip);
  // --- the GUTTER is not the header. The pinned plate (::before) spans the whole list
  // width, and a pseudo-element's click is attributed to the element it belongs to: while
  // it had hit testing, a click in the empty margin beside an OPEN bubble was a click on
  // that bubble's own summary — the cursor turned into a hand over nothing and the capture
  // handler collapsed it (reported 2025-11-21; it never happened on closed bubbles
  // because they hide that plate, which is also why collapsing worked there and expanding
  // did not). Only the bubble's own box may toggle it.
  const gut = await ev(`(() => { const c = document.getElementById('chat'),
      card = [...c.querySelectorAll('.msg.tool')][0], det = card.querySelector('details'),
      sum = card.querySelector('summary'), sb = sum.getBoundingClientRect();
    const x = Math.round(card.getBoundingClientRect().left) - 24, y = Math.round(sb.top + sb.height / 2);
    const hit = document.elementFromPoint(x, y);
    return { x, y, openBefore: det.open,
      inSummary: !!(hit && hit.closest && hit.closest('summary') === sum),
      cursor: hit ? getComputedStyle(hit).cursor : 'null', who: hit ? (hit.id || hit.tagName) : 'null' }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: gut.x, y: gut.y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: gut.x, y: gut.y, button: "left", clickCount: 1 });
  await sleep(250);
  const gutAfter = await ev(`(() => [...document.getElementById('chat').querySelectorAll('.msg.tool')][0]
    .querySelector('details').open)()`);
  const gutOk = !gut.inSummary && gut.cursor !== 'pointer' && gutAfter === gut.openBefore;
  console.log(`  gutter ao lado duma bolha aberta (x ${gut.x}, y ${gut.y}): alvo=${gut.who} cursor=${gut.cursor} dentroDoSummary=${gut.inSummary}; clique ali → open ${gut.openBefore}→${gutAfter} (queria: nada)`);
  const ok = atRest.done === 12 && atRest.running === 12 && parked.pinned
    && parked.tail <= parked.veil + 1 && parked.boxTail <= 1 && bright < 500 && gutOk;
  console.log(`  parked under the pinned bar: barAt=${parked.barAt} tail=${parked.tail}px (veil=${parked.veil}) boxTail=${parked.boxTail}px paintedBelow=${bright} bright px (want tail<=${parked.veil + 1}, boxTail<=1, ~0 painted below the veil)`);
  if (SHOTS) await shot("pin-parked");
  console.log(`  ${ok ? "OK — the pinned header releases at the veil; nothing but the fade survives under it, the resting room is unchanged, and the gutter beside an open bubble is not its header" : "PROBLEM — a strip of content still parks under the pinned header, the resting room moved, or the gutter toggles bubbles"}`);
  await ev(`closeAllTools = window.__realClose; chat.innerHTML=''; 1`);   // leave nothing for the next scenario
}

if (want("net")) {
  // Which images the shipped worker's banner asks for, read out of the worker
  // itself (never re-typed in the harness): those are exactly the images the
  // offline cache must hold, because a push that arrives with the tunnel down and
  // cannot fetch its icon draws the OS bell instead of pi. If showNotification is
  // ever pointed at another file and the cache list is not updated, this turns
  // red at the cache check instead of shipping a bell.
  const swTxt = readFileSync(path.join(ROOT, "static", "sw.js"), "utf8");
  const noteM = swTxt.match(/const NOTE_ICONS = \[([^\]]*)\]/);
  const noteList = noteM ? noteM[1].split(",").map(s => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean) : [];
  const bannerImgs = [...swTxt.matchAll(/(?:icon|badge): '([^']+\.(?:png|svg))'/g)].map(m => m[1]);
  // The worker's own ask has gone through a door since the inline-route change (imgFor()
  // picks a URL when our server answers, a data: URI when it does not), so the literal
  // "icon: '…'" scan finds NOTHING in sw.js — this half of the guard was passing on
  // app.js alone, which is the wrong reason (pointing the banner at a new file through
  // imgFor() would not have turned it red). Scan the DOOR, not only the field.
  for (const m of swTxt.matchAll(/imgFor\('([^']+\.(?:png|svg))'\)/g)) bannerImgs.push(m[1]);
  // both channels draw a banner: the worker's showTurn AND the page's notifyNow.
  // A drifted path in EITHER would cache a file the banner never asks for (or ask
  // for one the cache never holds), so the scan reads both files.
  const appTxt = readFileSync(path.join(ROOT, "static", "app.js"), "utf8");
  for (const m of appTxt.matchAll(/(?:icon|badge): '([^']+\.(?:png|svg))'/g)) bannerImgs.push(m[1]);
  bannerImgs.splice(0, bannerImgs.length, ...new Set(bannerImgs));   // one line per FILE
  const revM = swTxt.match(/const SW_REV = '([^']+)'/);
  // …and the manifest must DECLARE every image the page and the banner use, plus a
  // monochrome tier. An icon that nothing but a notification ever asks for is a
  // file Chrome never holds for the app (badge-96/128 were exactly that until
  // 2025-11-21: built by make_icons.py, listed in no manifest, so the status-bar
  // slot had nothing of ours to draw and fell back to the OS bell), and a manifest
  // that names a missing PNG is the same accident one file earlier.
  let man = null;
  try { man = JSON.parse(readFileSync(path.join(ROOT, "static", "manifest.webmanifest"), "utf8")); } catch (e) {}
  const manSrcs = man && Array.isArray(man.icons) ? man.icons.map(i => i.src) : [];
  const manOk = manSrcs.length >= 8
    && manSrcs.every(s => existsSync(path.join(ROOT, s.replace(/^\//, ""))))
    && man.icons.some(i => i.purpose === "monochrome")
    && bannerImgs.concat(noteList).every(p => manSrcs.indexOf(p) !== -1);
  // the link died while pi was IDLE: that used to be the unrecoverable case
  // (recovery was gated on "something is in flight")
  const net = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    let made = 0, closed = 0;
    const Real = window.EventSource;
    const Stub = function (url) { made++; return { url, readyState: 1, close() { closed++; this.readyState = 2; }, set onmessage(f) {}, set onerror(f) {} }; };
    Stub.CONNECTING = 0; Stub.OPEN = 1; Stub.CLOSED = 2;   // the app compares against EventSource.OPEN
    window.EventSource = Stub;
    // count the redraws: the rebuild itself must NOT refetch (see below)
    const gmOrig = postCommand;
    // count AND answer locally: pi_idle never replies, and an unanswered
    // get_messages arms sessionReady's reload ~30s later — a bomb that used
    // to land mid-way through whichever scenario happened to run then
    window.postCommand = (c, h) => {
      if (c && c.type === 'get_messages') {
        window.__gm = (window.__gm || 0) + 1;
        return h({ type: 'response', success: true, data: { messages: [] } });
      }
      return gmOrig(c, h);
    };
    // nothing at all is running — exactly the state the old code ignored
    streaming = false; busyEl = null; runningExec.clear(); liveThinking.clear();
    chat.innerHTML = '';
    renderMessage({ role: 'toolResult', toolCallId: 'Q1', toolName: 'bash', content: [{ type: 'text', text: 'x' }] });
    // a history tool call with no recorded duration = the run was cut short
    renderMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'Q9', name: 'bash', arguments: { command: 'sleep 99' } }] });
    const cutStat = chat.lastElementChild.querySelector('.tstat').textContent;
    // pretend the stream went quiet longer than three server pings
    lastEventAt = Date.now() - 99999;
    const before = { made, closed, stale: sseStale() };
    onVisibleAgain();          // the same entry point the phone's resume uses
    await wait(60);
    const after = { made, closed, fresh: !sseStale() };
    // the race that left a stale chat next to a healthy link: asking for the
    // redraw while the new EventSource is still handshaking means the answer is
    // broadcast into a link nobody is listening on yet. So the redraw waits for
    // that link's own 'hello'.
    const gmAtRebuild = window.__gm || 0;
    const wasPending = resyncOnHello !== null;
    handlePiEvent({ type: 'webpi', event: 'hello', running: true, cwd: '/tmp', sessionPath: null });
    await wait(200);
    const helloRan = { gmAtRebuild, gmAfter: window.__gm || 0, wasPending, cleared: resyncOnHello === null };
    // and the case with nobody touching the page: screen on, link dead,
    // no visibilitychange, no focus — only the supervisor can notice
    lastEventAt = Date.now() - 99999;
    const madeBeforeTick = made;
    await wait(9000);              // the supervisor ticks every 8s
    const tick = { madeBeforeTick, madeAfterTick: made };
    window.EventSource = Real;
    // a lifecycle line must not stay behind: the older one is taken out when the
    // link comes back, and the replacement fades on its own later
    chat.innerHTML = ''; stickBottom = true;
    const old = flashTemp('a reiniciar a ligacao…');
    await wait(50);
    const seenOld = chat.contains(old);
    setOffline('off'); clearOffline();     // the link is alive again
    await wait(900);
    // the bar must go back to the truth, not stay saying «no connection» under a
    // green dot (clearing the flag without repainting used to leave exactly that)
    const statusAfter = { txt: $('statusText').textContent, dot: $('status').classList.contains('on'), flag: offlineShown };
    const notices = [...chat.querySelectorAll('.msg.system')].map(e => e.textContent.trim());

    // a reload mid-turn: agent_start was broadcast to nobody and nothing
    // replays it — the busy line must come from get_state (isStreaming)
    const cmdOuter = window.postCommand;
    const stateStub = (streaming) => (c, cb) => {
      if (c.type === 'get_state') return cb({ type: 'response', success: true, data: {
        isStreaming: streaming, model: { name: 'm', provider: 'p', id: 'i', input: [] },
        thinkingLevel: 'off' } });
      if (c.type === 'get_available_thinking_levels') return cb({ type: 'response', success: true, data: { levels: ['off'] } });
      if (c.type === 'get_session_stats') return cb({ type: 'response', success: true, data: { tokens: {}, contextUsage: {} } });
      return cmdOuter(c, cb); };
    window.postCommand = stateStub(true);
    refreshState();
    await wait(120);
    const busyGrace = !chat.querySelector('.busy');   // grace first: no instant wink
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } });
    await wait(500);
    const busyNoFlash = !chat.querySelector('.busy'); // content within grace: never painted
    window.postCommand = stateStub(true);
    refreshState();
    await wait(550);
    const busyOn = !!chat.querySelector('.busy');     // turn still open: the line paints
    window.postCommand = stateStub(false);
    refreshState();
    await wait(150);
    const busyOff = !chat.querySelector('.busy');
    // the option-2 re-raise: a message that ends mid-turn must bring the
    // line back (grace first), and agent_settled must take it out for good
    window.postCommand = stateStub(true);
    handlePiEvent({ type: 'agent_start' });
    handlePiEvent({ type: 'message_end', message: { role: 'assistant',
      content: [{ type: 'text', text: 'uma bolha no meio do turno' }], usage: {} } });
    await wait(60);
    const busyEndGrace = !chat.querySelector('.busy');
    await wait(500);
    const busyEnd = !!chat.querySelector('.busy');
    window.postCommand = stateStub(false);
    handlePiEvent({ type: 'agent_settled', success: true });
    await wait(150);
    const busySettled = !chat.querySelector('.busy');

    // --- one moment = one notice, and a handshaking link is not a dead link ---
    // The resume storm (visibilitychange + pageshow + the 8s tick whose timer
    // expired while the page was frozen) used to rebuild the link two or three
    // times: every supervisor saw readyState CONNECTING on the link being built,
    // closed it and built another — hence «a restaurar ligação…» two or three
    // times in a row, and the socket churn behind it.
    const churnMade0 = made, churnClosed0 = closed;
    const Churn = function (url) {
      made++;
      const self = { url, readyState: 0, close() { closed++; this.readyState = 2; }, set onmessage(f) {}, set onerror(f) {} };
      setTimeout(() => { if (self.readyState === 0) self.readyState = 1; }, 400);  // the handshake lands
      return self;
    };
    Churn.CONNECTING = 0; Churn.OPEN = 1; Churn.CLOSED = 2;
    window.EventSource = Churn;
    chat.innerHTML = '';
    // A deferred redraw armed by an EARLIER scenario (resyncOnHello from its own link
    // rebuild) can land inside the 600 ms window below and print a notice line nobody
    // asked for. This step measures one storm it caused, so it defuses that one first
    // (AGENTS: a scenario counts and cleans only what it caused).
    resyncOnHello = false;
    lastEventAt = Date.now() - 99999;
    const sup = [superviseSSE(true, 'visible'), superviseSSE(true, 'tick'), superviseSSE(true, 'pageshow')];
    const built = made - churnMade0, closedNow = closed - churnClosed0;   // want 1 / 0
    const resyncLines = () => [...chat.querySelectorAll('.msg.system')]
      .filter((e) => e.dataset.kind === 'resync');      // the app's own key, not its words
    const notes = resyncLines().length;                                 // want 1
    await wait(600);                                                    // fake handshake lands
    const linkOpen = !!sse && sse.readyState === 1 && !sseStale();
    // The dedup only applies while that line IS the newest thing in the chat: once a bubble
    // lands under it, the moment is past and a new line is the truth. Asserted by IDENTITY
    // (what tempMsg answered with), never by counting lines in the chat: a count charges
    // this step for a line another scenario painted underneath — which is how this flag
    // read red for a year while the app behaved exactly as designed. So the step
    // establishes the precondition it measures (an act must set up its own state) and
    // reports what it had to drop, so contamination stays visible instead of silent.
    const stormLine = resyncLines()[0];
    let intruders = 0;
    while (chat.lastElementChild && chat.lastElementChild !== stormLine) {
      chat.lastElementChild.remove(); intruders++;
    }
    const again = flashTemp(T('resync_reconnect'), 'resync');
    const sameLine = again === stormLine;                    // want true: the countdown resets, no second line
    renderMessage({ role: 'user', content: 'outra coisa chegou abaixo', timestamp: Date.now() });
    const again2 = flashTemp(T('resync_reconnect'), 'resync');
    const newLine = again2 !== stormLine && resyncLines().length === 2;   // want true: a new moment, a new line
    window.EventSource = Stub;
    // --- the screen wake lock lives ONLY inside the turn window ---
    const wakeApi = 'wakeLock' in navigator;
    const rowShown = !$('wakeRow').hidden;                 // the row hides with no API
    const chkDefault = $('wakeChk').checked;               // on out of the box
    window.postCommand = stateStub(true);
    handlePiEvent({ type: 'agent_start' });
    await wait(250);
    const wakeHeld = !!wl;                                // the live lock (page global)
    const wakeMarkOn = $('wakeRow').classList.contains('holding');
    // a hidden window can never hold a screen lock (the UA takes it back), so the
    // guard must not even ask — that would be the app fighting the platform
    const visDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
                 || Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    wakeHold(false); wakeHold(true);
    await wait(200);
    const wakeHiddenRefused = !wl && !$('wakeRow').classList.contains('holding');
    if (visDesc) Object.defineProperty(document, 'visibilityState', visDesc);
    // switching the option off mid-turn must let go at once, not at settle
    $('wakeChk').checked = false; $('wakeChk').dispatchEvent(new Event('change'));
    const wakeOffNow = !wl && !$('wakeRow').classList.contains('holding');
    $('wakeChk').checked = true; $('wakeChk').dispatchEvent(new Event('change'));
    window.postCommand = stateStub(false);
    handlePiEvent({ type: 'agent_settled', success: true });
    await wait(250);
    const wakeReleased = !wl && !$('wakeRow').classList.contains('holding');
    const warned = wlWarned;                              // set at most once, ever
    window.postCommand = cmdOuter;

    // staged chips -> the same full-size stage; the arrows walk the pending
    // list and the context strip quotes the draft being typed (there is no
    // owning message yet). The X must still only delete.
    const GIF1 = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    attachImgs = [
      { data: '', mimeType: 'image/gif', thumb: GIF1, name: 'um.gif' },
      { data: '', mimeType: 'image/gif', thumb: GIF1, name: 'dois.gif' }];
    renderChips();
    $('input').value = 'rascunho ainda a ser escrito';
    const chipIm = document.querySelector('#attachBox .chip img');
    const handCursor = getComputedStyle(chipIm).cursor;
    chipIm.click();
    const stagedOpen = $('lightbox').classList.contains('show');
    const stagedSlides = $('lbTrack').children.length;   // the 2 pending, not the chat's set
    lbNav(1);
    await wait(400);
    const stagedWalk = lbIdx === 1 && /rascunho ainda/.test($('lbCtx').textContent);
    const delShown = !$('lbDel').hidden;               // the stage offers delete (staged only)
    $('lbDel').click();                                // was at the last: back to the previous
    const delPrev = $('lightbox').classList.contains('show') &&
                    $('lbTrack').children.length === 1 && lbIdx === 0;
    $('lbDel').click();                                // the last one goes: preview closes
    await wait(280);
    const delClosed = !$('lightbox').classList.contains('show') && attachImgs.length === 0;
    // opening at the FIRST one: deleting must step to the follower that shifts into 0
    attachImgs = [
      { data: '', mimeType: 'image/gif', thumb: GIF1, name: 'um.gif' },
      { data: '', mimeType: 'image/gif', thumb: GIF1, name: 'dois.gif' }];
    renderChips();
    document.querySelectorAll('#attachBox .chip img')[0].click();
    $('lbDel').click();
    const delFwd = $('lightbox').classList.contains('show') &&
                   $('lbTrack').children.length === 1 && lbIdx === 0;
    closeLightbox();
    await wait(300);
    const stagedFreed = $('lbTrack').children.length === 0;
    const nBeforeX = attachImgs.length;
    document.querySelectorAll('#attachBox .chip .x')[0].click();
    const xStillDeletes = attachImgs.length === nBeforeX - 1;   // relative: the choreography leaves different counts
    // the stage opened from CHAT must never offer delete: history is append-only
    const dummy = document.createElement('img');
    dummy.className = 'att'; dummy.src = GIF1; chat.appendChild(dummy);
    openLightbox(dummy);
    const noDelForChat = $('lbDel').hidden;
    closeLightbox();
    await wait(230);
    dummy.remove(); updateGalleryBtn();
    attachImgs = []; renderChips(); $('input').value = '';

    // --- offline: the worker's shell cache, and what the chat window says when
    // there is no server. The trap this checks: once the shell is cached an
    // offline page LOADS, so the old auto-reload would fire again 900ms later,
    // forever — so the reload must only happen when a server answers /api/status.
    const BANNER = ${JSON.stringify(bannerImgs)};      // straight from the shipped worker
    const cKeys = await caches.keys();
    const shellName = cKeys.find(k => k.startsWith('webpi-shell'));
    const shellSet = shellName
      ? (await (await caches.open(shellName)).keys()).map(r => new URL(r.url).pathname) : [];
    const cachedShell = ['/', '/static/app.js', '/static/app.css',
      '/static/vendor/marked.umd.js', '/static/vendor/purify.min.js',
      '/static/vendor/diff.min.js', '/static/vendor/highlight.min.js'].every(p => shellSet.indexOf(p) !== -1);
    // the banner's own two images belong in this cache. Measured with a throwaway
    // CDP probe (a sandbox whose worker acks every same-origin GET its fetch
    // listener sees): a showNotification asks for icon-192.png and badge-96.png
    // and BOTH requests arrive in that fetch handler — so with the tunnel down the
    // cache is the only thing that can answer them, and a banner with no icon
    // draws the OS bell and reads as somebody else's app.
    const cachedBanner = BANNER.every(p => shellSet.indexOf(p) !== -1);
    // /api is never cached (that would be caching pi's answers), and neither is
    // any OTHER icon or the manifest: the offline cache stays at the shell plus
    // the banner
    const leaked = shellSet.filter(p =>
      p.indexOf('/api/') === 0
      || (/\.(png|svg|webmanifest)$/.test(p) && BANNER.indexOf(p) === -1));
    const pcReal = window.postCommand, fetchReal = window.fetch;
    const noServer = (u) => (String(u).indexOf('/api/') === 0)
      ? Promise.reject(new TypeError('offline')) : fetchReal(u);
    const failLink = (c, h) => h({ type: 'response', success: false, kind: 'link', error: 'no link' });
    // (1) empty chat + no server: the panel says it, and no reload happens
    chat.innerHTML = ''; BRANCH = null; BRANCH_CUT = 0; if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
    $('input').value = 'rascunho guardado';      // a reload would throw this away
    window.fetch = noServer; window.postCommand = failLink;
    sessionReady();
    await wait(1700);                           // well past the old 900ms auto-reload
    const panel = chat.querySelector('.offNote');
    const panelText = panel ? (panel.textContent || '').trim() : '';
    const panelShown = !!panel;
    // a button label is chrome, so like every other button here it starts with a
    // capital letter (the arrow in front of it is not a letter)
    const retryCaps = /^[^A-Za-z]*[A-Z]/.test(((panel && panel.querySelector('button')) || {}).textContent || '');
    const noReloadLoop = !!chat.querySelector('.offNote');   // a reload would have wiped it
    const barOffline = !$('status').classList.contains('on');
    // (2) the button is a SOFT retry: the server comes back, the panel goes, and
    // the page never reloaded — the draft is the proof
    window.fetch = fetchReal; window.postCommand = pcReal;
    if (panel) panel.querySelector('button').click();
    await wait(700);
    const draftSurvived = $('input').value === 'rascunho guardado';
    const panelGoneAfterRetry = !chat.querySelector('.offNote');
    // the bar keeps one authority: the link. The retry itself does not repaint it
    // (the 8s supervisor rebuilds the link, whose greeting does), so feeding that
    // greeting is the honest way to check the promise
    handlePiEvent({ event: 'hello', running: true, cwd: activeCwd, sessionPath: activeSession });
    await wait(250);
    const offlineFlag = offlineShown;                       // must be back to false
    // (3) a conversation already on screen is NEVER wiped to print «offline»
    chat.innerHTML = '';
    renderMessage({ role: 'user', content: 'conversa que ja estava no ecra', timestamp: Date.now() });
    window.fetch = noServer; window.postCommand = failLink;
    sessionReady();
    await wait(1200);
    const keptChat = /conversa que ja estava/.test(chat.textContent);
    const noPanelOverChat = !chat.querySelector('.offNote');
    window.fetch = fetchReal; window.postCommand = pcReal;
    $('input').value = '';

    const gap = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
    return { cutStat, before, after, helloRan, tick, seenOld, notices, statusAfter,
             busy: { busyGrace, busyNoFlash, busyOn, busyOff, busyEndGrace, busyEnd, busySettled },
             churn: { made: built, closed: closedNow, notes, supRest: [sup[1], sup[2]], linkOpen,
                      sameLine, newLine, intruders, wantNote: T('resync_reconnect') },
             wake: { wakeApi, rowShown, chkDefault, wakeHeld, wakeMarkOn,
                     wakeHiddenRefused, wakeOffNow, wakeReleased, warned },
             staged: { handCursor, stagedOpen, stagedSlides, stagedWalk, stagedFreed, xStillDeletes,
                       delShown, delPrev, delClosed, delFwd, noDelForChat },
             offline: { shellName, cachedShell, cachedBanner, leaked, panelShown, panelText, noReloadLoop,
                        barOffline, draftSurvived, panelGoneAfterRetry, offlineFlag,
                        keptChat, noPanelOverChat, retryCaps },
             gap: Math.round(gap),
             workerRev: (typeof WORKER_REV === 'undefined' ? null : WORKER_REV) };
  })()`;
  const q = await ev(net) || {};
  const b = q.before || {}, a = q.after || {};
  const ok = b.stale === true && a.made === b.made + 1 && a.fresh === true;  // the old socket was closed, a new one is live
  console.log("dead link, nothing running");
  console.log(`  tool call with no result in the file: ${JSON.stringify(q.cutStat)} (want "interrupted"/"interrompida")`);
  console.log(`  before resume: stale=${b.stale} (sources made ${b.made}, closed ${b.closed})`);
  console.log(`  after resume : stale=${!a.fresh} (sources made ${a.made}, closed ${a.closed})`);
  const t = q.tick || {};
  const okNotice = q.seenOld === true && q.notices && q.notices.length === 1 &&
    /resto|restaurad|restored/i.test(q.notices[0]) && q.gap === 0;
  console.log(`  notice lifecycle: old line present ${q.seenOld} → chat now holds ${JSON.stringify(q.notices)}, pageGap ${q.gap}`);
  const okTick = t.madeAfterTick > t.madeBeforeTick;
  console.log(`  screen on, nobody taps: sources made ${t.madeBeforeTick} → ${t.madeAfterTick} (want an increase)`);
  const h = q.helloRan || {};
  const okHello = h.gmAtRebuild === 0 && h.wasPending === true && h.gmAfter > h.gmAtRebuild && h.cleared === true;
  console.log(`  the redraw waits for the link: refetches at rebuild ${h.gmAtRebuild} (want 0), resync pending ${h.wasPending}, after its hello ${h.gmAfter} (want more), flag cleared ${h.cleared}`);
  const sa = q.statusAfter || {};
  const okStatus = sa.flag === false && !/no connection|sem liga/i.test(sa.txt || '') && (sa.dot === true || /stop|parad/i.test(sa.txt || ''));
  const bb = q.busy || {};
  console.log(`  status bar after: text ${JSON.stringify(sa.txt)}, dot on ${sa.dot}, offline flag ${sa.flag} (want: no offline words)`);
  console.log(`  busy line: grace first ${bb.busyGrace}, no flash on quick content ${bb.busyNoFlash}, shown while the turn is open ${bb.busyOn}, gone when settled ${bb.busyOff} (all want true)`);
  console.log(`  mid-turn silence: message_end re-raises after the grace ${bb.busyEndGrace && bb.busyEnd}, agent_settled ends it ${bb.busySettled} (all want true)`);
  const ch = q.churn || {};
  // at most one close: the dead link that started the whole thing. The link that
  // is still handshaking must never be closed by a second supervisor.
  const okChurn = ch.made === 1 && ch.closed <= 1 && ch.notes === 1 &&
    ch.supRest[0] === false && ch.supRest[1] === false && ch.linkOpen === true &&
    ch.sameLine === true && ch.newLine === true;
  console.log(`  resume storm  : links built ${ch.made} (want 1), closed ${ch.closed} (want 1: only the dead link), supervisors after the first ${JSON.stringify(ch.supRest)} (want [false,false]), notice lines ${ch.notes} (want 1), link open after the handshake ${ch.linkOpen}`);
  console.log(`  one notice    : asked again while it is the newest element -> SAME line ${ch.sameLine} (want true: its countdown resets, nothing added), asked again after something landed below -> NEW line ${ch.newLine} (want true: a past moment is not re-used); elements dropped to set that precondition up ${ch.intruders} (want 0 — above 0, another scenario painted under this one's line: reported now instead of charged to the app)`);
  const wk = q.wake || {};
  // headless Chromium may refuse the lock (no display policy): what must never
  // vary is that it is released at settle, never asked while hidden, and never
  // warned about more than once
  const okWake = wk.rowShown === wk.wakeApi && wk.chkDefault === true &&
    wk.wakeHiddenRefused === true && wk.wakeOffNow === true && wk.wakeReleased === true;
  console.log(`  wake lock : api ${wk.wakeApi}, row follows it ${wk.rowShown === wk.wakeApi}, default on ${wk.chkDefault}, held while the turn is open ${wk.wakeHeld} (marked ${wk.wakeMarkOn}), not asked while hidden ${wk.wakeHiddenRefused}, off switch releases now ${wk.wakeOffNow}, released at settle ${wk.wakeReleased}, warned ${wk.warned}`);
  const sb = q.staged || {};
  console.log(`  staged thumb: stage opens with the pending pair ${sb.stagedOpen === true && sb.stagedSlides === 2}, arrows walk it and quote the draft ${sb.stagedWalk}, bitmaps freed on close ${sb.stagedFreed}, the X still deletes ${sb.xStillDeletes}, cursor ${sb.handCursor} (wants the hand, not a magnifier)`);
  console.log(`  stage delete: shown for staged ${sb.delShown}, previous after deleting the last ${sb.delPrev}, next after deleting the first ${sb.delFwd}, closes when empty ${sb.delClosed}, never offered for chat images ${sb.noDelForChat} (all want true)`);
  const of_ = q.offline || {};
  const bannerOk = noteList.length >= 2 && bannerImgs.length >= 2
    && bannerImgs.every(p => noteList.indexOf(p) !== -1) && of_.cachedBanner === true;
  // the page asked THIS worker who it is, and got a warm cache back: without a
  // line like this in webpi.log a bell on the phone is undiagnosable (the push's
  // own ack cannot arrive when the link is down — which is why the push was asked
  // for in the first place)
  const wr = q.workerRev || {};
  const revOk = !!revM && wr.rev === revM[1] && wr.shell === of_.shellName
    && wr.total >= 9 && wr.cached === wr.total;
  const okOffline = of_.cachedShell === true && Array.isArray(of_.leaked) && of_.leaked.length === 0 &&
    of_.panelShown === true && of_.noReloadLoop === true && of_.barOffline === true &&
    of_.draftSurvived === true && of_.panelGoneAfterRetry === true && of_.offlineFlag === false &&
    of_.retryCaps === true &&
    of_.keptChat === true && of_.noPanelOverChat === true;
  // the install metadata. Chrome prints a deprecation warning on EVERY load
  // without the standard `mobile-web-app-capable`, while iOS below ~16.4 still
  // needs the apple- spelling to launch without browser chrome: the page has to
  // carry BOTH, and a «simplify» that drops one half is an invisible regression
  // (no console error, just a standalone launch that stops being standalone).
  // the a11y assertions need a real tool card, or they would pass on an empty
  // chat for the wrong reason — build one through the real producer
  await ev(`(() => { if (!chat.querySelector('.msg.tool')) {
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'NM1', toolName: 'bash', contentIndex: 0 } });
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'NM1', contentIndex: 0, toolCall: { id: 'NM1', name: 'bash', arguments: { command: 'make -j8' } } } });
    } return 1; })()`);
  await sleep(150);
  const metas = await ev(`(() => ({ std: !!document.querySelector('meta[name="mobile-web-app-capable"][content="yes"]'),
    apple: !!document.querySelector('meta[name="apple-mobile-web-app-capable"][content="yes"]'),
    statusbar: !!document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]'),
    manifest: !!document.querySelector('link[rel="manifest"]'),
    // a caption that names no field is an unlabelled control: «Enter key» used to
    // be a <label> with no control and no for, so the <select> had NO name
    selLabels: [...(document.getElementById('enterMode').labels || [])].length,
    // a <summary>'s name is its contents — which include the ⋯ and the 🔧. The
    // name is pointed at the two words that ARE the label instead, by id.
    sumName: (() => { const s = document.querySelector('.msg.tool summary'); if (!s) return { none: true };
      const ids = (s.getAttribute('aria-labelledby') || '').trim().split(/\\s+/).filter(Boolean);
      return { refs: ids.length, raw: s.getAttribute('aria-labelledby'),
        resolved: ids.map(i => { const e = document.getElementById(i); return e ? (e.tagName.toLowerCase() + '.' + e.className + (s.contains(e) ? '' : ' OUTSIDE')) : 'missing'; }),
        sumHtml: s.innerHTML.slice(0, 120),
        inside: ids.length > 0 && ids.every(i => { const e = document.getElementById(i); return e && s.contains(e) }),
        glyphHidden: !!(s.querySelector('.ic') && s.querySelector('.ic').getAttribute('aria-hidden') === 'true'),
        kebabNamed: !!document.querySelector('.msg.tool .kebab').getAttribute('aria-label') }; })(),
    theme: !!document.querySelector('meta[name="theme-color"]') }))()`) || {};
  const okMetas = metas.std === true && metas.apple === true && metas.manifest === true && metas.theme === true
    && metas.selLabels >= 1 && metas.sumName && !metas.sumName.none
    && metas.sumName.refs === 2 && metas.sumName.inside === true && metas.sumName.glyphHidden === true
    && metas.sumName.kebabNamed === true;
  console.log(`  install metas : standard mobile-web-app-capable ${metas.std}, apple- variant ${metas.apple}, status-bar ${metas.statusbar}, manifest ${metas.manifest}, theme-color ${metas.theme} (want the two capable ones true — both, not one)`);
  console.log(`  named controls: #enterMode labels ${metas.selLabels} (want ≥1); tool summary names itself by ${metas.sumName && metas.sumName.refs} refs inside itself: ${metas.sumName && metas.sumName.inside}, decorative icon hidden ${metas.sumName && metas.sumName.glyphHidden}, ⋯ has a name ${metas.sumName && metas.sumName.kebabNamed}`);
  console.log(`                                    : aria-labelledby=${JSON.stringify(metas.sumName && metas.sumName.raw)} → ${JSON.stringify(metas.sumName && metas.sumName.resolved)}; summary html ${JSON.stringify(metas.sumName && metas.sumName.sumHtml)}`);
  console.log(`  offline shell : cache "${of_.shellName}" holds the 7 shell files ${of_.cachedShell} + the banner images ${of_.cachedBanner} (NOTE_ICONS ${JSON.stringify(noteList)}, the banner asks for ${JSON.stringify(bannerImgs)}); nothing from /api or the other icons leaked in ${JSON.stringify(of_.leaked)} (want [])`);
  console.log(`  worker revision: the page asked its own worker → ${JSON.stringify(wr)} (want rev ${JSON.stringify(revM && revM[1])}, the same cache name, every file warm)`);
  console.log(`  manifest icons : ${manSrcs.length} declared, todos existem ${manSrcs.every(s => existsSync(path.join(ROOT, s.replace(/^\//, ""))))}, tem monochrome ${man.icons && man.icons.some(i => i.purpose === "monochrome")}, e as imagens do banner estão todas declaradas ${bannerImgs.concat(noteList).every(p => manSrcs.indexOf(p) !== -1)} (${JSON.stringify([...new Set(bannerImgs.concat(noteList))])}) (want 8+/true/true/true — an undeclared icon is a file Chrome never holds for the app)`);
  console.log(`  offline chat  : panel in an empty chat ${of_.panelShown} ${JSON.stringify(of_.panelText)}, label of the button starts capitalized ${of_.retryCaps}, bar offline ${of_.barOffline}, and NO reload loop ${of_.noReloadLoop}; the button is a soft retry — draft kept ${of_.draftSurvived}, panel cleared ${of_.panelGoneAfterRetry}, offline flag back to ${of_.offlineFlag}; a chat already on screen is kept ${of_.keptChat} and never covered ${of_.noPanelOverChat} (all want true)`);
  const netFlags = {
    ok, okTick, okNotice, okHello, okStatus,
    busy: bb.busyGrace === true && bb.busyNoFlash === true && bb.busyOn === true
      && bb.busyOff === true && bb.busyEndGrace === true && bb.busyEnd === true
      && bb.busySettled === true,
    okWake, okChurn,
    stage: sb.stagedOpen === true && sb.stagedSlides === 2 && sb.stagedWalk === true
      && sb.stagedFreed === true && sb.xStillDeletes === true && sb.handCursor === 'pointer'
      && sb.delShown === true && sb.delPrev === true && sb.delFwd === true
      && sb.delClosed === true && sb.noDelForChat === true,
    okOffline, bannerOk, revOk, manOk, okMetas,
  };
  // a verdict made of 17 conjunctions and no flags line is a PROBLEM line nobody can
  // read: the run says «no rebuild, redraw not deferred, bar left offline…» and every
  // prose line above says true. So the flags are printed, and for the ones that came
  // back false, the raw object the flag was computed from.
  const netRaw = { ok: [b, a], okTick: t, okNotice: q, okHello: h, okStatus: sa, busy: bb,
    okWake: wk, okChurn: ch, stage: sb, okOffline: of_,
    bannerOk: { noteList, bannerImgs, cachedBanner: of_.cachedBanner },
    revOk: { want: revM && revM[1], got: wr, shell: of_.shellName },
    manOk: { declared: manSrcs.length, monochrome: !!(man.icons && man.icons.some((i) => i.purpose === "monochrome")), bannerIn: bannerImgs.concat(noteList).every((p) => manSrcs.indexOf(p) !== -1) },
    okMetas: metas };
  const netBad = Object.entries(netFlags).filter(([, v]) => v !== true).map(([k]) => k);
  console.log("  flags      : " + Object.entries(netFlags).map(([k, v]) => k + '=' + v).join(' '));
  if (netBad.length) {
    console.log("  cru        : " + netBad.map((k) => k + '=' + JSON.stringify(netRaw[k])).join('\n               '));
  }
  console.log(`  ${netBad.length === 0 ? "OK — a quiet dead link is rebuilt, the redraw waits for its hello, the bar goes back to the truth, the busy line survives a reload, and no notice stays behind" : "PROBLEM — no rebuild, redraw not deferred, bar left offline, notice or busy line left behind, or the reader moved"}`);
}

if (want("merge")) {
  // live, a tool call and its output are ONE card; the file stores them as two
  // messages, so the reload used to show «bash» + «resultado» side by side
  const mg = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    HIST_TOOLS = new Map([['M1', 8000], ['M2', 1500]]);
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    const asst = (id, cmd) => ({ role: 'assistant', timestamp: Date.now(), content: [
      { type: 'toolCall', id, name: 'bash', arguments: { command: cmd } }] });
    const res = (id, txt, err) => ({ role: 'toolResult', toolCallId: id, isError: !!err,
      timestamp: Date.now(), content: [{ type: 'text', text: txt }] });
    // a) the ordinary order: the call first, the result right after
    renderMessage(asst('M1', 'ls -l'));
    renderMessage(res('M1', 'a.txt' + String.fromCharCode(10) + 'b.txt'));
    await wait(150);
    // a history card is LAZY and carries no body at all, so every box read has to
    // survive its own absence: the merge is proved by ONE card holding BOTH the
    // call's args and the result's DATA; the paint arrives with the first open
    const txt = (el, sel) => { const b = el && el.querySelector(sel); return b ? b.textContent : ''; };
    const one = (sel) => {
      const c = chat.querySelector(sel);
      const data = { cards: chat.querySelectorAll('.msg.tool').length,
        lazy: !!(c && c.__lazy),
        boxesClosed: c ? c.querySelectorAll('.tbox').length : -1,
        dataArgs: !!(c && c.__entry && c.__entry.args && Object.keys(c.__entry.args).length),
        dataResult: !!(c && (c.__fullResult || (c.__lazy && c.__lazy.result != null))),
        paintedBefore: !!(txt(c, '.tres').trim() || txt(c, '.targs').trim()) };
      if (c) c.querySelector('summary').click();          // open it: materialize builds + paints
      return Object.assign(data, {
        hasArgs: !!txt(c, '.targs').trim(),
        hasResult: !!txt(c, '.tres').trim(),
        boxesOpen: c ? c.querySelectorAll('.tbox').length : -1,
        divider: !!(c && c.classList.contains('hasres')),
        openable: !!(c && c.querySelector('details')),
        stat: c ? c.querySelector('.tstat').textContent.trim() : '',
        full: (c && c.__fullResult || '').length });
    };
    const ordered = one('.msg.tool');
    // b) the pager's order: the result is on screen before its call is paged in
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    renderMessage(res('M2', 'output antes da chamada'));
    const orphanCards = chat.querySelectorAll('.msg.tool').length;
    renderMessage(asst('M2', 'cat f'));
    await wait(150);
    const late = one('.msg.tool');
    // c) a result with no call at all keeps its own card
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    renderMessage(res(null, 'sem correspondente'));
    await wait(120);
    const oc = chat.querySelector('.msg.tool');
    const orphanOnly = { cards: chat.querySelectorAll('.msg.tool').length,
      title: (oc && oc.querySelector('summary b') || {}).textContent || '',
      lazy: !!(oc && oc.__lazy), dataResult: !!(oc && oc.__fullResult),
      boxesClosed: oc ? oc.querySelectorAll('.tbox').length : -1,
      paintedBefore: !!txt(oc, '.tres').trim() };
    if (oc) oc.querySelector('summary').click();      // open: the text arrives
    await wait(120);
    orphanOnly.hasResult = !!txt(oc, '.tres').trim();
    orphanOnly.boxesOpen = oc ? oc.querySelectorAll('.tbox').length : -1;
    return { ordered, orphanCards, late, orphanOnly }; })()`;
  const m = await ev(mg) || {};
  const ok1 = m.ordered && m.ordered.cards === 1 && m.ordered.hasArgs && m.ordered.hasResult
    && m.ordered.divider && /8/.test(m.ordered.stat)
    && m.ordered.lazy && m.ordered.dataArgs && m.ordered.dataResult && !m.ordered.paintedBefore;
  const ok2 = m.orphanCards === 1 && m.late && m.late.cards === 1 && m.late.hasArgs && m.late.hasResult
    && m.late.dataResult && m.late.boxesClosed === 0 && m.late.boxesOpen === 2;
  const ok3 = m.orphanOnly && m.orphanOnly.cards === 1 && /resultado|result/i.test(m.orphanOnly.title)
    && m.orphanOnly.dataResult && m.orphanOnly.lazy && !m.orphanOnly.paintedBefore && m.orphanOnly.hasResult
    && m.orphanOnly.boxesClosed === 0 && m.orphanOnly.boxesOpen === 2;
  console.log("reload: call and output in one card");
  console.log(`  call then result : ${m.ordered && m.ordered.cards} card, args ${m.ordered && m.ordered.hasArgs}, output ${m.ordered && m.ordered.hasResult}, divider ${m.ordered && m.ordered.divider}, stat ${JSON.stringify(m.ordered && m.ordered.stat)}`);
  console.log(`                     lazy: data args ${m.ordered && m.ordered.dataArgs}, data result ${m.ordered && m.ordered.dataResult}, still lazy ${m.ordered && m.ordered.lazy}, painted before opening ${m.ordered && m.ordered.paintedBefore}, full ${(m.ordered && m.ordered.full) || 0} chars`);
  console.log(`                     boxes while closed ${m.ordered && m.ordered.boxesClosed} → after the first open ${m.ordered && m.ordered.boxesOpen} (want 0 → 2: the whole body structure is built by materialize)`);
  console.log(`  result first     : ${m.orphanCards} card alone → after the call is paged in: ${m.late && m.late.cards} card (args ${m.late && m.late.hasArgs}, output ${m.late && m.late.hasResult}, data result ${m.late && m.late.dataResult})`);
  console.log(`  no matching call : ${m.orphanOnly && m.orphanOnly.cards} card titled ${JSON.stringify(m.orphanOnly && m.orphanOnly.title)} (lazy ${m.orphanOnly && m.orphanOnly.lazy}, painted before ${m.orphanOnly && m.orphanOnly.paintedBefore}, painted after opening ${m.orphanOnly && m.orphanOnly.hasResult})`);
  console.log(`  ${ok1 && ok2 && ok3 ? "OK — the reload looks like what was watched live" : "PROBLEM — still split, or the pair was lost"}`);
}

if (want("shell")) {
  // a bash card must read as a command, not as the JSON around it: pi's args are
  // { command, timeout? } (timeout in seconds) and the JSON hides the command
  // behind quotes and \n escapes
  const sh = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const Q = String.fromCharCode(39), NL = String.fromCharCode(92) + 'n', LF = String.fromCharCode(10);
    chat.innerHTML = '';
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'B1', toolName: 'bash', contentIndex: 1 } });
    for (const frag of ['{"comma', 'nd": "python3 - <<' + Q + 'PY' + Q + NL + 'print(', '1)' + NL + Q, '", "timeout": 300}'])
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', id: 'B1', contentIndex: 1, delta: frag } });
    await wait(220);
    const c0 = chat.querySelector('.msg.tool');
    const mid = { cap: c0.querySelector('.insep').textContent.trim(),
      json: c0.querySelector('.targs').textContent.indexOf('"command"') >= 0 };
    const CMD = 'python3 - <<' + Q + 'PY' + Q + LF + 'print(1)' + LF;
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'B1', contentIndex: 1,
      toolCall: { id: 'B1', name: 'bash', arguments: { command: CMD, timeout: 300 } } } });
    await wait(120);
    const c = chat.querySelector('.msg.tool');
    const fin = { cap: c.querySelector('.insep').textContent.trim(),
      lines: c.querySelector('.targs').textContent.split(LF).length,
      json: c.querySelector('.targs').textContent.indexOf('"command"') >= 0,
      top: c.querySelector('.targs').scrollTop === 0 };
    // a tool the table does not know keeps its JSON (an unknown shape deserves the
    // honest dump, not a guess at what its fields mean), but still gets a caption
    renderMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'R1', name: 'grep', arguments: { path: 'a.js', limit: 50 } }] });
    await wait(120);
    const last = chat.querySelectorAll('.msg.tool')[1];
    // a history card is lazy: it carries NO body at all, so the caption and the
    // JSON arrive with materialize — both halves are asserted
    const bx = (el, sel) => { const b = el && el.querySelector(sel); return b ? b.textContent : ''; };
    const lazyFirst = { cap: bx(last, '.insep').trim(),
      json: bx(last, '.targs').indexOf('"path"') >= 0,
      boxes: last.querySelectorAll('.tbox').length };
    materialize(last);
    await wait(120);
    const other = { cap: bx(last, '.insep').trim(),
      json: bx(last, '.targs').indexOf('"path"') >= 0,
      boxes: last.querySelectorAll('.tbox').length };
    // a write is a DOCUMENT, not JSON: while the model types it the raw fragment is
    // args JSON, so the file arrived buried in quotes with every newline written as a
    // literal backslash-n. The box must show the text with real newlines, under «Conteúdo».
    const FILE = 'alpha' + LF + 'beta beta beta' + LF + 'gamma';
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'W1', toolName: 'write', contentIndex: 3 } });
    for (const frag of ['{"path": "a.txt", "', 'content": "alpha', NL + 'beta beta beta', NL + 'gam', 'ma', '", "x": 1}'])
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', id: 'W1', contentIndex: 3, delta: frag } });
    await wait(220);
    const cards = () => [...chat.querySelectorAll('.msg.tool')];
    const wc = () => cards()[cards().length - 1].querySelector('.targs');
    const wmid = { cap: cards()[cards().length - 1].querySelector('.insep').textContent.trim(),
      lines: wc().textContent.split(LF).length,
      escaped: wc().textContent.indexOf(NL) >= 0,        // a literal backslash-n still on screen
      json: wc().textContent.indexOf('"content"') >= 0,
      tail: wc().textContent.split(LF).pop() === 'gamma' };
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'W1', contentIndex: 3,
      toolCall: { id: 'W1', name: 'write', arguments: { path: 'a.txt', content: FILE } } } });
    await wait(120);
    const wfin = { cap: cards()[cards().length - 1].querySelector('.insep').textContent.trim(),
      lines: wc().textContent.split(LF).length,
      escaped: wc().textContent.indexOf(NL) >= 0,
      json: wc().textContent.indexOf('{"path"') >= 0,
      top: wc().scrollTop === 0,
      full: wc().textContent === FILE };
    // a read is neither a command nor a document: it is a handful of scalars, so a
    // labelled list says everything the JSON object said — and the WORDS of that list
    // are chrome we draw, so they follow the language while the values (pi's) never do
    const D = String.fromCharCode(8226);        // the floating dot, not a hyphen
    renderMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'R2', name: 'read',
      arguments: { path: 'a.txt', offset: 1500, limit: 30 } }] });
    await wait(120);
    const rcards = [...chat.querySelectorAll('.msg.tool')];
    const rc = rcards[rcards.length - 1];
    const rz = () => { const b = rc.querySelector('.targs'); return b ? b.textContent : ''; };
    const rlines = (t) => {
      if (!t) return { n: 0, dots: 0, sameCol: false, json: false };
      const L = t.split(LF), cols = [];
      for (const x of L) {
        if (x.slice(0, 1) !== D) return { n: L.length, dots: 0, sameCol: false, json: t.indexOf('{') >= 0 };
        let k = x.indexOf(':') + 1; while (x[k] === ' ') k++;
        cols.push(k);
      }
      return { n: L.length, dots: L.length, sameCol: cols.every((v) => v === cols[0]),
        json: t.indexOf('{') >= 0, vals: t.indexOf('a.txt') >= 0 && t.indexOf('1500') >= 0, raw: t };
    };
    const rlazy = { empty: rz() === '', boxes: rc.querySelectorAll('.tbox').length };
    materialize(rc);
    await wait(120);
    const rows = rlines(rz());
    const sel = document.getElementById('langSel'); sel.value = 'pt'; sel.dispatchEvent(new Event('change'));
    await wait(150);
    const pt = [...document.querySelectorAll('.msg.tool .insep')].map(e => e.textContent.trim());
    const rowsPt = rlines(rz());
    sel.value = 'en'; sel.dispatchEvent(new Event('change'));
    await wait(150);
    const rowsBack = rlines(rz());
    // an edit while it is typed is not JSON either: its two blocks are shown as far as
    // they go (no diff yet — nothing is complete enough to diff), and the coloured diff
    // lands, as before, the moment the args are complete
    const OLD = 'alpha' + LF + 'beta', NEW = 'ALPHA' + LF + 'beta';
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'E1', toolName: 'edit', contentIndex: 4 } });
    for (const frag of ['{"path": "a.txt", "ed', 'its": [{"oldText": "alpha', NL + 'bet', 'a", "newText": "ALPHA', NL + 'beta"}]}'])
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', id: 'E1', contentIndex: 4, delta: frag } });
    await wait(240);
    const ec = () => { const cs = cards(); return cs[cs.length - 1]; };
    const et = () => { const b = ec().querySelector('.targs'); return b ? b.textContent : ''; };
    const emid = { cap: ec().querySelector('.insep').textContent.trim(), json: et().indexOf('{') >= 0,
      escaped: et().indexOf(NL) >= 0, dot: et().indexOf(D) >= 0,
      old: et().indexOf('alpha' + LF + 'beta') >= 0, neo: et().indexOf('ALPHA' + LF + 'beta') >= 0,
      enCap: et().indexOf('Old:') >= 0 && et().indexOf('New:') >= 0, lines: et().split(LF).length,
      shown: et().split(LF) };
    // …and a language swap while it is still being typed moves only the captions
    const sel2 = document.getElementById('langSel'); sel2.value = 'pt'; sel2.dispatchEvent(new Event('change'));
    await wait(160);
    const emidPt = { cap: ec().querySelector('.insep').textContent.trim(),
      ptCap: et().indexOf('Antigo:') >= 0 && et().indexOf('Novo:') >= 0,
      blocksKept: et().indexOf('alpha' + LF + 'beta') >= 0 && et().indexOf('ALPHA' + LF + 'beta') >= 0,
      shown: et().split(LF) };
    sel2.value = 'en'; sel2.dispatchEvent(new Event('change'));
    await wait(160);
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'E1', contentIndex: 4,
      toolCall: { id: 'E1', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: OLD, newText: NEW }] } } } });
    await wait(160);
    const dif = ec().querySelector('.tdiff');
    const efin = { tdiff: !!dif, targsGone: !ec().querySelector('.targs'),
      draftCleared: ec().__draftRaw === undefined,
      cap: ec().querySelector('.insep').textContent.trim(),
      txt: dif ? dif.textContent : '',
      del: dif ? dif.textContent.indexOf('−') >= 0 : false,
      add: dif ? dif.textContent.indexOf('+') >= 0 : false };
    // a scalar-only tool (read) while it is being typed must not be JSON either: its
    // rows arrive as the values arrive. This is the live door (toolcall_start +
    // toolcall_delta), which is a DIFFERENT writer from the history one above -- and
    // the one that shipped the photographed complaint («read README.md / Argumentos:
    // {\"path\": \".../README.md\"}» with no bullet at all).
    const rlive = [];
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'R9', toolName: 'read', contentIndex: 5 } });
    const rz2 = () => { const cs = cards(); return cs[cs.length - 1]; };
    const rt = () => { const b = rz2().querySelector('.targs'); return b ? b.textContent : ''; };
    for (const frag of ['{"path": "/home/ze/a.txt', '", "offset": 150', '0, "limit": 30}']) {
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', id: 'R9', contentIndex: 5, delta: frag } });
      await wait(90);
      const t = rt();
      rlive.push({ rows: t.split(LF).length, dots: t.split(D).length - 1, json: t.indexOf('{') >= 0,
                   quote: t.indexOf(String.fromCharCode(34)) >= 0, cap: (rz2().querySelector('.insep') || {}).textContent,
                   shown: t.split(LF) });
    }
    // a language swap while the args are still arriving moves the WORDS, never pi's values
    const sel3 = document.getElementById('langSel'); sel3.value = 'pt'; sel3.dispatchEvent(new Event('change'));
    await wait(160);
    const rmidPt = { cap: (rz2().querySelector('.insep') || {}).textContent, raw: rt(),
      ptWords: rt().indexOf('Ficheiro:') >= 0 && rt().indexOf('Linhas:') >= 0,
      vals: rt().indexOf('/home/ze/a.txt') >= 0 && rt().indexOf('1500') >= 0 && rt().indexOf('30') >= 0 };
    sel3.value = 'en'; sel3.dispatchEvent(new Event('change'));
    await wait(160);
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', id: 'R9', contentIndex: 5,
      toolCall: { id: 'R9', name: 'read', arguments: { path: '/home/ze/a.txt', offset: 1500, limit: 30 } } } });
    await wait(160);
    const rfin = { rows: rt().split(LF).length, dots: rt().split(D).length - 1, json: rt().indexOf('{') >= 0,
      draft: rz2().__draftFields !== undefined, fields: rz2().__fields !== undefined, raw: rt() };
    // an argument the table does not know must NOT vanish quietly while it is typed:
    // the card keeps the honest JSON, exactly like a finished one does
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'R8', toolName: 'read', contentIndex: 6 } });
    handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', id: 'R8', contentIndex: 6,
      delta: '{"path": "a.txt", "fast": tr' } });
    await wait(120);
    const rukn = (() => { const cs = cards(); const c = cs[cs.length - 1]; const b = c.querySelector('.targs');
      const t = b ? b.textContent : '';
      return { dot: t.indexOf(D) >= 0, json: t.indexOf('{') >= 0, kept: t.indexOf('fast') >= 0 }; })();
    return { mid, fin, other, lazyFirst, wmid, wfin, rlazy, rows, rowsPt, rowsBack, emid, emidPt, efin,
             rlive, rmidPt, rfin, rukn, pt }; })()`;
  const q = await ev(sh) || {};
  const m = q.mid || {}, f = q.fin || {}, o = q.other || {};
  const ok = /Command/.test(m.cap) && /5m/.test(m.cap) && m.json === false
    && /timeout of 5m/.test(f.cap) && f.lines >= 3 && f.json === false && f.top === true
    && /Arguments:/.test(o.cap) && o.json === true
    && (q.lazyFirst || {}).cap === '' && (q.lazyFirst || {}).json === false   // closed history card: no body yet
    && (q.lazyFirst || {}).boxes === 0 && (q.other || {}).boxes === 2          // materialize built the structure
    && /File content/.test((q.wmid || {}).cap) && q.wmid.lines >= 3 && q.wmid.escaped === false
    && q.wmid.json === false && q.wmid.tail === true                          // typed live: real newlines, the newest line in sight
    && /File content/.test((q.wfin || {}).cap) && q.wfin.full === true && q.wfin.lines === 3
    && (q.wfin || {}).escaped === false && (q.wfin || {}).json === false && (q.wfin || {}).top === true
    && (q.rlazy || {}).empty === true && (q.rlazy || {}).boxes === 0            // a closed history card paints no rows at all
    && (q.rows || {}).n === 3 && (q.rows || {}).dots === 3 && (q.rows || {}).sameCol === true
    && (q.rows || {}).json === false && (q.rows || {}).vals === true            // a list, aligned, values untouched
    && (q.rowsPt || {}).n === 3 && (q.rowsPt || {}).dots === 3 && (q.rowsPt || {}).sameCol === true
    && (q.rowsPt || {}).vals === true                                          // pt words, pi's values
    && ((q.rowsPt || {}).raw || '').indexOf('Ficheiro:') >= 0
    && ((q.rowsPt || {}).raw || '').indexOf('Linhas:') >= 0                    // the WORDS moved to Portuguese
    && ((q.rowsBack || {}).raw || '').indexOf('File:') >= 0
    && ((q.rowsBack || {}).raw || '').indexOf('Lines:') >= 0                   // and back to English
    && /Edits:/.test((q.emid || {}).cap) && (q.emid || {}).json === false       // typed live: no JSON, two labelled blocks
    && (q.emid || {}).escaped === false && (q.emid || {}).dot === true
    && (q.emid || {}).old === true && (q.emid || {}).neo === true               // both blocks, with real newlines
    && (q.emid || {}).enCap === true
    && /Edições:/.test((q.emidPt || {}).cap) && (q.emidPt || {}).ptCap === true
    && (q.emidPt || {}).blocksKept === true                                    // a swap moves the captions, not pi's text
    && (q.efin || {}).tdiff === true && (q.efin || {}).targsGone === true       // the diff lands at toolcall_end
    && (q.efin || {}).draftCleared === true && (q.efin || {}).del === true && (q.efin || {}).add === true
    && (q.rowsBack || {}).n === 3 && (q.rowsBack || {}).sameCol === true        // and back again, intact
    && (q.rlive || []).length === 3
    && (q.rlive || []).every(x => x.json === false && x.quote === false && x.dots === x.rows && x.dots >= 1)
    && (q.rlive || [])[0] && (q.rlive || [])[0].rows === 1                      // the first value alone
    && (q.rlive || [])[2] && (q.rlive || [])[2].rows === 3                      // all three, as they arrive
    && /^Arguments:/.test(((q.rlive || [])[0] || {}).cap || '')                  // the caption is there from the first row
    && (q.rmidPt || {}).ptWords === true && (q.rmidPt || {}).vals === true       // a swap mid-typing: words move, values stay
    && (q.rfin || {}).rows === 3 && (q.rfin || {}).dots === 3 && (q.rfin || {}).json === false
    && (q.rfin || {}).draft === false && (q.rfin || {}).fields === true          // the finished args own the box now
    && (q.rukn || {}).json === true && (q.rukn || {}).kept === true              // an unknown arg keeps the JSON, never dropped
    && (q.rukn || {}).dot === false
    && (q.pt || []).some(x => /^Comando \(com timeout em 5m\):$/.test(x))
    && (q.pt || []).some(x => /^Argumentos:/.test(x))
    && (q.pt || []).some(x => x === 'Conteúdo do ficheiro:');
  console.log("bash args shown as a command");
  console.log(`  while typing : ${JSON.stringify(m.cap)} — JSON left? ${m.json}`);
  console.log(`  final        : ${JSON.stringify(f.cap)} — ${f.lines} lines, JSON left? ${f.json}, box at top: ${f.top}`);
  console.log(`  other tool   : ${JSON.stringify(o.cap)} — JSON kept: ${o.json}`);
  const wm = q.wmid || {}, wf = q.wfin || {};
  console.log(`  write typing : ${JSON.stringify(wm.cap)} — ${wm.lines} lines, literal \\n left? ${wm.escaped}, JSON left? ${wm.json}, newest line shown: ${wm.tail}`);
  console.log(`  write final  : ${JSON.stringify(wf.cap)} — ${wf.lines} lines, whole file byte-identical? ${wf.full}, literal \\n left? ${wf.escaped}, box at top: ${wf.top}`);
  console.log(`  read rows  : ${JSON.stringify((q.rows || {}).n)} rows, dots ${JSON.stringify((q.rows || {}).dots)}, values aligned: ${(q.rows || {}).sameCol}, JSON left? ${(q.rows || {}).json}, values kept: ${(q.rows || {}).vals} (lazy first: empty ${(q.rlazy || {}).empty}, ${(q.rlazy || {}).boxes} boxes)`);
  console.log(`  rows in pt : ${JSON.stringify((q.rowsPt || {}).n)} rows aligned: ${(q.rowsPt || {}).sameCol}, values still pi's: ${(q.rowsPt || {}).vals}; back in en: ${(q.rowsBack || {}).n} rows aligned: ${(q.rowsBack || {}).sameCol}`);
  console.log(`  as shown   : ${JSON.stringify(((q.rowsPt || {}).raw || '').split(String.fromCharCode(10)))} (pt) and ${JSON.stringify(((q.rowsBack || {}).raw || '').split(String.fromCharCode(10)))} (en)`);
  console.log(`  edit draft : ${JSON.stringify((q.emid || {}).cap)} — JSON left? ${(q.emid || {}).json}, literal \\n left? ${(q.emid || {}).escaped}, ${(q.emid || {}).lines} lines, both blocks: ${(q.emid || {}).old}/${(q.emid || {}).neo}`);
  console.log(`  as drafted : ${JSON.stringify(q.emid && q.emid.shown)} (en) → ${JSON.stringify(q.emidPt && q.emidPt.shown)} (pt)`);
  console.log(`  read live  : ${JSON.stringify((q.rlive || []).map(x => x.rows + ' rows, dots ' + x.dots + ', JSON ' + x.json))} | caption ${(q.rlive || [])[0] && JSON.stringify((q.rlive || [])[0].cap)}`);
  console.log(`  ao escrever: ${JSON.stringify(((q.rlive || [])[2] || {}).shown)} (en) → ${JSON.stringify(((q.rmidPt || {}).raw || '').split(String.fromCharCode(10)))} (pt)`);
  console.log(`  read findo : ${(q.rfin || {}).rows} rows, dots ${(q.rfin || {}).dots}, JSON left? ${(q.rfin || {}).json}, draft cleared? ${(q.rfin || {}).draft === false}, __fields? ${(q.rfin || {}).fields}`);
  console.log(`  arg novo   : ${JSON.stringify(q.rukn)} (JSON kept, the unknown argument still visible)`);
  console.log(`  edit final : .tdiff ${(q.efin || {}).tdiff}, .targs gone ${(q.efin || {}).targsGone}, draft cleared ${(q.efin || {}).draftCleared}, −/+ lines ${(q.efin || {}).del}/${(q.efin || {}).add} (${JSON.stringify((q.efin || {}).txt)})`);
  console.log(`  in pt        : ${JSON.stringify(q.pt)}`);
  console.log(`  ${ok ? "OK — the command is the command, and the caption follows the language" : "PROBLEM — JSON still showing, or caption missing"}`);
}

if (want("named")) {
  // A brand-new session has no file yet (pi writes it at the first turn) and the
  // bridge never sees one: pi picked the name itself. So the box that names the
  // FILE stayed «(nova)» until the reader reopened the session — asked 2026-11-26.
  // get_state is the only authority that carries that path, and refreshState is the
  // one place that asks it.
  const named = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const realPost = window.postCommand;
    const SAVE = { cwd: activeCwd, sess: activeSession, last: LAST_ST.slice() };
    const FILE = '/tmp/nao-existe-ainda/2026-12-04T10-00-00-000Z_01a218d3.jsonl';
    let file = FILE;
    const ANSWERS = {
      get_state: () => ({ model: { id: 'test', input: [] }, thinkingLevel: 'off',
                          isStreaming: false, isCompacting: false,
                          sessionFile: file }),
      get_available_thinking_levels: () => ({ levels: ['off'] }),
      get_available_models: () => ({ models: [] }),
      get_session_stats: () => ({ tokens: {}, contextUsage: {} }),
      get_commands: () => ({ commands: [] }),
    };
    window.postCommand = (cmd, cb) => (ANSWERS[cmd.type])
      ? cb({ type: 'response', success: true, data: ANSWERS[cmd.type]() }) : realPost(cmd, cb);
    // the state a fresh «Nova sessão» leaves behind: pi running, no identity
    activeCwd = '/tmp/proj'; activeSession = null;
    updateStatus(true, activeCwd, null);
    await wait(150);
    const before = { info: document.getElementById('activeInfo').textContent.trim(),
                     sess: activeSession, ph: '(' + T('new_file') + ')', key: LAST_ST[2] };
    refreshState();
    await wait(300);
    const after = { info: document.getElementById('activeInfo').textContent.trim(),
                    sess: activeSession, key: LAST_ST[2],
                    base: FILE.split('/').pop() };
    // an identity the bridge CHOSE (the path it handed --session) is also the path
    // the sidebar row carries — pi's own spelling of it must not rewrite it
    file = '/tmp/proj/outro-ficheiro.jsonl';
    refreshState();
    await wait(300);
    const kept = { sess: activeSession, info: document.getElementById('activeInfo').textContent.trim() };
    window.postCommand = realPost;
    activeCwd = SAVE.cwd; activeSession = SAVE.sess;
    updateStatus(SAVE.last[0], SAVE.last[1], SAVE.last[2]);
    return { before, after, kept, lang: LANG }; })()`;
  const q = await ev(named, true) || {};
  const b = q.before || {}, a = q.after || {}, k = q.kept || {};
  const gotName = a.info === a.base && a.sess && a.sess.endsWith('.jsonl') && a.key === a.sess;
  const ok = b.info === b.ph && b.key === null && gotName
    && k.sess === a.sess && k.info === a.info;
  console.log("a new session names itself at once");
  console.log(`  before get_state: ${JSON.stringify(b.info)} (placeholder ${JSON.stringify(b.ph)}, identity ${JSON.stringify(b.key)})`);
  console.log(`  after  get_state: ${JSON.stringify(a.info)} — identity ${JSON.stringify(a.sess)}, replayable in LAST_ST: ${a.key === a.sess}`);
  console.log(`  a second answer with another path changes nothing: ${JSON.stringify(k.sess)} === ${JSON.stringify(a.sess)}`);
  console.log(`  ${ok ? "OK — the file name is pi's, adopted from get_state, never rewritten over a chosen one"
    : "PROBLEM — the box keeps saying «new» until the session is reopened"}`);
}

if (want("tables")) {
  // A markdown table squeezed into the bubble's width turns every column into a
  // narrow strip of wrapped words and the row alignment the table exists for is
  // gone (asked from a phone: «as tabelas ficam muito estreitas»). The WRAPPER
  // scrolls, the table keeps its natural width, a small one still fills the
  // bubble, and the page never gains a horizontal scrollbar of its own.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  const tbs = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10);
    const row = (n, w) => '| ' + Array.from({ length: n }, (_, i) => w + ' ' + (i + 1)).join(' | ') + ' |';
    const wide = row(6, 'coluna numero') + NL + Array.from({ length: 6 }, () => '|---').join('') + '|' + NL + row(6, 'celula comprida numero');
    const small = '| a | b |' + NL + '|---|---|' + NL + '| 1 | 2 |';
    const e1 = addMsgMd('assistant', '', wide, null);
    e1.classList.add('tblprobe');   // so --shots can crop to the fixture's own bubble
    const e2 = addMsgMd('assistant', '', small, null);
    await wait(300);
    const read = (el) => {
      // WITHOUT the app's rule there is no wrapper at all, and the probe would print
      // «nothing found»: fall back to the markdown box itself, so a mutation shows the
      // squeeze (the table's width == the box's width, nothing scrollable) instead of
      // a hole in the measurement.
      const w = el.querySelector('.mdscroll') || el.querySelector('.md');
      const t = w && w.querySelector('table');
      if (!w || !t) return { wrapped: false, tables: el.querySelectorAll('table').length };
      const th = t.querySelector('th'), ts = getComputedStyle(th);
      const lh = parseFloat(ts.lineHeight) || 18;
      const textH = th.getBoundingClientRect().height - parseFloat(ts.paddingTop) - parseFloat(ts.paddingBottom);
      w.scrollLeft = 9999;
      const scrolled = Math.round(w.scrollLeft);
      w.scrollLeft = 0;
      return { wrapped: !!el.querySelector('.mdscroll'),
               wrapW: Math.round(w.clientWidth), wrapSW: Math.round(w.scrollWidth),
               tableW: Math.round(t.getBoundingClientRect().width), scrolled,
               oneLine: textH < lh * 1.5, textH: Math.round(textH), lh: Math.round(lh),
               ox: getComputedStyle(w).overflowX, disp: getComputedStyle(t).display };
    };
    const big = read(e1), smallR = read(e2);
    // a live text bubble is re-rendered on every delta: no second wrapper may stack
    renderMd(e1.querySelector('.md'), wide);
    const reW = e1.querySelectorAll('.mdscroll').length;
    renderMd(e1.querySelector('.md'), wide);
    const reW2 = e1.querySelectorAll('.mdscroll').length;
    const page = { chatX: Math.round(chat.scrollWidth - chat.clientWidth),
                   docX: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
    window.__tbl = [e1, e2];        // cleaned by the act below, after the shot
    return { big, smallR, reW, reW2, page }; })()`, true);
  const bb = (tbs || {}).big || {}, ss = (tbs || {}).smallR || {};
  const room = bb.wrapSW - bb.wrapW;
  const ok = bb.wrapped && ss.wrapped
    && bb.tableW > bb.wrapW * 1.5            // the table kept its natural width
    && bb.scrolled === room                  // and the wrapper can reach the rest of it
    && bb.oneLine                            // the header cell never wrapped: no squeeze
    && Math.abs(ss.tableW - ss.wrapW) <= 1   // a SMALL table still fills the bubble
    && (tbs.reW === 1 && tbs.reW2 === 1)     // a re-render never stacks a second wrapper
    && tbs.page.chatX <= 0 && tbs.page.docX <= 0;   // the page itself never scrolls sideways
  console.log("a markdown table in a bubble");
  await shot("tables", '.msg.tblprobe');
  await ev(`(() => { (window.__tbl || []).forEach(e => e.remove()); window.__tbl = []; return 1; })()`);
  console.log(`  wide  : ${JSON.stringify(bb)}`);
  console.log(`  narrow: ${JSON.stringify(ss)}`);
  console.log(`  scrollable room ${room}px, reached ${bb.scrolled}px; wrappers after a re-render ${tbs && tbs.reW}/${tbs && tbs.reW2} (want 1/1); page sideways ${JSON.stringify(tbs && tbs.page)} (want 0,0)`);
  // ---- the code block: the other markdown block that must NOT be wrapped (2026-11-26) ----
  // What is asserted is the pair the eye cares about: the block SCROLLS (there is room,
  // and the box is one line per line of code) and the reader is TOLD about the tail (the
  // sibling band, with the ramp markMoreX writes). The wrap detector is the box's CONTENT
  // height against the number of code lines — padding and border are READ, never guessed,
  // so a padding change cannot silently make the guard true or false.
  const cb = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10), BT = String.fromCharCode(96);
    const long = 'x'.repeat(90) + ' = ' + 'y'.repeat(120) + ';  // a cauda desta linha so existe para o lado';
    const art = ['+------------------+', '| FAVORITAS      |', '|   webpi   * |'];
    const src = art.join(NL) + NL + long + NL + 'foo();';
    const mdText = BT.repeat(3) + NL + src + NL + BT.repeat(3);
    const e = addMsgMd('assistant', '', mdText, null);
    e.classList.add('cbprobe');
    await wait(400);
    const pre = e.querySelector('.prebox > pre');   // the wrapper made it a GRANDCHILD
    const box = e.querySelector('.prebox');
    if (!pre || !box) return { found: false, pres: e.querySelectorAll('.md pre').length,
                               boxes: e.querySelectorAll('.prebox').length };
    const cs = getComputedStyle(pre);
    const lines = src.split(NL).length;
    const lh = parseFloat(cs.lineHeight) || 17;
    const bandR = box.querySelector('.tfade:not(.l)'), bandL = box.querySelector('.tfade.l');
    const RR = (el) => { const b = el.getBoundingClientRect();
      return { l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height),
               op: getComputedStyle(el).opacity, disp: getComputedStyle(el).display }; };
    const pr = pre.getBoundingClientRect();
    const at = { ws: cs.whiteSpace, sw: Math.round(pre.scrollWidth), cw: Math.round(pre.clientWidth),
                 room: Math.round(pre.scrollWidth - pre.clientWidth), h: Math.round(pr.height),
                 lh: Math.round(lh * 10) / 10, lines, sl: Math.round(pre.scrollLeft),
                 padV: Math.round(parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
                       + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)),
                 mr: box.classList.contains('moreright'), ml: box.classList.contains('moreleft'),
                 fr: box.style.getPropertyValue('--fader'), fl: box.style.getPropertyValue('--fadel'),
                 // the band's own geometry, in px: the width it paints, the font that sizes its
                 // em token (the WRAPPER's font, not the code's — 1.2em of 15px is 18px), and
                 // the ramp markMoreX() actually divides by
                 bandW: Math.round(parseFloat(getComputedStyle(bandR).width) * 10) / 10,
                 bandFont: Math.round(parseFloat(getComputedStyle(bandR).fontSize) * 10) / 10,
                 rampX: Math.round((box.__rampX || 0) * 10) / 10,
                 bandR: RR(bandR), bandL: RR(bandL), boxR: Math.round(box.getBoundingClientRect().right),
                 boxH: Math.round(box.getBoundingClientRect().height),
                 chatX: Math.round(chat.scrollWidth - chat.clientWidth),
                 docX: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
    pre.scrollLeft = 9999;
    await wait(200);                       // the scroll event, and the cue riding it
    const end = { sl: Math.round(pre.scrollLeft), room: Math.round(pre.scrollWidth - pre.clientWidth),
                  mr: box.classList.contains('moreright'), ml: box.classList.contains('moreleft'),
                  fr: box.style.getPropertyValue('--fader'), fl: box.style.getPropertyValue('--fadel'),
                  bandR: RR(bandR), bandL: RR(bandL) };
    renderMd(e.querySelector('.md'), mdText);      // a live bubble re-renders on every delta:
    const reW = e.querySelectorAll('.prebox').length;   // no second wrapper may stack
    renderMd(e.querySelector('.md'), mdText);
    const reW2 = e.querySelectorAll('.prebox').length;
    window.__cb = [e];
    return { found: true, at, end, reW, reW2 }; })()`, true);
  const cssTxt = readFileSync(path.join(ROOT, "static", "app.css"), "utf8");
  const mdRule = (/\.md pre \{([^}]*)\}/.exec(cssTxt) || [, ''])[1];
  const toolRule = (/\.msg\.tool \.targs, \.msg\.tool \.tres, \.msg\.tool \.tdiff \{([^}]*)\}/.exec(cssTxt) || [, ''])[1];
  // the shipped band rule, read from the file (not from the page): its em token and where
  // its gradient stops being transparent. A band whose ramp ends at 30% is 70% SOLID, and
  // that was the complaint: «muito largo, sobretudo a parte que fica totalmente sem ver o
  // texto» (phone, 2026-11-27). The guard is the RELATION, not a taste number.
  const bandRule = (/\.md \.prebox > \.tfade \{([^}]*)\}/.exec(cssTxt) || [, ''])[1];
  const bandWtok = parseFloat((/width:\s*([\d.]+)em/.exec(bandRule) || [, ''])[1]);
  const stopTok = parseFloat((/#0c0e12 (\d+)%/.exec(bandRule) || [, ''])[1]);
  const at = (cb || {}).at || {}, end = (cb || {}).end || {};
  // the wrap detector, in the only unit that cannot lie: CONTENT height vs code lines
  const content = (at.h || 0) - (at.padV || 0);
  const fitLimit = (at.lines + 0.6) * (at.lh || 17);
  const fits = content > 0 && content <= fitLimit;
  const cbOk = !!(cb && cb.found) && at.ws === 'pre' && at.room > 200
    && fits
    && at.mr && parseFloat(at.bandR.op) > 0.9 && at.bandR.disp === 'block'
    && !at.ml && parseFloat(at.fl || '0') < 0.02 && at.bandL.disp === 'none'
    && Math.abs(at.bandR.r - at.boxR) <= 1 && Math.abs(at.bandR.h - at.boxH) <= 1
    && end.sl >= end.room - 1
    && !end.mr && parseFloat(end.fr || '1') < 0.02 && end.bandR.disp === 'none'
    && end.ml && parseFloat(end.bandL.op) > 0.9 && end.bandL.disp === 'block'
    && (cb.reW === 1 && cb.reW2 === 1)
    && at.chatX <= 0 && at.docX <= 0
    && /white-space: pre;/.test(mdRule) && /white-space: pre-wrap/.test(toolRule);
  // the band's own half: (a) the SOLID part is at most half the band and at most 8px — the
  // old geometry measured 21.6px of band with 15.1px of it solid, which hid a dozen
  // characters; (b) the px the page paints IS the em token at the code's font, and the ramp
  // markMoreX() divides by IS that width — the «CSS and JS cannot drift» note had no owner.
  const solidFrac = isFinite(stopTok) ? (100 - stopTok) / 100 : 1;
  const solidPx = Math.round((at.bandW || 0) * solidFrac * 10) / 10;
  const narrowOk = isFinite(bandWtok) && bandWtok > 0 && bandWtok <= 1.4 && solidFrac <= 0.5
    && solidPx > 0 && solidPx <= 8;
  const agreeOk = at.rampX > 4 && Math.abs(at.rampX - at.bandW) < 0.6
    && at.bandFont > 0 && Math.abs(at.bandW - at.bandFont * bandWtok) < 0.6;
  const bandOk = narrowOk && agreeOk;
  console.log("  o bloco de codigo (3 linhas de diagrama + 1 linha comprida):");
  console.log(`    paint: ${JSON.stringify(at)}`);
  console.log(`    arrastado ate ao fim: ${JSON.stringify(end)}`);
  console.log(`    wrappers depois de re-render ${cb && cb.reW}/${cb && cb.reW2} (want 1/1) · .md pre declara ${JSON.stringify((/white-space:[^;]*/.exec(mdRule) || [''])[0])} · as caixas das tools ficam ${JSON.stringify((/white-space:[^;]*/.exec(toolRule) || [''])[0])} (want pre-wrap: texto janelado, teto vertical, pino proprio)`);
  console.log(`    a banda do aviso: ${at.bandW}px pintados (token ${bandWtok}em x fonte da banda ${at.bandFont}px), rampa ate ${stopTok}% => SOLIDOS ${solidPx}px (${Math.round(solidFrac * 100)}% da banda); o ramp que o markMoreX usa e ${at.rampX}px (want: igual aos ${at.bandW} pintados, e solidos <= 50% e <= 8px — a geometria antiga media 27px de banda com 18.9px solidos)`);
  console.log(`    altura: caixa ${at.h}px, menos ${at.padV}px de padding+borda = conteudo ${content}px para ${at.lines} linhas de lh ${at.lh} (want <= ${Math.round(fitLimit)}: uma linha embrulhada dava ~2x); banda do aviso a ${at.bandR && at.bandR.r}px com o tope da caixa a ${at.boxR}px, altura ${at.bandR && at.bandR.h} vs ${at.boxH}`);
  await shot("codeblock", '.msg.cbprobe');
  await ev(`(() => { (window.__cb || []).forEach(e => e.remove()); window.__cb = []; return 1; })()`);

  // ---- the copy chip of a code block (asked 2026-12-04) -------------------------
  // The chip lives in the WRAPPER's corner, outside the scroller. What can break and is
  // asserted here: it landing inside the <pre> (an absolutely positioned child of a
  // scroller scrolls with the lines and would sit in the middle of the block), its glyph
  // drawn at a scale that is not 1 (the phase rule), a tap that copies the wrong text, a
  // ✓ that never goes back, and a name frozen in the language the chip was born in.
  const chipSetup = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10), BT = String.fromCharCode(96);
    const e = addMsgMd('assistant', '', BT.repeat(3) + 'js' + NL
      + 'function wrapPres(el) {' + NL
      + '  for (const p of el.querySelectorAll("pre")) {' + NL
      + '    const w = document.createElement("div");' + NL
      + '    w.className = "prebox";' + NL
      + '    w.appendChild(copyChip(p));   // esta linha e comprida de mais para a janela do bloco, por isso pede a banda de corte' + NL
      + '  }' + NL + '}' + NL + BT.repeat(3), null);
    e.classList.add('chipprobe');
    await wait(400);
    const box = e.querySelector('.prebox'), pre = e.querySelector('.prebox > pre');
    const ch = box && box.querySelector(':scope > .copycode');
    if (!ch || !pre) return { found: false, boxes: e.querySelectorAll('.prebox').length };
    e.scrollIntoView({ block: 'center' });
    await wait(120);
    const inPre = !!pre.querySelector('.copycode');       // the banned shape, asserted absent
    const svg = ch.querySelector('svg.ic-copy');
    const vb = svg.getAttribute('viewBox').split(' ').map(Number);
    const cr = ch.getBoundingClientRect(), br = box.getBoundingClientRect(), wr = box.getBoundingClientRect();
    const seen = [];                                      // the app's ONE clipboard door
    window.__copyReal = window.copyText;
    window.copyText = (t) => { seen.push(t); window.__seen = seen; };
    let want = pre.textContent;
    while (want.endsWith(NL)) want = want.slice(0, -1);
    window.__want = want;
    const r = document.elementFromPoint(Math.round(cr.left + cr.width / 2), Math.round(cr.top + cr.height / 2));
    return { found: true, inPre, seen, boxes: box.querySelectorAll(':scope > .copycode').length,
             svW: svg.width.baseVal.value, svCssW: Math.round(parseFloat(getComputedStyle(svg).width) * 10) / 10,
             vbW: vb[2], vbX: vb[0], vbY: vb[1], stroke: parseFloat(svg.getAttribute('stroke-width')),
             chip: { x: Math.round(cr.left + cr.width / 2), y: Math.round(cr.top + cr.height / 2),
                     w: Math.round(cr.width), h: Math.round(cr.height) },
             insetTop: Math.round(cr.top - br.top), insideRight: cr.right <= wr.right + 0.5,
             insideTop: cr.top >= wr.top - 0.5,
             hit: r ? (String(r.className || '') || r.tagName) : null,
             hitChip: !!(r && r.closest && r.closest('.copycode')),
             aria: ch.getAttribute('aria-label'), lblAria: ch.dataset.lblAria || null };
  })()`, true);
  let chipTap = { ok: false }, chipBack = { ok: false };
  if (chipSetup && chipSetup.found) {
    // the three states the eye sees, shot for the record: dim, opaque under a mouse, and
    // the ✓ that replaces the glyph after a copy
    await shot("chip", '.msg.chipprobe');
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: chipSetup.chip.x, y: chipSetup.chip.y });
    await sleep(250);
    await shot("chip_hover", '.msg.chipprobe');
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: chipSetup.chip.x, y: chipSetup.chip.y, id: 7 }] });
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(150);
    chipTap = await ev(`(() => {
      const ch = document.querySelector('.chipprobe .copycode');
      if (!ch) return { ok: false };
      const ic = ch.querySelector('.ic-copy'), dn = ch.querySelector('.ic-done');
      return { ok: true, state: ch.dataset.state, seen: (window.__seen || []).length,
               same: (window.__seen || [])[0] === window.__want,
               chars: ((window.__seen || [])[0] || '').length, wantChars: (window.__want || '').length,
               copyDisp: getComputedStyle(ic).display, doneDisp: getComputedStyle(dn).display,
               aria: ch.getAttribute('aria-label'), lblAria: ch.dataset.lblAria || null };
    })()`, true) || { ok: false };
    await shot("chip_done", '.msg.chipprobe');
    await sleep(1700);                      // the ✓ is a moment, not a state
    chipBack = await ev(`(() => {
      const ch = document.querySelector('.chipprobe .copycode');
      if (!ch) return { ok: false };
      const out = { ok: true, state: ch.dataset.state, taps: (window.__seen || []).length,
                    aria: ch.getAttribute('aria-label') };
      if (window.__copyReal) window.copyText = window.__copyReal;
      return out;
    })()`, true) || { ok: false };
  }
  const chipOk = !!(chipSetup && chipSetup.found)
    && chipSetup.boxes === 1 && chipSetup.svW === chipSetup.vbW && Math.abs(chipSetup.svCssW - chipSetup.vbW) < 0.6
    && chipSetup.inPre === false && chipSetup.insideRight && chipSetup.insideTop
    && chipSetup.insetTop >= 0 && chipSetup.insetTop <= 12 && chipSetup.hitChip
    && chipTap.ok && chipTap.state === 'done' && chipTap.seen === 1 && chipTap.same
    && chipTap.copyDisp === 'none' && chipTap.doneDisp !== 'none' && chipTap.lblAria === 'copied_block'
    && chipBack.ok && chipBack.state === 'copy' && chipBack.taps === 1 && chipBack.aria === chipSetup.aria;
  console.log(`  o chip de copiar do bloco de codigo:`);
  console.log(`    ${JSON.stringify(chipSetup)}`);
  console.log(`    tap: ${JSON.stringify(chipTap)} · depois de 1.7s: ${JSON.stringify(chipBack)}`);
  console.log(`    bandeiras: 1 chip por bloco · escala 1 (viewBox ${chipSetup && chipSetup.vbW} == css ${chipSetup && chipSetup.svCssW}) · fora do scroller ${chipSetup && chipSetup.inPre === false} · canto dentro da caixa (topo +${chipSetup && chipSetup.insetTop}px) · o ponto acerta no chip ${chipSetup && chipSetup.hitChip} · payload igual ao pre ${chipTap && chipTap.same} · ✓ troca ${chipTap && chipTap.doneDisp} e volta ${chipBack && chipBack.state} · uma so copia ${chipBack && chipBack.taps} · nome re-rotulado ${JSON.stringify(chipSetup && chipSetup.lblAria)} -> ${JSON.stringify(chipTap && chipTap.lblAria)} (want 1 chip, escala 1, fora do scroller, payload igual, ✓ temporario, uma copia)`);
  await ev(`(() => { document.querySelectorAll('.chipprobe').forEach(e => e.remove()); return 1; })()`);

  // ---- syntax highlighting: labelled code and diff, never auto-detection ----
  // The highlighter runs after DOMPurify and before wrapPres(). These fixtures
  // check the part the geometry probe cannot: real tokens, the VS Code palette,
  // unchanged text (including HTML-looking source), and a safe plain fallback.
  const syn = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10), BT = String.fromCharCode(96);
    const js = 'const answer = 42; // resposta' + NL
      + 'function greet(name) { return "Olá " + name; }' + NL
      + 'const html = "<img src=x onerror=alert(1)>";';
    const diff = '--- a/app.js' + NL + '+++ b/app.js' + NL
      + '@@ -1 +1 @@' + NL + '-const oldValue = 1;' + NL
      + '+const newValue = 2; // ' + 'x'.repeat(140);
    const plain = 'const plain = 1;';
    const raw = '<img src=x onerror=alert(1)>';
    const fence = (lang, src) => BT.repeat(3) + lang + NL + src + NL + BT.repeat(3);
    const e = addMsgMd('assistant', '', [fence('js', js), fence('diff', diff),
      fence('', plain), fence('not-a-language', raw)].join(NL + NL), null);
    e.classList.add('syntaxprobe');
    await wait(400);
    const pres = [...e.querySelectorAll('.prebox > pre')];
    const codes = pres.map(p => p.querySelector('code'));
    const trim = (s) => { while (s.endsWith(NL)) s = s.slice(0, -1); return s; };
    const count = (root, sel) => root ? root.querySelectorAll(sel).length : 0;
    const color = (root, sel) => { const n = root && root.querySelector(sel);
      return n ? getComputedStyle(n).color : null; };
    const dp = pres[1], dc = codes[1];
    const da = dc && dc.querySelector('.hljs-addition'), dd = dc && dc.querySelector('.hljs-deletion');
    const paint = { additionBackground: da ? getComputedStyle(da).backgroundColor : null,
      deletionBackground: dd ? getComputedStyle(dd).backgroundColor : null,
      additionDisplay: da ? getComputedStyle(da).display : null,
      deletionDisplay: dd ? getComputedStyle(dd).display : null };
    if (dp && da && dd) {
      const cs = getComputedStyle(dp), pr = dp.getBoundingClientRect();
      const left = pr.left + dp.clientLeft + parseFloat(cs.paddingLeft);
      const right = pr.left + dp.clientLeft + dp.clientWidth - parseFloat(cs.paddingRight);
      const rect = (el) => { const r = el.getBoundingClientRect();
        return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) }; };
      const covers = (r) => r.l <= left + 2 && r.r >= right - 2;
      paint.initial = { addition: rect(da), deletion: rect(dd), left: Math.round(left), right: Math.round(right),
        client: dp.clientWidth, scroll: dp.scrollWidth,
        additionCovers: covers(rect(da)), deletionCovers: covers(rect(dd)) };
      dp.scrollLeft = 9999;
      await wait(150);
      paint.end = { scrollLeft: Math.round(dp.scrollLeft), addition: rect(da), deletion: rect(dd),
        additionCovers: covers(rect(da)), deletionCovers: covers(rect(dd)) };
      dp.scrollLeft = 0;
    }
    const out = { boxes: pres.length,
      sameText: codes.length === 4 && [js, diff, plain, raw].every((s, i) =>
        trim(codes[i].textContent || '') === s),
      js: { spans: count(codes[0], 'span'), keyword: color(codes[0], '.hljs-keyword'),
        string: color(codes[0], '.hljs-string'), comment: color(codes[0], '.hljs-comment'),
        number: color(codes[0], '.hljs-number'), fn: color(codes[0], '.hljs-title.function_'),
        imgs: count(codes[0], 'img') },
      diff: { additions: count(codes[1], '.hljs-addition'), deletions: count(codes[1], '.hljs-deletion'),
        meta: count(codes[1], '.hljs-meta'), additionColor: color(codes[1], '.hljs-addition'),
        deletionColor: color(codes[1], '.hljs-deletion'), headerColor: color(codes[1], '.hljs-comment'),
        metaColor: color(codes[1], '.hljs-meta'), paint },
      plain: { spans: count(codes[2], 'span'), hljs: !!(codes[2] && codes[2].classList.contains('hljs')) },
      raw: { spans: count(codes[3], 'span'), imgs: count(codes[3], 'img'),
        text: codes[3] ? trim(codes[3].textContent || '') : '', want: raw },
      whitespace: pres.map(p => getComputedStyle(p).whiteSpace) };
    window.__syntax = [e];
    return out; })()`, true);
  const sj = (syn || {}).js || {}, sd = (syn || {}).diff || {};
  const sp = (syn || {}).plain || {}, sr = (syn || {}).raw || {};
  const dp = sd.paint || {};
  const paintOk = dp.additionBackground === 'rgb(18, 48, 31)'
    && dp.deletionBackground === 'rgb(57, 27, 27)'
    && dp.additionDisplay === 'inline-block' && dp.deletionDisplay === 'inline-block'
    && dp.initial && dp.end && dp.initial.scroll > dp.initial.client + 200
    && dp.initial.additionCovers && dp.initial.deletionCovers
    && dp.end.scrollLeft > 0 && dp.end.additionCovers && dp.end.deletionCovers;
  const syntaxOk = !!(syn && syn.boxes === 4 && syn.sameText && paintOk
    && sj.spans >= 4 && sj.keyword === 'rgb(86, 156, 214)'
    && sj.string === 'rgb(206, 145, 120)' && sj.comment === 'rgb(106, 153, 85)'
    && sj.number === 'rgb(181, 206, 168)' && sj.fn === 'rgb(220, 220, 170)' && sj.imgs === 0
    && sd.additions === 1 && sd.deletions === 1 && sd.meta === 1
    && sd.additionColor === 'rgb(181, 206, 168)' && sd.deletionColor === 'rgb(244, 71, 71)'
    && sd.headerColor === 'rgb(86, 156, 214)' && sd.metaColor === 'rgb(197, 134, 192)'
    && sp.spans === 0 && sp.hljs === false
    && sr.spans === 0 && sr.imgs === 0 && sr.text === sr.want
    && Array.isArray(syn.whitespace) && syn.whitespace.length === 4 && syn.whitespace.every(w => w === 'pre'));
  console.log("  syntax highlighting (VS Code Dark+ tokens):");
  console.log(`    ${JSON.stringify(syn)}`);
  console.log(`    flags: labelled js ${!!(sj.spans >= 4)} · diff ${!!(sd.additions === 1 && sd.deletions === 1)} · palette+background ${syntaxOk} · plain fallback ${!!(sp.spans === 0 && !sp.hljs)} · text preserved ${!!(syn && syn.sameText)} · no injected HTML ${!!(sj.imgs === 0 && sr.imgs === 0)}`);
  await shot("syntax", ".msg.syntaxprobe");
  await ev(`(() => { (window.__syntax || []).forEach(e => e.remove()); window.__syntax = []; return 1; })()`);

  // ---- the same two wrappers when markdown NESTS the block (2026-11-26) ----------
  // The report that found this: «esta sessão está avariada no webpi, não mostra tudo e
  // acaba a meio; no pi funciona». Neither the pager nor the link: a fence indented TWO
  // spaces under a list item makes marked hand the <pre> to the <li>, and wrapPres called
  // `el.insertBefore(w, p)` — insertBefore wants a DIRECT child of the node it is called
  // on, so it threw NotFoundError, and the throw ran out through renderMessage into the
  // redraw loop: everything after that block simply never painted. Measured with that
  // session's real get_messages answer (358 messages, 1.4 MB — /tmp/sse_probe.txt, the
  // probe is in HISTORY): 214 bubbles + one Uncaught NotFoundError before the fix, 369
  // bubbles + zero exceptions after. So both halves are asserted: the nested block keeps
  // its own scroller and its styling, and one bad block in the middle of a history no
  // longer eats the turns that come after it (the count AND the page's own error list — a
  // count alone would be silent about why).
  const nx = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10), BT = String.fromCharCode(96), TB = String.fromCharCode(9);
    window.__perr = [];
    const onE = (e) => window.__perr.push('error: ' + String((e.error && e.error.message) || e.message));
    const onR = (e) => window.__perr.push('rejection: ' + String((e.reason && e.reason.message) || e.reason));
    window.addEventListener('error', onE);
    window.addEventListener('unhandledrejection', onR);
    const long = 'x'.repeat(90) + ' = ' + 'y'.repeat(120) + ';  // a cauda so existe para o lado';
    // the shape that was in that session verbatim: a list item ending in ':', then a fence
    // indented two spaces. marked gives the block to the <li> — the wrapper door must
    // survive the extra level, so 'nested' below is asserted, never assumed.
    const nest = '- escuta do resize, estender a marcar:' + NL
      + '  ' + BT.repeat(3) + 'js' + NL + '  ' + long + NL + '  ' + BT.repeat(3) + NL
      + '  e definir a funcao, que tambem tem uma linha longa:' + NL
      + '  ' + BT.repeat(3) + 'css' + NL + '  .md .prebox { position: ' + 'relativa '.repeat(14) + '; }' + NL + '  ' + BT.repeat(3);
    const cells = 'celula comprida numero '.repeat(3).trim();
    // coluna a fica uma path em code: a regra isenta uma celula que e toda-code, por isso
    // esta tabela aninhada continua a ter sobra a sério (e a isencao fica aferida DENTRO de
    // um wrapper aninhado, que e onde o cap e outro numero: 292, nao 313).
    const tbl = '- tabela dentro do item:' + NL + '  | coluna a | coluna b | coluna c |' + NL
      + '  |---|---|---|' + NL + '  | ' + BT + '/home/zepedro/Projectos/webpi/uma_pasta_muito_longa_para_a_tabela_aninhada.ts' + BT + ' | ' + cells + ' | 3 |';
    let e1 = null, e2 = null;
    const mdErr = [];          // a throw HERE is the whole bug: it escapes into the redraw loop
    try { e1 = addMsgMd('assistant', '', nest, null); e1.classList.add('nxprobe'); }
    catch (err) { mdErr.push('pre: ' + err.name + ' ' + err.message); }
    try { e2 = addMsgMd('assistant', '', tbl, null); }
    catch (err) { mdErr.push('tabela: ' + err.name + ' ' + err.message); }
    await wait(400);
    const tbox = e2 && e2.querySelector('.md li .mdscroll, .md blockquote .mdscroll');
    const out = { mdErr,
                  nestedPre: !!(e1 && e1.querySelector('.md li .prebox, .md blockquote .prebox')),
                  nestedTbl: !!tbox,
                  presAll: e1 ? e1.querySelectorAll('.prebox').length : 0,
                  preInLi: e1 ? e1.querySelectorAll('.md li .prebox, .md blockquote .prebox').length : 0,
                  tblAll: e2 ? e2.querySelectorAll('.mdscroll').length : 0,
                  li: e1 ? e1.querySelectorAll('.md li').length : 0 };
    // EVERY box of the fixture, not «the first one»: marked decides which of the two fences
    // belongs to the list item, and a probe that reads the first match measured the SHORT
    // block (room 0, no cue wanted) and reported the long one as fine. The rule is the same
    // for a nested block and a top-level one, so the probe walks them all.
    out.boxes = [];
    for (const bx of (e1 ? e1.querySelectorAll('.prebox') : [])) {
      const pre = bx.querySelector('pre');
      const cs = getComputedStyle(pre), bcs = getComputedStyle(bx);
      const band = bx.querySelector('.tfade:not(.l)'), bandL = bx.querySelector('.tfade.l');
      const bb = bx.getBoundingClientRect(), pb = band.getBoundingClientRect();
      const rec = { head: (pre.textContent || '').slice(0, 12),
                    inLi: !!bx.closest('li') || !!bx.closest('blockquote'),
                    ws: cs.whiteSpace, pos: bcs.position,
                    sw: Math.round(pre.scrollWidth), cw: Math.round(pre.clientWidth),
                    room: Math.round(pre.scrollWidth - pre.clientWidth),
                    mr: bx.classList.contains('moreright'), fr: box_style(bx, '--fader'),
                    bandDisp: getComputedStyle(band).display, bandOp: getComputedStyle(band).opacity,
                    bandFlush: Math.round(Math.abs(pb.right - bb.right)),
                    bandH: Math.round(Math.abs(pb.height - bb.height)) };
      if (rec.room > 1) {                       // only a box with room can be dragged
        pre.scrollLeft = 9999; await wait(200);
        rec.sl = Math.round(pre.scrollLeft);
        rec.ml = bx.classList.contains('moreleft');
        rec.fl = box_style(bx, '--fadel');
        rec.frEnd = box_style(bx, '--fader');
        rec.bandL = getComputedStyle(bandL).display;
        rec.bandLOp = getComputedStyle(bandL).opacity;
        pre.scrollLeft = 0; await wait(120);
      }
      out.boxes.push(rec);
    }
    function box_style(el, k) { return el.style.getPropertyValue(k); }
    if (tbox) {
      const t = tbox.querySelector('table');
      tbox.scrollLeft = 9999;
      out.tbl = { wrapW: Math.round(tbox.clientWidth), sw: Math.round(tbox.scrollWidth),
                  room: Math.round(tbox.scrollWidth - tbox.clientWidth),
                  // the cap is written on each scroller, so a table the markdown nested
                  // under a list item caps by ITS OWN window (292 here, not the 313 of a
                  // top-level one) — a number computed once per bubble would cap it wrong
                  capW: Math.round(parseFloat(tbox.style.getPropertyValue('--cellmax') || '0')),
                  reached: Math.round(tbox.scrollLeft),
                  tableW: Math.round(t.getBoundingClientRect().width) };
      tbox.scrollLeft = 0;
    }
    try {
      if (e1) renderMd(e1.querySelector('.md'), nest);   // no stacked wrappers, nested or not
      out.rePre = e1 ? e1.querySelectorAll('.prebox').length : 0;
      if (e2) renderMd(e2.querySelector('.md'), tbl);
      out.reTbl = e2 ? e2.querySelectorAll('.mdscroll').length : 0;
    } catch (err) { mdErr.push('re-render: ' + err.name); }
    // and the failure mode the user actually saw: one throwing block in the MIDDLE of a
    // history. Stamped by identity (this scenario does not own #chat), and the last
    // message of the batch is the thing that disappears first when the loop dies.
    const HIST = [];
    for (let i = 0; i < 8; i++) HIST.push({ role: 'assistant', timestamp: Date.now(),
      content: [{ type: 'thinking', thinking: 'pensamento ' + i }, { type: 'text', text: 'texto ' + i + ' de pi' }] });
    HIST.splice(5, 0, { role: 'assistant', timestamp: Date.now(), content: [{ type: 'thinking', thinking: nest }] });
    HIST.push({ role: 'user', timestamp: Date.now(), content: [{ type: 'text', text: 'ULTIMA-DEPOIS-DO-BLOCO' }] });
    const prev = new Set([...chat.children]);
    try { batchScroll(() => { for (const m of HIST) renderMessage(m); }); }
    catch (err) { mdErr.push('lote: ' + err.name + ' ' + err.message); }
    await wait(400);
    const mine = [...chat.children].filter((e) => !prev.has(e));
    out.painted = mine.length;
    out.tail = mine.some((e) => (e.textContent || '').indexOf('ULTIMA-DEPOIS-DO-BLOCO') >= 0);
    out.perr = window.__perr.slice(0, 3);
    out.mdErr = mdErr;
    window.removeEventListener('error', onE);
    window.removeEventListener('unhandledrejection', onR);
    out.page = { chatX: Math.round(chat.scrollWidth - chat.clientWidth),
                 docX: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
    window.__nx = [e1, e2, ...mine].filter(Boolean);
    return out; })()`, true);
  const tb2 = (nx || {}).tbl || {};
  const bx = (nx || {}).boxes || [];
  // one rule for every box of the fixture, nested or not: pre, relative, cue flush with the
  // box; and whichever box has sideways room must reach the end and hand the cue over.
  const boxOk = bx.length >= 2 && bx.every((b) => b.ws === 'pre' && b.pos === 'relative'
    && b.bandFlush <= 1 && b.bandH <= 1 && (!b.mr || parseFloat(b.fr || '0') > 0.5)
    && (b.room <= 1 || (b.sl >= b.room - 1 && b.ml && parseFloat(b.fl || '0') > 0.98
        && parseFloat(b.frEnd || '1') < 0.02
        && b.bandL === 'block' && parseFloat(b.bandLOp) > 0.9)));
  const nxOk = !!(nx && nx.nestedPre && nx.nestedTbl)      // marked really nested them: the guard bites
    && nx.presAll === 2 && nx.preInLi >= 1 && nx.rePre === 2   // two blocks, two wrappers, none stacked
    && bx.some((b) => b.inLi && b.room > 200)                  // the nested one is a real scroller
    && boxOk
    && tb2.room > 200 && tb2.reached >= tb2.room - 1 && tb2.tableW > tb2.wrapW
    && tb2.capW > 0 && Math.abs(tb2.capW - tb2.wrapW) <= 1
    && tb2.wrapW < (bb.wrapW || 0) - 5      // a janela dela e OUTRA (292, nao 313): o cap e por scroller
    && nx.tblAll === 1 && nx.reTbl === 1
    && nx.painted >= 18 && nx.tail                          // the batch survived its own bad block
    && nx.perr.length === 0 && (nx.mdErr || []).length === 0
    && nx.page.chatX <= 0 && nx.page.docX <= 0;
  console.log("  o mesmo bloco, agora ANINHADO pelo markdown (item de lista / quote):");
  console.log(`    ${JSON.stringify(nx)}`);
  console.log(`    aninhamento: marked deu o <pre> ao <li>? ${nx && nx.nestedPre} · tabela ao <li>? ${nx && nx.nestedTbl} · wrappers ${nx && nx.presAll}/${nx && nx.preInLi} pre, ${nx && nx.tblAll} tabela · depois de re-render ${nx && nx.rePre}/${nx && nx.reTbl} (want 2/2 e 1/1: nao empilhar)`);
  console.log(`    caixas (todas, aninhadas ou nao): ${JSON.stringify(bx)}`);
  console.log(`    tabela aninhada: ${JSON.stringify(tb2)} · cap escrito ${tb2 && tb2.capW}px pela janela dela ${tb2 && tb2.wrapW}px (a de topo e ${bb.wrapW}px): o cap nao pode vir do bolha`);
  console.log(`    o lote de 10 mensagens pintou ${nx && nx.painted} bolhas, a última visível: ${nx && nx.tail} · erros da página: ${JSON.stringify(nx && nx.perr)} · throws capturados: ${JSON.stringify(nx && nx.mdErr)} (want 0 em tudo)`);
  await shot("nested", '.msg.nxprobe');
  await ev(`(() => { (window.__nx || []).forEach(e => e.remove()); window.__nx = []; return 1; })()`);
  console.log(`    banda estreita ${narrowOk} · css/js do ramp de acordo ${agreeOk} (want true/true)`);

  // ---- a coluna de prosa nunca mais larga que a janela onde se le (2026-11-29) ----
  // A queixa do telefone: uma coluna de prosa numa tabela ficava 1140px larga, UMA linha,
  // dentro de uma janela de 313px — ler a coluna ERA um scroll horizontal continuo. A regra:
  // nenhuma coluna excede a largura pintada do proprio scroller (--cellmax, escrito pelo
  // markMoreX a partir do clientWidth dele) e o que nao for code embrulha; so uma celula
  // cujo conteudo todo e code fica isenta (uma path partida ao meio e pior do que chegar ate
  // ela a arrastar). As bandeiras sao pares, e cada uma e a negativa da outra:
  //   capOk       a coluna de prosa cabe na janela E embrulha (nao e aperta por ser curta)
  //   brkOk       um token sem espacos (nao-code) E partido: nl >= 2
  //   codeOk      a coluna de code NAO e capa (nl === 1) e a sua tinta nao toca na vizinha
  //   mixedOk     celula com prosa + code nao fica isenta (a classe fullcode nao la esta)
  //   markOk      so a celula toda-code esta marcada — a marca nao pode valer para uma
  //               celula em que o code e so o filho elemento unico (o CSS nao distingue)
  const cp = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10), BT = String.fromCharCode(96);
    const prose = 'mudou a forma como o wrapTables ancora o involtorio: passou a usar o pai proprio do bloco, o que corrigiu turnos que deixavam de aparecer depois';
    const tok = 'umidentificadordesetentacaracterespartaapalavraouseestraouraacolunaqueeisto';
    const pth = '/home/zepedro/Projectos/webpi/ferramentas/uma_pasta_muito_longa_para_testar/um_ficheiro.ts';
    const md = ['| campo | nota | caminho | identificador |', '|---|---|---|---|',
                '| ficheiro | ' + prose + ' | ' + BT + pth + BT + ' | ' + tok + ' |',
                '| outro | texto curto com ' + BT + 'a/b.ts' + BT + ' no meio e palavras suficientes para embrulhar | ' + BT + '/c.ts' + BT + ' | curto |'].join(NL);
    const e = addMsgMd('assistant', '', md, null);
    e.classList.add('capprobe');
    await wait(400);
    const box = e.querySelector('.mdbox'), sc = e.querySelector('.mdscroll');
    const t = sc && sc.querySelector('table');
    if (!box || !sc || !t) return { found: false, boxes: e.querySelectorAll('.mdbox').length,
                                    scrolls: e.querySelectorAll('.mdscroll').length };
    const cs = (el) => getComputedStyle(el);
    const lhOf = (el) => parseFloat(cs(el).lineHeight) || 18;
    const cellInfo = (c) => {
      const s = cs(c), b = c.getBoundingClientRect();
      const textH = b.height - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)
        - parseFloat(s.borderTopWidth) - parseFloat(s.borderBottomWidth);
      // as linhas QUE O TEXTO OCUPA, nao a altura da celula: numa linha com uma celula de
      // prosa de 4 linhas, todas as celulas da linha medem 4 linhas de alto. Um Range sobre
      // o conteudo da celula da um rectangulo por fragmento; os topos unicos sao as linhas.
      const rg = document.createRange(); rg.selectNodeContents(c);
      const rs = Array.from(rg.getClientRects()).filter((q) => q.width > 1 && q.height > 1);
      // o CENTRO do fragmento, nao o topo: um Range sobre o conteudo da celula devolve o
      // rect do <code> (que tem padding e borda, por isso comeca 2px mais alto) E o do texto
      // — contar topos punha uma path de uma linha a dizer «2 linhas».
      const tops = new Set(rs.map((q) => Math.round((q.top + q.height / 2) / 4)));
      return { w: Math.round(b.width), rowH: Math.round(textH / lhOf(c)), lines: tops.size,
               full: c.classList.contains('fullcode'),
               inkR: rs.length ? Math.round(Math.max.apply(null, rs.map((q) => q.right))) : 0,
               left: Math.round(b.left), t: (c.textContent || '').slice(0, 10) };
    };
    const rows = Array.from(t.querySelectorAll('tr'));
    const r1 = Array.from(rows[1].children).map(cellInfo);   // prosa + caminho-code + token
    const r2 = Array.from(rows[2].children).map(cellInfo);   // celula mista
    const capW = Math.round(parseFloat(sc.style.getPropertyValue('--cellmax') || '0'));
    const wrapW = Math.round(sc.clientWidth);
    sc.scrollLeft = 9999;
    const reached = Math.round(sc.scrollLeft); sc.scrollLeft = 0;
    const bandR = box.querySelector('.tfade:not(.l)'), bandL = box.querySelector('.tfade.l');
    const RR = (el) => { const b = el.getBoundingClientRect();
      return { l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height),
               op: cs(el).opacity, disp: cs(el).display, w: Math.round(parseFloat(cs(el).width) * 10) / 10 };
    };
    const bx = box.getBoundingClientRect();
    const at = { wrapW, capW, sw: Math.round(sc.scrollWidth), room: Math.round(sc.scrollWidth - sc.clientWidth),
                 reached, tableW: Math.round(t.getBoundingClientRect().width),
                 tableH: Math.round(t.getBoundingClientRect().height),
                 cells0: r1, cells1: r2,
                 boxW: Math.round(bx.width), boxR: Math.round(bx.right), boxH: Math.round(bx.height),
                 mr: box.classList.contains('moreright'), ml: box.classList.contains('moreleft'),
                 fr: box.style.getPropertyValue('--fader'), fl: box.style.getPropertyValue('--fadel'),
                 bandW: Math.round(parseFloat(cs(bandR).width) * 10) / 10,
                 bandFont: Math.round(parseFloat(cs(box).fontSize) * 10) / 10,
                 rampX: Math.round((box.__rampX || 0) * 10) / 10,
                 bandR: RR(bandR), bandL: RR(bandL),
                 fadeBg: cs(bandR).backgroundImage.slice(0, 90),
                 ox: cs(sc).overflowX, userSel: cs(bandR).userSelect };
    sc.scrollLeft = at.room;                                   // o arrasto ate ao fim
    await wait(250);
    const end = { sl: Math.round(sc.scrollLeft), mr: box.classList.contains('moreright'),
                  ml: box.classList.contains('moreleft'), fr: box.style.getPropertyValue('--fader'),
                  fl: box.style.getPropertyValue('--fadel'), bandR: RR(bandR), bandL: RR(bandL) };
    sc.scrollLeft = 0; await wait(150);
    renderMd(e.querySelector('.md'), md);                      // um texto vivo e re-renderizado
    const reB = e.querySelectorAll('.mdbox').length, reS = e.querySelectorAll('.mdscroll').length;
    await wait(150);                                           // o microtask do cap
    const sc2 = e.querySelector('.mdscroll'), box2 = e.querySelector('.mdbox');
    const re = { boxes: reB, scrolls: reS,
                 full: e.querySelectorAll('.fullcode').length,
                 capAgain: Math.round(parseFloat(sc2.style.getPropertyValue('--cellmax') || '0')),
                 wrapAgain: Math.round(sc2.clientWidth),
                 mr: box2.classList.contains('moreright') };
    const page = { chatX: Math.round(chat.scrollWidth - chat.clientWidth),
                   docX: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
    window.__cp = [e];
    return { found: true, at, end, re, page }; })()`, true);
  // A janela muda com o *collapse* da *sidebar* (não é um resize da janela): a porta que
  // volta a marcar as bandas dos blocos de código é a mesma que volta a escrever o cap, por
  // isso o cap tem de bater a nova largura — um número por bolha ou escrito uma única vez
  // ficaria certo no telemóvel e errado ao lado.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  const wide = await ev(`(() => { const e = (window.__cp || [])[0]; if (!e) return { gone: true };
    const sc = e.querySelector('.mdscroll'), box = e.querySelector('.mdbox'), t = sc.querySelector('table');
    // o indice, nao «tr:nth-child(2)»: o marked poe o cabecalho num <thead> e as linhas num
    // <tbody>, por isso «segundo filho» e a segunda linha do CORPO — a medição abaixo é a
    // primeira linha do corpo (a de prosa), e com o seletor errado media a linha mista.
    const row = t.querySelectorAll('tr')[1].children[1];
    const rg = document.createRange(); rg.selectNodeContents(row);
    const rs = Array.from(rg.getClientRects()).filter((q) => q.width > 1 && q.height > 1);
    return { capW: Math.round(parseFloat(sc.style.getPropertyValue('--cellmax') || '0')),
             wrapW: Math.round(sc.clientWidth), lines: new Set(rs.map((q) => Math.round((q.top + q.height / 2) / 4))).size,
             rects: rs.length, wide: rs.map((q) => Math.round(q.width)),
             cellW: Math.round(row.getBoundingClientRect().width),
             txt: (row.textContent || '').slice(0, 30),
             mr: box.classList.contains('moreright') }; })()`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  const cssTxt2 = readFileSync(path.join(ROOT, "static", "app.css"), "utf8");
  // as duas regras da banda das tabelas, lidas do ficheiro (o par css/js nao pode derivar)
  const tBandRule = (/\.md \.mdbox > \.tfade \{([^}]*)\}/.exec(cssTxt2) || [, ''])[1];
  const tBandW = parseFloat((/width:\s*([\d.]+)em/.exec(tBandRule) || [, ''])[1]);
  const tStop = parseFloat(/\)\s*(\d+)%/.exec(tBandRule) ? /\)\s*(\d+)%/.exec(tBandRule)[1] : NaN);
  const A = (cp || {}).at || {}, E2 = (cp || {}).end || {}, RE = (cp || {}).re || {};
  const c1 = (A.cells0 || [])[1] || {}, cCode = (A.cells0 || [])[2] || {}, cTok = (A.cells0 || [])[3] || {};
  const cMix = (A.cells1 || [])[1] || {}, cNext = (A.cells1 || [])[2] || {};
  const capOk = !!A.wrapW && Math.abs(A.capW - A.wrapW) <= 1        // o numero e a caixa pintada
    && c1.w > 0 && c1.w <= A.wrapW + 1 && c1.lines >= 3;             // capa E embrulhou
  const brkOk = cTok.w <= A.wrapW + 1 && cTok.lines >= 2 && !cTok.full;  // nao-code parte-se
  const codeOk = cCode.full && cCode.w > A.wrapW + 20 && cCode.lines === 1
    && cCode.inkR <= cTok.left + 1;                                 // tinta nao invade a vizinha
  const mixedOk = !cMix.full && cMix.w <= A.wrapW + 1 && cMix.lines >= 2;
  const markOk = RE.full === 2;                                    // 2 celulas toda-code, nem mais uma
  const roomOk = A.room > 200 && A.reached === A.room && A.ox === 'auto';
  const tBandOk = A.bandR && parseFloat(A.bandR.op) > 0.9 && A.bandR.disp === 'block'
    && Math.abs(A.bandR.r - A.boxR) <= 1 && Math.abs(A.bandR.h - A.boxH) <= 1
    && A.bandL.disp === 'none' && parseFloat(A.fl || '0') < 0.02
    && A.mr && !A.ml
    && E2.sl >= A.room - 1 && !E2.mr && parseFloat(E2.fr || '1') < 0.02
    && E2.ml && parseFloat(E2.bandL.op) > 0.9 && E2.bandL.disp === 'block'
    && E2.bandR.disp === 'none'
    && A.bandW > 4 && Math.abs(A.rampX - A.bandW) < 0.6
    && isFinite(tBandW) && Math.abs(A.bandW - A.bandFont * tBandW) < 0.6;
  const tSolidOk = isFinite(tStop) && tStop >= 50 && (100 - tStop) / 100 <= 0.5
    && A.bandW * (100 - tStop) / 100 <= 8;
  const tStackOk = RE.boxes === 1 && RE.scrolls === 1 && Math.abs(RE.capAgain - RE.wrapAgain) <= 1 && RE.mr;
  const capWideOk = wide.capW > 400 && Math.abs(wide.capW - wide.wrapW) <= 1 && wide.mr
    && wide.lines >= 2 && wide.cellW <= wide.capW + 1;
  const capAll = capOk && brkOk && codeOk && mixedOk && markOk && roomOk && tBandOk && tSolidOk
    && capWideOk && tStackOk && ((cp || {}).page || {}).chatX <= 0 && ((cp || {}).page || {}).docX <= 0;
  console.log("  a coluna de prosa e a janela (o cap, as celulas de code e a banda da tabela):");
  console.log(`    ${JSON.stringify(A)}`);
  console.log(`    arrastado ate ao fim: ${JSON.stringify(E2)}`);
  console.log(`    depois de re-render: ${JSON.stringify(RE)} (want 1 caixa, 1 scroller, 2 celulas toda-code, o cap igual otra vez)`);
  console.log(`    banda da tabela: ${A.bandW}px pintados (token ${tBandW}em x fonte da caixa ${A.bandFont}px), rampa ate ${tStop}% => solidos ${Math.round(A.bandW * (100 - (tStop || 0)) / 100 * 10) / 10}px; o ramp do markMoreX e ${A.rampX}px; fundo ${JSON.stringify(A.fadeBg)}`);
  console.log(`    janelas: scroller ${A.wrapW}px · cap escrito ${A.capW}px · sobra ${A.room}px alcancado ${A.reached}px · tabela ${A.tableW}x${A.tableH} (antes da regra media 1917x85 e sobra 1604px)`);
  console.log(`    colunas: prosa ${c1.w}px/${c1.lines}ln · token ${cTok.w}px/${cTok.lines}ln (partiu-se) · code ${cCode.w}px/${cCode.lines}ln (isenta, tinta ${cCode.inkR} <= vizinha ${cTok.left}) · mista ${cMix.w}px/${cMix.lines}ln full=${cMix.full}`);
  console.log(`    janela larga (1200, o resize da sidebar é esta porta): cap ${wide.capW}px = scroller ${wide.wrapW}px · prosa ${wide.cellW}px em ${wide.lines} linhas (${wide.rects} rects ${JSON.stringify(wide.wide)}) · marcador aceso ${wide.mr} · ${JSON.stringify(wide.txt)}`);
  console.log(`    bandeiras: cap ${capOk} · parte-se ${brkOk} · code isenta ${codeOk} · mista nao isenta ${mixedOk} · marcas ${markOk} · sobra alcancada ${roomOk} · banda ${tBandOk} · banda estreita ${tSolidOk} · cap na janela larga ${capWideOk} · sem empilhar ${tStackOk} · pagina ao lado ${JSON.stringify((cp || {}).page)}`);
  await shot("prosecap", '.msg.capprobe');
  await ev(`(() => { (window.__cp || []).forEach(e => e.remove()); window.__cp = []; return 1; })()`);
  console.log(`  ${ok && cbOk && nxOk && bandOk && chipOk && capAll && syntaxOk ? "OK — the wrapper is the scroller, the table keeps its natural width, no column is wider than the window it is read in (a cell that is all code keeps its own and never breaks), a code block and a table both say «there is more to the right», a code block has a copy chip that copies ITS text, syntax highlighting preserves the text, and a nested block neither loses its scroller nor eats the turns after it"
    : `PROBLEM — as metades separadamente: tabela ${ok} · bloco de codigo ${cbOk} · aninhado+lote ${nxOk} · banda do codigo ${bandOk} · cap das colunas ${capAll} · syntax ${syntaxOk} (todas want true)`}`);

  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
}

if (want("sel")) {
  // ─── SELECTION: o que pode ser seleccionado, e até onde uma seleção chega ──────
  // Reportado do telefone em 2026-11-27: «um dedo do sítio errado e de repente
  // selecciona a página quase toda». Até essa data não havia UMA regra de user-select
  // no repositório, por isso cada cabeçalho de bolha («pi⋯»), cada ⋯, cada «✓ 8s»,
  // cada «Resultado:» e cada banda de aviso era texto selecionável — e um arrasto a
  // meio caminho não parava em lado nenhum. Dois donos, aferidos como par: o CSS diz
  // O QUE é texto (app.css inverteu: off para o chat, on para `.md`, `pre` e as
  // caixas); app.js diz até ONDE chega uma seleção: o TURNO, nunca além.
  // Uma seleção é aqui PLANTADA com setBaseAndExtent: um arrasto de rato sintético
  // não produz seleção nenhuma neste Chromium headless (medido: chars 0) e o
  // long-press do telefone não é reproduzível daqui. Plantar é exatamente o que a
  // guarda precisa de ver. É o último cenário do tier `area` de propósito: fecha com
  // um `fullResync()` (a porta que limpa a seleção), que limpa o chat.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(300);

  // ---- (1) o fixture e o que o CSS declara -------------------------------------- //
  // Three turns, each with a user bubble, an assistant bubble holding a fenced code
  // block, and a tool card with a six-line output box. The turns are what the clamp is
  // allowed to stop at, and every box is a double-tap target.
  const sd = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const NL = String.fromCharCode(10), BT = String.fromCharCode(96);
    const before = new Set([...chat.children]);
    for (let t = 1; t <= 3; t++) {
      addMsgMd('user', T('who_user'), 'a pergunta da vez numero ' + t + ' tem palavras para seleccionar', 'who_user');
      const md = 'resposta ' + t + ' com varias palavras para se seleccionar' + NL + NL +
        BT.repeat(3) + NL + 'codigo um de ' + t + NL + 'codigo dois ' + 'y'.repeat(60) + NL + 'codigo tres de ' + t + NL + BT.repeat(3);
      addMsgMd('assistant', 'pi', md, null);
      renderMessage({ role: 'toolCall', id: 'sc' + t, name: 'bash',
        arguments: { command: 'grep -n seleccao static/app.js' }, timestamp: Date.now() });
      renderMessage({ role: 'toolResult', toolCallId: 'sc' + t, toolName: 'bash', isError: false,
        timestamp: Date.now(), content: [{ type: 'text',
          text: Array.from({ length: 6 }, (_, i) => 'saida ' + t + '-L' + (i + 1) + ' ' + 'zz'.repeat(6)).join(NL) }] });
    }
    addMsg('system', 'webpi', 'uma linha do webpi, chrome desenhado por nos');   // chrome in the chat
    renderMessage({ role: 'compactionSummary', summary: 'um resumo de compactacao', tokensBefore: 246077,
      timestamp: Date.now() });                                                  // the divider is chrome too
    await wait(500);
    const mine = [...chat.children].filter((e) => !before.has(e));
    mine.forEach((el, i) => { el.dataset.selfix = 's' + i; });   // ours, readable by every later act
    const card = mine.find((e) => e.classList.contains('tool'));
    if (card && card.__openAuto) card.__openAuto();   // the AUTOMATIC door: __bulk is tested below
    await wait(300);
    const us = (sel) => { const e = chat.querySelector(sel); return e ? getComputedStyle(e).userSelect : 'MISSING'; };
    const usg = (sel) => { const e = document.querySelector(sel); return e ? getComputedStyle(e).userSelect : 'MISSING'; };
    return {
      mine: mine.length, users: mine.filter((e) => e.classList.contains('user')).length,
      boxes: { tres: !!chat.querySelector('.tres'), targs: !!chat.querySelector('.targs'),
               pre: !!chat.querySelector('.prebox > pre') },
      css: { who: us('.msg .who'), kebab: us('.msg .kebab'), tstat: us('.msg .tstat'),
             insep: us('.msg .insep'), outsep: us('.msg .outsep'), fade: us('.prebox .tfade'),
             card: us('.compactCard summary'), notice: us('.msg.system, .msg.warn'),
             front: us('.chatTop'),                   // may legitimately be absent (a loaded chat)
             userMd: us('.msg.user .md'), asstP: us('.msg:not(.tool) .md p'),
             code: us('.prebox > pre'), tres: us('.tres'), targs: us('.targs') },
      // the sidebar is NOT the chat's problem: a path and a session name get copied a lot
      side: { entry: usg('#sessionList .entry'), dir: usg('#dirList .entry'), active: usg('#activeInfo') },
      // static: the rule must also cover the diff box, which no fixture here paints
      cssText: (() => {
        const t = [...document.styleSheets].map((s) => { try { return [...s.cssRules].map((r) => r.cssText).join('\\n'); } catch (e) { return ''; } }).join('\\n');
        const m = /#chat \\.md,[^{]*\\{[^}]*user-select: text/.exec(t);
        return { textRule: m ? m[0] : null, hasTdiff: /\\.tdiff/.test(m ? m[0] : '') };
      })(),
      fixture: mine.map((e) => e.className),
    };
  })()`, true);
  console.log("seleção: o fixture e o que o CSS declara");
  console.log(`  fixture: ${sd && sd.mine} filhos novos, ${sd && sd.users} utentes; caixas ${JSON.stringify(sd && sd.boxes)}`);
  console.log(`  chrome (want none): ${JSON.stringify(sd && sd.css)}`);
  console.log(`  barra lateral (want nao-none): ${JSON.stringify(sd && sd.side)}`);
  console.log(`  a regra do texto declara .tdiff tambem? ${sd && sd.cssText && sd.cssText.hasTdiff} · ${JSON.stringify(sd && sd.cssText && sd.cssText.textRule)}`);

  // ---- (2) o corte: uma seleção fica no turno ------------------------------------ //
  const cl = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const kids = [...chat.children];
    const txtOf = (el) => { const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let t;
      while ((t = w.nextNode())) { if ((t.nodeValue || '').trim().length > 10) return t; } return null; };
    const ui = kids.map((k, i) => ({ k, i })).filter((x) => x.k.classList && x.k.classList.contains('user'));
    const s = document.getSelection();
    s.removeAllRanges();
    let fires = 0; const on = () => fires++;
    document.addEventListener('selectionchange', on);
    const owner = (node) => { let el = node && (node.nodeType === 1 ? node : node.parentElement);
      if (!el || !chat.contains(el)) return -1;
      while (el.parentElement && el.parentElement !== chat) el = el.parentElement;
      return el.parentElement === chat ? kids.indexOf(el) : -1; };
    // A) planted ACROSS a turn: the anchor must stay, the far end must stop at the edge
    const a = txtOf(ui[1].k), z = txtOf(ui[2].k);
    if (!a || !z) return { err: 'no text to plant' };
    s.setBaseAndExtent(a, 2, z, 5);
    await wait(250);
    const r = s.getRangeAt(0);
    const expected = (function () { let j = ui[1].i + 1; while (j < kids.length && !(kids[j].classList && kids[j].classList.contains('user'))) j++; return j - 1; })();
    const across = { anchorSame: s.anchorNode === a && s.anchorOffset === 2,
                     focusIdx: owner(s.focusNode), expectedEdge: expected,
                     fromIdx: owner(s.anchorNode), span: kids.filter((k) => r.intersectsNode(k)).length,
                     chars: s.toString().length, fires };
    // B) planted INSIDE one turn: the app must not touch it at all
    const an = txtOf(ui[2].k);
    const sameTurnBubble = kids[ui[2].i + 1];
    const fn = txtOf(sameTurnBubble);
    s.removeAllRanges(); await wait(120);
    s.setBaseAndExtent(an, 1, fn, 4);
    const f0 = { n: s.focusNode, o: s.focusOffset };
    await wait(250);
    const inside = { untouched: s.focusNode === f0.n && s.focusOffset === f0.o,
                     chars: s.toString().length, focusIdx: owner(s.focusNode) };
    // C) the whole chat at once (the «página quase toda» case): still ONE turn
    // the first user bubble to the last word of the conversation: the «quase a página
    // toda» case. The far end must stop at that turn's own edge — and the expected edge
    // is computed from the structure, never guessed from a count.
    const fu = kids.findIndex((k) => k.classList && k.classList.contains('user'));
    const g0 = txtOf(kids[fu]);
    let g1 = null; for (let k = kids.length - 1; k >= 0 && !g1; k--) g1 = txtOf(kids[k]);
    if (!g0 || !g1 || fu < 0) return { err: 'no ends to plant' };
    let e1 = fu + 1; while (e1 < kids.length && !(kids[e1].classList && kids[e1].classList.contains('user'))) e1++;
    e1 -= 1;
    s.removeAllRanges(); await wait(120);
    s.setBaseAndExtent(g0, 0, g1, (g1.nodeValue || '').length);
    await wait(250);
    const rc = s.getRangeAt(0);
    const whole = { span: kids.filter((k) => rc.intersectsNode(k)).length,
                    fromIdx: owner(s.anchorNode), focusIdx: owner(s.focusNode),
                    wantEdge: e1, turnBubbles: e1 - fu + 1,
                    of: kids.length, chars: s.toString().length };
    const fires2 = fires;
    document.removeEventListener('selectionchange', on);
    s.removeAllRanges();
    return { across, inside, whole, fires: fires2 };
  })()`, true);
  const ac = (cl || {}).across || {}, ins = (cl || {}).inside || {}, wh = (cl || {}).whole || {};
  const clampOk = !!cl && !cl.err
    && ac.anchorSame && ac.fromIdx >= 0 && ac.focusIdx === ac.expectedEdge
    && ac.chars > 5 && ac.fires <= 8                                   // no loop: bounded writes
    && ins.untouched && ins.chars > 5
    && wh.focusIdx === wh.wantEdge && wh.span === wh.turnBubbles && wh.chars > 5;
  console.log("  o corte pelo turno (plantada à mão, porque o rato sintético não selecciona nada):");
  console.log(`    A) de um turno para o outro: âncora no sítio ${ac.anchorSame} · fim foi para o índice ${ac.focusIdx} (queria ${ac.expectedEdge}) · âncora no índice ${ac.fromIdx} · bolhas atravessadas ${ac.span} · ${ac.chars} chars · selectionchange disparou ${ac.fires}x (queria <=8: escrever uma seleção dispara o evento, e um ciclo seria escrever para sempre)`);
  if (!clampOk) console.log(`    DIAG: objeto do corte: ${JSON.stringify(cl)}`);
  console.log(`    B) dentro do mesmo turno: intocada ${ins.untouched} (o par: só escrevemos quando está fora) · ${ins.chars} chars`);
  console.log(`    C) da primeira bolha ao fim da conversa: ${wh.fromIdx} → parou no índice ${wh.focusIdx} (queria ${wh.wantEdge}, o tope do turno) · atravessa ${wh.span} bolhas (o turno tem ${wh.turnBubbles}) · ${wh.chars} chars dum total de ${wh.of} filhos`);

  // ---- (3) a asa do dono: o dedo que segura a seleção não é do drawer ----------- //
  const hg = await ev(`(async () => {
    const s = document.getSelection();
    s.removeAllRanges();
    const kids = [...chat.children];
    // A step establishes its OWN state: our fixture bubble, parked in the middle of the
    // chat's window. «The last prose bubble inside the visible band» worked alone and
    // returned nothing in a loaded run, where the page's scroll is wherever the previous
    // scenario left it (measured in --scenario all, 2026-11-27).
    const own = kids.filter((e) => e.dataset.selfix !== undefined);
    // a real message's prose — NOT any own child with a .md p: the compaction divider
    // renders its summary as markdown too, and it is the last child painted (details.compactCard, no .msg ancestor)
    const md = own.filter((e) => e.classList.contains('msg') && !e.classList.contains('tool')
                                && !e.classList.contains('system'))
      .map((e) => e.querySelector('.md p')).filter(Boolean).pop();
    if (!md) return { err: 'the fixture has no prose bubble of its own' };
    const pb = md.closest('.msg');
    if (!pb) return { err: 'no .msg ancestor', md: md.tagName + '|' + md.textContent.slice(0, 20),
                      chain: (() => { let e = md, out = []; while (e && out.length < 6) { out.push(e.tagName + '.' + String(e.className).slice(0, 22)); e = e.parentElement; } return out; })(),
                      ownCls: own.map((e) => e.className) };
    const w = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
    let t = null; while ((t = w.nextNode())) { if ((t.nodeValue || '').length > 14) break; }
    if (!t) return { err: 'no text in that bubble' };
    const r = document.createRange();
    r.setStart(t, 0); r.setEnd(t, Math.min(t.nodeValue.length - 1, 12));
    // Establish the position the taps are measured at, then RE-ASSERT it: the app owns
    // the scroll (stickBottom pins the tail) and one write is not enough in a loaded run
    // — a single scrollTop lands and the page lands it back. The measurement is the
    // plant's OWN rect, not the bubble's box (a bubble taller than the window can never
    // be «inside» it).
    let held = null;
    for (let i = 0; i < 6; i++) {
      s.removeAllRanges(); s.addRange(r);
      const cW = chat.getBoundingClientRect(), rs = r.getClientRects();
      const top = rs.length ? rs[0].top : NaN;
      if (isFinite(top) && top >= cW.top + 4 && top < cW.top + cW.height - 40) {
        held = { tries: i, lineTop: Math.round(top), cTop: Math.round(cW.top), cH: Math.round(cW.height) };
        break;
      }
      chat.scrollTop += (rs.length ? rs[0].top : pb.getBoundingClientRect().top) - (cW.top + 60);
      await new Promise((rr) => setTimeout(rr, 130));
    }
    s.removeAllRanges(); s.addRange(r);
    if (!held) {
      const rs = r.getClientRects(), cW = chat.getBoundingClientRect();
      return { err: 'the plant never landed inside the chat window',
               firstRect: rs.length ? [Math.round(rs[0].top), Math.round(rs[0].bottom)] : 'no rect',
               chatBox: [Math.round(cW.top), Math.round(cW.height)],
               stick: (typeof stickBottom === 'undefined' ? 'no such global' : stickBottom) };
    }
    const rects = s.getRangeAt(0).getClientRects();
    const last = rects[rects.length - 1];
    const box = chat.getBoundingClientRect();
    return { near: { x: Math.round(last.left + 6), y: Math.round(last.top + last.height / 2) },
             far: { x: Math.round(box.left + 6), y: Math.round(box.top + 60) },
             held, selChars: s.toString().length, open: sbEl.classList.contains('open') };
  })()`, true);
  let gesture = { err: 'no selection to hold' };
  if (hg && hg.near) {
    const drag = async (from) => {
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y, id: 91 }] });
      for (let i = 1; i <= 6; i++)
        await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + i * 26, y: from.y, id: 91 }] });
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(420);
      return ev(`(() => ({ open: sbEl.classList.contains('open'),
        tf: sbEl.style.transform, sel: (document.getSelection().toString() || '').length }))()`, true);
    };
    const onHandle = await drag(hg.near);
    const farAway = await drag(hg.far);
    await ev(`(() => { if (sbEl.classList.contains('open')) closeSidebar(false); return sbEl.classList.contains('open'); })()`);
    await sleep(300);
    gesture = { onHandle, farAway, wasOpen: hg.open, selChars: hg.selChars };
  }
  const gh = (gesture.onHandle) || {}, gf = (gesture.farAway) || {};
  const handleOk = !gesture.err && gh.open === false && gh.sel > 5          // the finger stayed with the handle
    && gf.open === true && gf.sel === 0;                                    // elsewhere: the drawer wins AND the stale selection goes
  console.log("  quem é dono do dedo: a asa da seleção vs o drawer");
  console.log(`    seleção plantada para o gesto: ${hg && hg.selChars} chars · ponto junto à asa ${JSON.stringify(hg && hg.near)} · ponto longe ${JSON.stringify(hg && hg.far)} · plantada á 1ª linha em ${JSON.stringify(hg && hg.held)}${(hg && hg.near === undefined) ? ' · o acto devolveu: ' + JSON.stringify(hg) : ''}`);
  console.log(`    arrasto a começar NA asa (seleção de ${gesture.selChars} chars): aberto ${gh.open} · seleção ainda com ${gh.sel} chars · transform ${JSON.stringify(gh.tf)}`);
  console.log(`    arrasto a começar longe da seleção: aberto ${gf.open} (queria true) · seleção depois do gesto: ${gf.sel} chars (queria 0: o painel levou o dedo)`);

  // ---- (4) dois toques = UMA linha de uma caixa ------------------------------- //
  // The box is scrolled into view first: the fixture's FIRST turn sits above the
  // viewport (the chat auto-scrolled), and a point at y = -149 hits `HTML` — the door
  // was fine, the probe was tapping nothing (measured 2026-11-27: pointerup with
  // pointerType touch DID arrive, on HTML).
  const LINE_INFO = `(async (bx, idx) => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    bx.scrollIntoView({ block: 'center' }); await wait(250);
    const txt = bx.textContent;
    let at = 0;
    for (let i = 0; i < idx; i++) { const n = txt.indexOf('\\n', at); if (n < 0) return null; at = n + 1; }
    let end = txt.indexOf('\\n', at); if (end < 0) end = txt.length;
    const w = document.createTreeWalker(bx, NodeFilter.SHOW_TEXT);
    let n, seen = 0, sn = null, so = 0, en = null, eo = 0;
    while ((n = w.nextNode())) {
      const len = (n.nodeValue || '').length;
      if (sn === null && seen + len >= at) { sn = n; so = at - seen; }
      if (seen + len >= end) { en = n; eo = end - seen; break; }
      seen += len;
    }
    if (!sn || !en) return null;
    const r = document.createRange(); r.setStart(sn, so); r.setEnd(en, eo);
    const b = r.getBoundingClientRect();
    if (b.width < 4 || b.height < 4) return null;
    const p = { x: Math.round(b.left + 6), y: Math.round(b.top + b.height / 2), want: txt.slice(at, end) };
    const hit = document.elementFromPoint(p.x, p.y);
    if (!hit || hit.closest('.tres, .targs, .tdiff, .prebox > pre') !== bx) return { offscreen: [p.x, p.y] };
    return p;
  })`;
  const prepA = await ev(`(async () => {
    const box = [...chat.querySelectorAll('.tres')].pop();
    if (!box) return { err: 'no output box' };
    // establish the position the taps will be measured at (a loaded run may have this box
    // under the composer or above the window — the point then hits the wrong element)
    document.getSelection().removeAllRanges();
    // park the box in the window and RE-ASSERT it (one write lands, the app may land it back)
    let p1 = null;
    for (let i = 0; i < 4; i++) {
      p1 = await (${LINE_INFO})(box, 2);
      if (p1 && !p1.offscreen) break;
      const cW = chat.getBoundingClientRect();
      chat.scrollTop -= (box.getBoundingClientRect().top + box.offsetHeight / 2) - (cW.top + cW.height / 2);
      await new Promise((rr) => setTimeout(rr, 140));
    }
    return { p1, boxLen: box.textContent.length, boxLines: box.textContent.split('\\n').length };
  })()`, true);
  let dbl = { err: (prepA || {}).err || ((prepA || {}).p1 && prepA.p1.offscreen ? 'tap point off the box' : 'no points') };
  const tap = async (p) => {
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y, id: 5 }] });
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const selNow = () => ev(`(() => {
    const s = document.getSelection(), r = s.rangeCount ? s.getRangeAt(0) : null;
    const bx = [...document.querySelectorAll('.tres')].pop(), pr = [...document.querySelectorAll('.prebox > pre')].pop();
    return { chars: s.toString().length, text: s.toString(),
             inTres: !!(r && bx && bx.contains(r.startContainer)),
             inPre: !!(r && pr && pr.contains(r.startContainer)) }; })()`, true);
  if (prepA && prepA.p1 && !prepA.p1.offscreen) {
    await tap(prepA.p1); await sleep(420);                    // ONE tap: nothing selected
    const single = await selNow();
    await tap(prepA.p1); await sleep(120); await tap(prepA.p1); await sleep(340);
    const onTres = await selNow();
    const prepB = await ev(`(async () => {
      const pre = [...chat.querySelectorAll('.prebox > pre')].pop();
      if (!pre) return { err: 'no code block' };
      document.getSelection().removeAllRanges();
      let p2 = null;
      for (let i = 0; i < 4; i++) {
        p2 = await (${LINE_INFO})(pre, 1);
        if (p2 && !p2.offscreen) break;
        const cW = chat.getBoundingClientRect();
        chat.scrollTop -= (pre.getBoundingClientRect().top + pre.offsetHeight / 2) - (cW.top + cW.height / 2);
        await new Promise((rr) => setTimeout(rr, 140));
      }
      return { p2 };
    })()`, true);
    let onPre = { err: (prepB || {}).err || 'no point' };
    if (prepB && prepB.p2 && !prepB.p2.offscreen) {
      await tap(prepB.p2); await sleep(120); await tap(prepB.p2); await sleep(340);
      onPre = await selNow();
    }
    dbl = { single, onTres, onPre, want1: prepA.p1.want, want2: (prepB && prepB.p2) ? prepB.p2.want : null,
            boxLen: prepA.boxLen, lines: prepA.boxLines };
  }
  const lineOk = !dbl.err && !!dbl.single && dbl.single.chars === 0
    && !!dbl.onTres && dbl.onTres.text === dbl.want1 && dbl.onTres.inTres
    && dbl.onTres.chars < dbl.boxLen - 5                   // one line, not the box
    && !!dbl.onPre && dbl.onPre.text === dbl.want2 && dbl.onPre.inPre;
  console.log("  dois toques dentro de uma caixa:");
  console.log(`    um toque: ${dbl.single ? dbl.single.chars + ' chars seleccionados' : dbl.err} (queria 0: a porta é o DOIS toques)`);
  console.log(`    na caixa de output: ${JSON.stringify((dbl.onTres || {}).text)} queria ${JSON.stringify(dbl.want1)} · dentro da caixa ${dbl.onTres && dbl.onTres.inTres} · ${dbl.onTres && dbl.onTres.chars} chars duma caixa de ${dbl.boxLen} (${dbl.lines} linhas)`);
  console.log(`    no bloco de código markdown: ${JSON.stringify((dbl.onPre || {}).text)} queria ${JSON.stringify(dbl.want2)} · dentro do pre ${dbl.onPre && dbl.onPre.inPre}`);

  // ---- (5) as portas que a limpam --------------------------------------------- //
  // The bulk door repaints the box the selection lives in (the range would point at
  // detached text nodes), and a redraw may wipe the bubbles it points into. NOT the
  // plain page scroll: select → scroll → copy is a real flow, and with the turn cap a
  // selection that survives a scroll is still bounded by one turn.
  const dr = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const openBox = () => [...chat.querySelectorAll('.tres')].filter((b) => {
      const d = b.closest('details'); return d && d.open && b.getBoundingClientRect().height > 10; }).pop();
    let box = openBox();
    if (!box) { const card0 = [...chat.querySelectorAll('.msg.tool')].pop();
      if (card0 && card0.__openAuto) card0.__openAuto();
      await wait(300); box = openBox(); }
    const card = box && box.closest('.msg');
    if (!box || !card) return { err: 'no open box for the doors' };
    const s = document.getSelection();
    const tn = (el) => { const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let t;
      while ((t = w.nextNode())) { if ((t.nodeValue || '').length > 5) return t; } return null; };
    const b0 = tn(box), b1 = [...box.querySelectorAll('*')].map(tn).filter(Boolean).pop() || b0;
    s.removeAllRanges(); s.setBaseAndExtent(b0, 0, b1, b1.nodeValue.length);
    const before = s.toString().length;
    const at = { conn: box.isConnected, h: box.offsetHeight, kids: box.childNodes.length,
                 txt: box.textContent.length, rc: s.rangeCount, coll: s.isCollapsed,
                 anc: s.anchorNode && s.anchorNode.nodeName, chars: before,
                 detOpen: (() => { const d = box.closest('details'); return d ? d.open : 'no-details'; })() };
    card.__bulk(true);                                     // the human door on a bubble
    await wait(200);
    const afterBulk = { rangeCount: document.getSelection().rangeCount,
                        chars: document.getSelection().toString().length };
    const A = { get_messages: () => ({ messages: [{ role: 'user', content: [{ type: 'text',
                     text: 'a historia que a rede repos' }], timestamp: Date.now() }] }),
      get_state: () => ({ model: { id: 'x', input: [] }, thinkingLevel: 'off', isStreaming: false, isCompacting: false }),
      get_available_thinking_levels: () => ({ levels: ['off'] }), get_available_models: () => ({ models: [] }),
      get_commands: () => ({ commands: [] }), get_session_stats: () => ({ tokens: {}, contextUsage: {} }),
      get_entries: () => ({ entries: [], leafId: null }) };
    const real = window.postCommand;
    window.postCommand = (cmd, cb) => A[cmd.type] ? cb({ type: 'response', success: true, data: A[cmd.type]() }) : real(cmd, cb);
    const b2 = openBox() || box;
    const c0 = tn(b2), c1 = [...b2.querySelectorAll('*')].map(tn).filter(Boolean).pop() || c0;
    s.removeAllRanges(); s.setBaseAndExtent(c0, 0, c1, c1.nodeValue.length);
    const planted = s.toString().length;
    fullResync();
    await wait(700);
    window.postCommand = real;
    return { at, before, afterBulk, planted,
             afterSync: { rangeCount: document.getSelection().rangeCount,
                          chars: document.getSelection().toString().length,
                          bubbles: chat.querySelectorAll('.msg').length } };
  })()`, true);
  const db = (dr || {}).afterBulk || {}, ds = (dr || {}).afterSync || {};
  const doorOk = !!dr && !dr.err && dr.before > 5
    && (db.rangeCount === 0 || db.chars === 0)
    && dr.planted > 5 && (ds.rangeCount === 0 || ds.chars === 0)
    && ds.bubbles >= 1;                        // the redraw DID happen: the door is not a no-op
  console.log("  as portas que a limpam:");
  console.log(`    seleção dentro duma caixa: ${dr && dr.before} chars → depois de __bulk: rangeCount ${db.rangeCount}, ${db.chars} chars (queria 0)`);
  console.log(`    seleção plantada outra vez: ${dr && dr.planted} chars → depois de fullResync: rangeCount ${ds.rangeCount}, ${ds.chars} chars, ${ds.bubbles} bolhas pintadas (queria 0/0 e 1: a porta nao e um no-op)`);

  const css = (sd || {}).css || {}, side = (sd || {}).side || {};
  const chromeVals = { who: css.who, kebab: css.kebab, tstat: css.tstat, insep: css.insep,
                       outsep: css.outsep, fade: css.fade, card: css.card, front: css.front };
  const cssOk = !!sd && ['who', 'kebab', 'tstat', 'insep', 'outsep', 'fade', 'card'].every((k) => chromeVals[k] === 'none')
    && css.notice === 'none'                       // a webpi notice is chrome, not text
    // (no session rows exist in this sandbox: the sidebar half rests on the directory
    // row and #activeInfo, both of which always exist; a session row is the same class)
    && css.userMd === 'text' && css.asstP === 'text' && css.code === 'text'
    && css.tres === 'text' && css.targs === 'text'
    && side.entry !== 'none' && side.dir !== 'none' && side.active !== 'none'
    && !!((sd.cssText || {}).hasTdiff)
    && !!(sd.boxes && sd.boxes.tres && sd.boxes.targs && sd.boxes.pre);
  const cssTerms = { chromeAll: Object.values(chromeVals).every((v) => v === 'none'),
                     notice: !css.notice || css.notice === 'none', userMd: css.userMd, asstP: css.asstP,
                     code: css.code, tres: css.tres, targs: css.targs, sideEntry: side.entry,
                     sideDir: side.dir, sideActive: side.active, tdiff: !!((sd.cssText || {}).hasTdiff),
                     boxes: !!(sd.boxes && sd.boxes.tres && sd.boxes.targs && sd.boxes.pre) };
  console.log(`    DIAG: termos de css: ${JSON.stringify(cssTerms)} · termos das portas: ${JSON.stringify(dr)}`);
  console.log(`  flags: css=${cssOk} corte=${clampOk} asa=${handleOk} linha=${lineOk} portas=${doorOk} ` +
              `(todos want true) · chrome lido: ${JSON.stringify(chromeVals)}`);
  console.log(`  ${cssOk && clampOk && handleOk && lineOk && doorOk
    ? "OK — o chrome não é texto, uma seleção nunca sai do seu turno, a asa fica com o dedo, dois toques dão uma linha e os gestos/redesenho limpam-na"
    : "PROBLEM — algum dos cinco (ver flags acima)"}`);

  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
}


if (want("composer")) {
  // the field is ONE frame that visually holds both buttons on its last row,
  // without ever painting over the text: the textarea stays a column of its own
  // (that is what keeps its scrollbar to the left of the send icon), and the
  // button speaks in icons, the words living only in the tooltip.
  const cp = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const el = (id) => document.getElementById(id);
    const bx = (e) => { const b = e.getBoundingClientRect();
      return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom), h: Math.round(b.height) }; };
    const snap = () => {
      const f = bx(el('field')), i = bx(el('input')), a = bx(el('attachBtn')), s = bx(el('sendBtn'));
      const btn = el('sendBtn');
      return { f, i, a, s, state: btn.dataset.state, cls: btn.className,
        title: btn.title, aria: btn.getAttribute('aria-label'),
        glyphs: [...btn.querySelectorAll('svg')].filter(x => getComputedStyle(x).display !== 'none').map(x => x.getAttribute('class')),
        // both buttons fully inside the frame, hugging its bottom (the last row)
        inside: a.t >= f.t && a.b <= f.b && s.t >= f.t && s.b <= f.b && a.l >= f.l && s.r <= f.r,
        onRow: Math.abs(f.b - a.b) <= 6 && Math.abs(f.b - s.b) <= 6,
        // the text column never reaches under a button
        clear: i.l >= a.r && i.r <= s.l,
        taBorder: getComputedStyle(el('input')).borderTopWidth,
        frame: getComputedStyle(el('field')).borderTopWidth + '/' + getComputedStyle(el('field')).backgroundColor };
    };
    const type = (v) => { const t = el('input'); t.value = v; t.dispatchEvent(new Event('input', { bubbles: true })); };
    streaming = false; type(''); await wait(220); const one = snap();
    type('aaa' + String.fromCharCode(10) + 'x'.repeat(600)); await wait(260); const big = snap();
    type(''); streaming = true; updateSendBtn(); await wait(180); const stopS = snap();
    type('redirecionar'); await wait(180); const steerS = snap();
    const sel = el('langSel'); sel.value = 'pt'; sel.dispatchEvent(new Event('change')); await wait(220);
    const pt = { title: el('sendBtn').title, aria: el('sendBtn').getAttribute('aria-label') };
    sel.value = 'en'; sel.dispatchEvent(new Event('change')); await wait(220);
    streaming = false; updateSendBtn(); await wait(150);
    // the slash popup stays aligned with the frame it belongs to
    const ab = el('acBox'); ab.innerHTML = '<div class="ac">/cmd</div>'; ab.classList.add('show'); await wait(150);
    const ac = bx(ab), f2 = bx(el('field')); ab.classList.remove('show');
    const order = [...document.querySelector('main').children].map(e => e.id || e.tagName);
    return { one, big, stopS, steerS, pt, ac, f2, order }; })()`;
  if (!(await pageReady("composer"))) { console.log("  PROBLEM — the page never came back"); }
  const q = await ev(cp) || {};
  const [one, big, st, ste] = [q.one, q.big, q.stopS, q.steerS].map(x => x || {});
  const geomOk = [one, big, st, ste].every(x => x.inside && x.onRow && x.clear && x.taBorder === '0px');
  const grew = big.f && one.f && big.f.h > one.f.h + 20;
  const stateOk = one.state === 'send' && /idle/.test(one.cls) && String(one.glyphs) === 'ic-send'
    && st.state === 'stop' && /danger/.test(st.cls) && String(st.glyphs) === 'ic-stop'
    && ste.state === 'steer' && /amber/.test(ste.cls) && String(ste.glyphs) === 'ic-steer';
  const tipOk = one.title === one.aria && !!one.title && q.pt && q.pt.title === 'Redirecionar'
    && q.pt.aria === 'Redirecionar';
  const acOk = q.ac && q.f2 && Math.abs(q.ac.l - q.f2.l) <= 1 && Math.abs(q.ac.r - q.f2.r) <= 1 && q.ac.b <= q.f2.t;
  const ordOk = ['chat', 'attachBox', 'composer'].every((id) => (q.order || []).includes(id))
    && (q.order || []).indexOf('attachBox') + 1 === (q.order || []).indexOf('composer')
    && (q.order || []).indexOf('chat') < (q.order || []).indexOf('attachBox');
  console.log("composer: buttons live inside the field's last row, never over the text");
  console.log(`  one line  : field h=${one.f && one.f.h}, textarea h=${one.i && one.i.h}; inside=${one.inside} onRow=${one.onRow} clearOfButtons=${one.clear}; own border=${one.taBorder} frame=${one.frame}`);
  console.log(`  grew      : field h=${big.f && big.f.h} (was ${one.f && one.f.h}), buttons still on the bottom row: ${big.onRow}, still no overlap: ${big.clear}`);
  console.log(`  send state: ${one.state} [${one.cls}] glyph ${one.glyphs} title ${JSON.stringify(one.title)}`);
  console.log(`  steer/stop: ${ste.state} [${ste.cls}] glyph ${ste.glyphs} title ${JSON.stringify(ste.title)} | ${st.state} [${st.cls}] glyph ${st.glyphs} title ${JSON.stringify(st.title)}`);
  console.log(`  tooltip in pt: ${JSON.stringify(q.pt)} (baked at use time — must follow the language)`);
  console.log(`  /popup     : left ${q.ac && q.ac.l} vs field ${q.f2 && q.f2.l}, right ${q.ac && q.ac.r} vs ${q.f2 && q.f2.r}, above the field: ${q.ac && q.f2 && q.ac.b <= q.f2.t}`);
  console.log(`  main order : ${JSON.stringify(q.order)}`);
  // focus it the way a reader does — a synthetic focus() would not arm Chromium's
  // own ring, and that ring is a WHITE rounded rect around the text column, which
  // inside the frame reads as a stray white margin around the box
  const pre = await ev(`(() => { const e = document.getElementById('field'), b = e.getBoundingClientRect();
    return { l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height),
      border: getComputedStyle(e).borderTopColor, shadow: getComputedStyle(e).boxShadow }; })()`) || {};
  const pt = await ev(`(() => { const b = document.getElementById('input').getBoundingClientRect();
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; })()`);
  if (pt) {
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await sleep(300);
  }
  const foc = await ev(`(() => { const t = document.getElementById('input'), e = document.getElementById('field');
    const c = getComputedStyle(t), f = getComputedStyle(e), b = e.getBoundingClientRect();
    return { active: document.activeElement.id, outline: c.outlineStyle + '/' + c.outlineWidth,
      ring: f.borderTopColor, shadow: f.boxShadow,
      l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; })()`) || {};
  // the focus hint must be a real step in COLOUR at the SAME thickness: one
  // lighter neutral, no ring, no fatter border, and nothing may move
  const trip = (s) => ((s || '').match(/\d+/g) || []).slice(0, 3).map(Number);
  const lum = (c) => c.length === 3 ? 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] : -1;
  const rest = trip(pre.border), ring = trip(foc.ring);
  const step = lum(rest) >= 0 ? lum(ring) / lum(rest) : 0;
  const focusOk = foc.active === 'input' && foc.outline === 'none/0px'
    && foc.shadow === pre.shadow                        // no ring came back: same thickness
    && step > 1.4 && step < 4                       // clearly lighter, not a white slab
    && ring[2] - ring[0] <= 40                      // a neutral, not the accent (blue−red = 157)
    && foc.l === pre.l && foc.t === pre.t && foc.w === pre.w && foc.h === pre.h;
  console.log(`  focused     : outline ${foc.outline} (the white native ring must be gone); border ${pre.border} → ${foc.ring} at ${foc.shadow === pre.shadow ? 'the same thickness' : 'CHANGED thickness/shadow'} (luminance step x${step.toFixed(2)}, blue−red ${ring[2] - ring[0]}); box unmoved: ${foc.l === pre.l && foc.t === pre.t && foc.w === pre.w && foc.h === pre.h} (${pre.w}x${pre.h} → ${foc.w}x${foc.h})`);
  // the SAME hint on the app's other controls (the sidebar's selects, the path
  // box), no double ring inside the composer, and the openable images speak in
  // the hand, never a magnifier
  const oth = await ev(`(async () => {
    const gid = (x) => document.getElementById(x);
    const $ = gid;
    const trip = (el) => { const b = el.getBoundingClientRect();
      return { w: Math.round(b.width), h: Math.round(b.height) }; };
    const keys = ['pathInput', 'langSel', 'enterMode', 'goBtn'];
    // the path field is a LABEL you press to open the editor now, and a hidden element cannot
    // take focus — so this step opens the editor first (it measures the control that is really
    // there when you are typing a path) and closes it again on the way out
    setPathEdit(true);
    // the palette read live (no hardcoded triples): panel2, the resting border, the accent
    const base = { panel2: getComputedStyle(gid('field')).backgroundColor,
      border: getComputedStyle(gid('langSel')).borderTopColor,
      shadow: getComputedStyle(gid('langSel')).boxShadow,
      accent: getComputedStyle(gid('newSessBtn')).backgroundColor };
    // the sidebar checkboxes: drawn with those same tokens, never the OS box
    const cbx = gid('keepThink'), wasCk = cbx.checked;
    cbx.checked = false; await new Promise((r) => setTimeout(r, 160));
    const c0 = getComputedStyle(cbx);
    const un = { ap: c0.appearance, bg: c0.backgroundColor, border: c0.borderTopColor,
      w: Math.round(cbx.getBoundingClientRect().width), after: getComputedStyle(cbx, '::after').content };
    cbx.checked = true; await new Promise((r) => setTimeout(r, 160));
    const c1 = getComputedStyle(cbx), a1 = getComputedStyle(cbx, '::after');
    const on = { bg: c1.backgroundColor, border: c1.borderTopColor, after: a1.content,
      tick: a1.borderRightColor, w: Math.round(cbx.getBoundingClientRect().width) };
    cbx.checked = wasCk;
    const rest = {}; for (const k of keys) rest[k] = trip(gid(k));
    const out = {};
    // the hint fades (120ms), so reading the style in the same task as focus()
    // would report the transition's FIRST frame — wait, or every colour reads old
    for (const k of keys) { const el = gid(k); el.focus();
      await new Promise((r) => setTimeout(r, 250));
      const c = getComputedStyle(el);
      out[k] = { border: c.borderTopColor, shadow: c.boxShadow, outline: c.outlineStyle,
        restW: rest[k].w, restH: rest[k].h, w: trip(el).w, h: trip(el).h }; }
    gid('input').focus();                                    // the field wears the hint, not the textarea
    await new Promise((r) => setTimeout(r, 250));
    const ta = getComputedStyle(gid('input'));
    out.ta = { shadow: ta.boxShadow, borderW: ta.borderTopWidth, outline: ta.outlineStyle };
    out.field = getComputedStyle(gid('field')).borderTopColor;
    // staged chip: the hand («there is something to open»)
    attachImgs = [{ data: 'AA', mimeType: 'image/jpeg', thumb: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', name: 'x.jpg' }];
    renderChips();
    out.chip = getComputedStyle(document.querySelector('#attachBox .chip img')).cursor;
    out.chipX = getComputedStyle(document.querySelector('#attachBox .chip .x')).cursor;
    attachImgs = []; renderChips();
    // an image inside a bubble (same language, even if history drew it)
    const d = document.createElement('div'); d.className = 'msg';
    const im = document.createElement('img'); im.className = 'att'; d.appendChild(im); chat.appendChild(d);
    out.att = getComputedStyle(im).cursor; d.remove();
    // …and the image inside the stage (a tap there closes it)
    const sl = document.createElement('div'); sl.className = 'lbSlide';
    const si = document.createElement('img'); sl.appendChild(si); $('lbTrack').appendChild(sl);
    out.stage = getComputedStyle(si).cursor; sl.remove();
    out.base = base; out.cb = { un, on };
    setPathEdit(false);
    return out; })()`) || {};
  const sameHint = (k) => oth[k] && oth[k].border === foc.ring && oth[k].shadow === oth.base.shadow
    && oth[k].outline === 'none';
  const keys0 = ['pathInput', 'langSel', 'enterMode', 'goBtn'];
  const noShift = keys0.every((k) => oth[k] && oth[k].w === oth[k].restW && oth[k].h === oth[k].restH);
  const othOk = ['pathInput', 'langSel', 'enterMode'].every(sameHint) && noShift && oth.ta && oth.ta.shadow === 'none'
    && oth.ta.borderW === '0px' && oth.field === foc.ring
    && oth.chip === 'pointer' && oth.att === 'pointer' && oth.stage === 'pointer';
  console.log(`  other fields: ${['pathInput', 'langSel', 'enterMode'].map((k) => `${k} ${oth[k] && oth[k].border} (shadow ${oth[k] && oth[k].shadow})`).join('  ')}`);
  console.log(`  the frame   : textarea border ${oth.ta && oth.ta.borderW}/shadow ${oth.ta && oth.ta.shadow}; the FRAME takes the colour: ${oth.field === foc.ring} (${oth.field})`);
  console.log(`  cursors     : staged chip ${oth.chip}, its ✕ ${oth.chipX}, a bubble image ${oth.att}, the stage image ${oth.stage}`);

  // ---- the field hugs its text: whole lines, centred, one line when empty ----
  // (sizing scrollHeight against pixel caps left a half line visible and, on
  // mobile, an empty line under the text; and an EMPTY field that measures the
  // wrapped placeholder opens a tall empty box)
  const linesOf = `(async (txt) => {
    const t = document.getElementById('input');
    t.value = txt; t.dispatchEvent(new Event('input', {bubbles:true}));
    await new Promise((r) => setTimeout(r, 120));
    const cs = getComputedStyle(t), lh = parseFloat(cs.lineHeight);
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const frs = getComputedStyle(document.getElementById('field'));
    const tr = t.getBoundingClientRect(), rr = document.getElementById('field').getBoundingClientRect();
    const innerTop = rr.top + parseFloat(frs.borderTopWidth) + parseFloat(frs.paddingTop);
    const innerBot = rr.bottom - parseFloat(frs.borderBottomWidth) - parseFloat(frs.paddingBottom);
    const above = (tr.top - innerTop) + parseFloat(cs.paddingTop);
    const below = (innerBot - tr.bottom) + parseFloat(cs.paddingBottom);
    return { h: +tr.height.toFixed(1), lines: +(((tr.height - pad) / lh).toFixed(2)),
             centred: +Math.abs(above - below).toFixed(1),
             hidden: t.scrollHeight - t.clientHeight,
             minLines: cs.getPropertyValue('--grow-min-lines').trim(),
             maxLines: cs.getPropertyValue('--grow-max-lines').trim() };
  })`;
  for (const [what, txt, want] of [["empty", "", 1], ["1 line", "Muito bem!", 1],
                                   ["2 lines", "a\nb", 2], ["3 lines", "a\nb\nc", 3]]) {
    const r = await ev(`${linesOf}(${JSON.stringify(txt)})`);
    console.log(`  field ${what.padEnd(7)} ${JSON.stringify(r)}` +
      (r.lines === want ? "" : ` PROBLEM — expected exactly ${want} line(s), got ${r.lines}`) +
      (r.centred <= 2 ? "" : ` PROBLEM — the text sits ${r.centred}px off-centre in the frame`));
  }
  // the same steps at a desktop width: the field's own padding differs per tier
  // (9px there, 8px on mobile) precisely so that ONE line plus the padding lands
  // on the button circle (40px) — if the two drift apart, align-items:flex-end
  // parks the whole slack above the text and it reads as a bottom gap
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  for (const [what, txt, want] of [["empty@wide", "", 1], ["2 lines@wide", "a\nb", 2]]) {
    const r = await ev(`${linesOf}(${JSON.stringify(txt)})`);
    console.log(`  field ${what.padEnd(12)} ${JSON.stringify(r)}` +
      (r.lines === want ? "" : ` PROBLEM — expected exactly ${want} line(s), got ${r.lines}`) +
      (r.centred <= 2 ? "" : ` PROBLEM — the text sits ${r.centred}px off-centre in the frame`));
  }
  await cdp("Emulation.clearDeviceMetricsOverride");
  await sleep(300);
  // the hint is one line on purpose (the full sentence lives in the tooltip), so
  // it must not wrap: a wrapping placeholder sizes the EMPTY field, not the text
  const hintFit = await ev(`(() => {
    const t = document.getElementById('input');
    const c = document.createElement('canvas').getContext('2d'); c.font = getComputedStyle(t).font;
    const padX = parseFloat(getComputedStyle(t).paddingLeft) + parseFloat(getComputedStyle(t).paddingRight);
    return { ph: t.placeholder, phW: Math.round(c.measureText(t.placeholder).width),
             room: Math.round(t.clientWidth - padX), hint: t.title,
             fits: c.measureText(t.placeholder).width <= t.clientWidth - padX };
  })()`) || {};
  console.log(`  hint      : ${JSON.stringify(hintFit)}` +
    (hintFit.fits ? "" : " PROBLEM — the placeholder wraps, so it sizes the empty field") +
    (hintFit.hint ? "" : " PROBLEM — the full hint left the placeholder and the title"));
  await ev(`(() => { const t = document.getElementById('input'); t.value = ''; t.dispatchEvent(new Event('input', {bubbles:true})); return 1; })()`);
  await sleep(150);
  // the Enter-mode select moves the TOOLTIP only: the placeholder just labels the
  // field (the chord is an explicit sidebar option), so it must not change — and
  // the title must not go empty, that is where the explanation now lives
  const modeSwap = await ev(`(async () => {
    const sel = document.getElementById('enterMode');
    const read = () => ({ ph: document.getElementById('input').placeholder,
                          ti: document.getElementById('input').title });
    const before = read();
    sel.value = 'send'; sel.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 300));
    const after = read();
    sel.value = 'nl'; sel.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 300));
    return { before, after, restored: read() };
  })()`) || {};
  const moved = modeSwap.before && modeSwap.after && modeSwap.after.ti
    && modeSwap.before.ti !== modeSwap.after.ti;
  const phStable = modeSwap.before && modeSwap.after && modeSwap.before.ph === modeSwap.after.ph;
  console.log(`  hint/mode : ${JSON.stringify(modeSwap)}` +
    (moved ? "" : " PROBLEM — the tooltip did not follow the Enter mode") +
    (phStable ? "" : " PROBLEM — the placeholder labels the field, it must not track the mode"));
  // a real Tab press: buttons answer to :focus-visible, so the hint must appear
  // under keyboard navigation (a programmatic focus() would not arm it)
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await sleep(300);
  const kb = await ev(`(() => { const e = document.activeElement, c = getComputedStyle(e);
    return { id: e.id || e.tagName, shadow: c.boxShadow, outline: c.outlineStyle, border: c.borderTopColor }; })()`) || {};
  // a filled button keeps its own edge colour by rule, so the hint must be
  // written out for it — otherwise Tab would land with nothing painted
  const kbOk = kb.border === foc.ring && kb.shadow === (oth.base && oth.base.shadow) && kb.outline === 'none';
  console.log(`  Tab lands on: ${kb.id} → border ${kb.border} (wants ${foc.ring}), outline ${kb.outline}`);
  const cbOk = oth.cb && oth.cb.un.ap === 'none' && oth.cb.un.bg === oth.base.panel2
    && oth.cb.un.border === oth.base.border && oth.cb.un.after === 'none'
    // checked: the fill never changes, no colour anywhere in the box, and the
    // tick is the one white thing in it (a neutral tick measured 2.1:1 — read as
    // an empty box), while the edge only steps up (never to the accent)
    && oth.cb.on.bg === oth.base.panel2 && oth.cb.on.tick === 'rgb(255, 255, 255)'
    && oth.cb.on.after !== 'none'
    && lum(trip(oth.cb.on.border)) >= lum(trip(oth.base.border))
    && trip(oth.cb.on.border)[2] - trip(oth.cb.on.border)[0] <= 40
    && oth.cb.on.w === oth.cb.un.w;
  console.log(`  checkboxes  : off ${oth.cb && oth.cb.un.bg}/${oth.cb && oth.cb.un.border} (page: ${oth.base && oth.base.panel2}/${oth.base && oth.base.border}), on ${oth.cb && oth.cb.on.bg}/${oth.cb && oth.cb.on.border} with a ${oth.cb && oth.cb.on.tick} tick, native box: ${oth.cb && oth.cb.un.ap}, ${oth.cb && oth.cb.un.w}px either way`);
  // the glyph must sit in the middle of the round button — and not by its box:
  // by the INK's optical centre. Sample every path by arc length (a
  // length-weighted sample of the stroke IS the ink centroid), map it to the
  // screen with the element's own CTM, and compare with the circle's centre.
  // Two hosts now: the send button's three state glyphs AND the jump FAB's
  // speech bubble (a glyph in a circle is centred by its INK, not by its path
  // box: this bubble's long top edge carries most of the stroke, so its ink
  // centroid sits above the bbox centre and a box-fitted viewBox sits low).
  // The FAB only exists with ≥2 of my messages loaded, so seed them with the
  // real producer; measuring a display:none button is measuring nothing.
  const gl = await ev(`(async () => {
    const seed = ['aa', 'bb'].map(t => addMsgMd('user', T('who_user'), t, 'who_user'));
    await new Promise(r => setTimeout(r, 250));
    const out = {};
    const sample = (btn, tag) => {
      const br = btn.getBoundingClientRect();
      // one at a time: with all three shown the flex row would put them side by
      // side and every box offset would be a lie
      const all = [...btn.querySelectorAll('svg')];
      for (const svg of all) {
        for (const o of all) o.style.display = (o === svg ? 'block' : 'none');
        const sr = svg.getBoundingClientRect(), ctm = svg.getScreenCTM();
        let sx = 0, sy = 0, n = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1e9, by1 = -1e9, segs = 0;
        if (ctm) for (const p of svg.querySelectorAll('path')) {
          const L = p.getTotalLength(); if (!L) continue;
          const k = Math.max(10, Math.round(L * 2));
          for (let i = 0; i <= k; i++) {
            const q = p.getPointAtLength(L * i / k);
            const x = ctm.a * q.x + ctm.c * q.y + ctm.e, y = ctm.b * q.x + ctm.d * q.y + ctm.f;
            sx += x; sy += y; n++;
            if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
            if (y < by0) by0 = y; if (y > by1) by1 = y;
          }
          segs++;
        }
        for (const o of all) o.style.display = '';
        out[tag + ':' + (svg.getAttribute('class') || 'ic')] = {
          segs, n,
          ex: +(sx / (n || 1) - (sr.x + sr.width / 2)).toFixed(2),
          ey: +(sy / (n || 1) - (sr.y + sr.height / 2)).toFixed(2),
          boxEx: +(sr.x + sr.width / 2 - (br.x + br.width / 2)).toFixed(2),
          boxEy: +(sr.y + sr.height / 2 - (br.y + br.height / 2)).toFixed(2),
          margin: +Math.min(bx0 - sr.x, sr.x + sr.width - bx1, by0 - sr.y, sr.y + sr.height - by1).toFixed(2) };
      }
    };
    sample(document.getElementById('sendBtn'), 'send');
    const fab = document.getElementById('navFab');
    if (fab && getComputedStyle(fab).display !== 'none') sample(fab, 'navFab');
    seed.forEach(e => e.remove());
    return out; })()`) || {};
  const inked = Object.entries(gl).filter(([, g]) => g.segs > 0);
  // three INKED glyphs now: the two send-state strokes (ic-stop is a <rect>,
  // which getTotalLength cannot sample) plus the jump FAB's bubble
  const glyphOk = inked.length >= 3 && Object.keys(gl).some(k => k.indexOf('navFab:') === 0)
    && Object.values(gl).every((g) => Math.abs(g.boxEx) <= 0.6 && Math.abs(g.boxEy) <= 0.6)
    && inked.every(([, g]) => Math.abs(g.ex) <= 1.2 && Math.abs(g.ey) <= 1.2 && g.margin >= 0.8);
  console.log(`  glyphs      : ${inked.map(([k, g]) => `${k} ink off (${g.ex},${g.ey})px, svg box off (${g.boxEx},${g.boxEy}), ink margin ${g.margin}`).join(' | ')}`);
  console.log("  composer flags: " + Object.entries({ geomOk, grew, stateOk, tipOk, acOk, ordOk, focusOk, othOk, kbOk, cbOk, glyphOk }).map(([k,v]) => k+"="+v).join(" "));
  console.log(`  ${geomOk && grew && stateOk && tipOk && acOk && ordOk && focusOk && othOk && kbOk && cbOk && glyphOk ? "OK — one frame, two icons, text area untouched" : "PROBLEM — see the flags above"}`);
}

if (want("nav")) {
  // Jump between MY OWN messages: ONE popup, two triggers, one per tier — a chip
  // in the header immediately before the status on a wide window, a third FAB in
  // the right rail on a phone. Seeded through the real producers (user,
  // assistant, tool card, steered, image-only), then the real pager with the
  // compact scenario's stubbed bridge. Real mouse clicks + a real Escape key: a
  // popup that only opens for a programmatic .click() is a popup nobody uses.
  await ev(`window.__nerr = []; window.addEventListener('error', e => { window.__nerr.push(e.message + ' @' + e.lineno); });`);
  const navRead = () => ev(`(() => {
    const cr = chat.getBoundingClientRect();
    const R = (e) => { if (!e) return null; const b = e.getBoundingClientRect();
      return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top),
               b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
    const D = (id) => { const e = document.getElementById(id);
      if (!e) return { missing: true };
      const c = getComputedStyle(e);
      return Object.assign(R(e), { disp: c.display, op: c.opacity, pe: c.pointerEvents,
                                   cls: e.className }); };
    const pop = document.getElementById('navPop');
    const lst = pop && pop.querySelector('.navlist');   // the rows' own scroller
    const bk = document.getElementById('navBack');   // the open state lives on the
    const cnt = pop && pop.querySelector('.navcount');
    const fu = chat.querySelector('.msg.user');
    return {
      kids: [...document.querySelector('header').children].map(e => e.id || e.className),
      header: R(document.querySelector('header')),
      // the centered chip and the right-hand group: their boxes are what says
      // «nothing collides», in both chip states and with a long model name
      bulkBox: R(document.getElementById('bulkWrap')),
      // the chip's OWN anatomy: one glyph (the same artwork as the FAB) + one translatable
      // span. The svg must survive a language swap — if data-i18n ever moves back onto the
      // button, applyI18nStatic() writes textContent and silently deletes the artwork.
      chipKids: (() => { const b = document.getElementById('navBtn');
        const sv = b.querySelector('svg'); const cs = getComputedStyle(b);
        return { kids: [...b.children].map(c => c.tagName.toLowerCase()),
                 txt: ((b.querySelector('span[data-i18n]') || {}).textContent || '').trim(),
                 vb: sv ? sv.getAttribute('viewBox') : null,
                 box: R(sv), pad: cs.paddingTop + '/' + cs.paddingBottom,
                 h: cs.height, content: b.clientHeight,
                 kids2: [...b.children].map(c => Math.round(c.getBoundingClientRect().height)),
                 paths: [...b.querySelectorAll('path')].map(p => p.getAttribute('d')) }; })(),
      fabPaths: (() => { const b = document.getElementById('navFab');
        return b ? [...b.querySelectorAll('path')].map(p => p.getAttribute('d')) : null; })(),
      stBox: R(document.getElementById('status')),
      stTxt: (() => { const s = document.getElementById('statusText');
        return { box: R(s), cut: s.scrollWidth > s.clientWidth + 1,
                 txt: s.textContent, ttl: s.title }; })(),
      chip: D('navBtn'), fab: D('navFab'), fabTop: D('fabTop'), fabBottom: D('fabBottom'),
      back: D('navBack'),
      chatBox: R(chat),
      vw: window.innerWidth, vh: window.innerHeight,
      popBox: D('navPop'), shown: !!(bk && bk.classList.contains('show')),
      popScroll: pop ? { sh: pop.scrollHeight, ch: pop.clientHeight, st: pop.scrollTop } : null,
      listBox: lst ? Object.assign(R(lst), { oy: getComputedStyle(lst).overflowY }) : null,
      listScroll: lst ? { sh: lst.scrollHeight, ch: lst.clientHeight, st: lst.scrollTop } : null,
      head: pop ? [...pop.querySelectorAll('.navhead')].map(e => e.textContent.trim()) : null,
      // the ONE height token, read from the live popup: the tiers (phone 44px, wide
      // 68px) are what the two-line rule and the row heights hang on, so a media query
      // that stopped winning is visible here, not assumed
      rowh: pop ? getComputedStyle(pop).getPropertyValue('--rowh').trim() : '',
      rowmin: pop ? getComputedStyle(pop).getPropertyValue('--rowmin').trim() : '',
      // the row's own box arithmetic, read from the live page: what a row's height MUST be
      // is padding + its line boxes + the gap + the time's line box, so the check that a
      // row is content-sized needs no number copied out of the CSS
      rowCss: (() => { const r = pop && pop.querySelector('.navrow:not(.load)');
        if (!r) return null;
        const c = getComputedStyle(r), x = r.querySelector('.nx'), t = r.querySelector('.nt');
        return { pt: parseFloat(c.paddingTop) || 0, pb: parseFloat(c.paddingBottom) || 0,
                 gap: parseFloat(c.rowGap) || 0,
                 lhX: parseFloat(getComputedStyle(x).lineHeight) || 0,
                 lhT: t ? parseFloat(getComputedStyle(t).lineHeight) || 0 : 0 }; })(),
      headBox: pop ? R(pop.querySelector('.navhead')) : null,
      cueB: pop ? (() => { const e = pop.querySelector('.tfade:not(.up)'); if (!e) return null;
        const b = e.getBoundingClientRect();
        return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top),
                 b: Math.round(b.bottom), op: getComputedStyle(e).opacity }; })() : null,
      headTxt: pop ? R(pop.querySelector('.navhead span')) : null,
      count: cnt ? cnt.textContent.trim() : null, countR: R(cnt),
      rows: pop ? [...pop.querySelectorAll('.navrow')].map(r => ({
              load: r.classList.contains('load'),
              x: ((r.querySelector('.nx') || {}).textContent || '').trim(),
              t: ((r.querySelector('.nt') || {}).textContent || '').trim(),
              nx: R(r.querySelector('.nx')), nt: R(r.querySelector('.nt')),
              pr: Math.round(parseFloat(getComputedStyle(r).paddingRight) || 0),
              lh: Math.round(parseFloat(getComputedStyle(r.querySelector('.nx') || r).lineHeight) || 0),
              box: R(r) })) : null,
      users: chat.querySelectorAll('.msg.user').length,
      kids2: chat.childElementCount,
      stickBottom: stickBottom,
      top: Math.round(chat.scrollTop),
      gap: Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight),
      chatTop: Math.round(cr.top),
      firstUser: fu ? { top: Math.round(fu.getBoundingClientRect().top - cr.top),
                        head: Math.round(((fu.querySelector('.who') || fu).getBoundingClientRect().top) - cr.top) } : null,
      jumps: chat.querySelectorAll('.msg.jump').length,
      field: R(document.getElementById('field')),
      composer: R(document.getElementById('composer')),
      main: R(document.querySelector('main')),
    }; })()`);
  const clickXY = async (x, y) => {
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await sleep(160);
  };
  const clickBox = async (b) => { if (!b) return false; await clickXY(Math.round(b.l + b.w / 2), Math.round(b.t + b.h / 2)); return true; };
  // the same press WITHOUT the settle: a fade has to be sampled while it runs,
  // otherwise a finished transition is indistinguishable from an instant one
  const pressAt = async (x, y) => {
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  // the head is never shorter than the rows under it, and the words sit in the
  // MIDDLE of the row they belong to (the row's height exists for the text, not
  // for air): the distance from the text's line box to the row's box centre must
  // be ~0, on BOTH tiers and for the head's own label too
  const fitOf = (x, wide) => {
    const hs = (x.rows || []).map(r => r.box.h);
    const d = (c, box) => c ? Math.abs((c.t + c.h / 2) - (box.t + box.h / 2)) : 999;
    // the phone tier: the words and the time are on ONE line, so each of them must sit in the
    // middle of the row (the height token exists for the text, not for air)
    const onLine = (r) => d(r.nx, r.box) <= 1.5 && (!r.nt || d(r.nt, r.box) <= 1.5);
    // the wide tier: the row is a COLUMN (asked 2025-11-26: «a data/hora do lado direito, numa
    // linha à parte»), so what must be centred is the CONTENT BLOCK (words + time); the time
    // must be UNDER the words and hard right inside the row's own padding; and the words must
    // reach the far edge, because the full width is exactly what the time leaving the line
    // bought. The pager row has no time, so it is checked by the centring only.
    const inColumn = (r) => {
      if (!r.nx) return true;
      if (!r.nt) return d(r.nx, r.box) <= 1.5;
      const top = Math.min(r.nx.t, r.nt.t), bot = Math.max(r.nx.b, r.nt.b);
      return Math.abs((top + bot) / 2 - (r.box.t + r.box.h / 2)) <= 1.5
        && r.nt.t >= r.nx.b - 1
        // the words' box is exactly what the words occupy: in a COLUMN the base rule's
        // `flex: 1` points at the VERTICAL axis, so a .nx that was not told to stop growing
        // eats all the leftover row height and the 3px of air silently becomes whatever is
        // left over (measured: the box went from 34px of two lines to ~49px and every
        // other measurement in this rule stayed green — the clamp never notices)
        && r.nx.h <= 2 * r.lh + 2
        && Math.abs(r.nt.r - (r.box.r - r.pr)) <= 1.5
        && r.nx.r >= r.box.r - r.pr - 2;
    };
    return { headH: x.headBox && x.headBox.h, rows: hs.join('/'),
      // the two tiers want OPPOSITE things of the head, and both are the request:
      // on the phone the caption is a few px TALLER than a row (a strip shorter than the
      // rows under it was the original complaint), while on a wide window the head and
      // the pager row are CHROME, not one of my messages, and must stay no TALLER than
      // the rows they sit with (asked 2026-11-23: «o header «as minhas mensagens» e o
      // botão «conversa compactada» não precisam de ficar com a altura das mensagens»).
      // In both tiers it is still a 44px strip — some padding, never a bare hairline.
      head: !!x.headBox && hs.length > 0 && x.headBox.h >= 44 && (wide
        ? x.headBox.h <= Math.min(...hs) : x.headBox.h >= Math.max(...hs)),
      txt: (x.rows || []).every(wide ? inColumn : onLine),
      headTxt: !!x.headBox && !!x.headTxt && d(x.headTxt, x.headBox) <= 1.5,
      off: (x.rows || []).map(r => Math.round(d(r.nx, r.box) * 10) / 10).join(','),
      tall: hs.every(h => h >= 44) && !!x.headBox && x.headBox.h >= 44 };
  };
  const key = async (k) => {
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: k === "Escape" ? 27 : 0 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: k === "Escape" ? 27 : 0 });
    await sleep(200);
  };
  const seed = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
    BRANCH = null; BRANCH_CUT = 0; stickBottom = true;
    const me = (key, txt, ago) => { const el = addMsgMd('user', T(key), txt, key); el.__ts = Date.now() - ago; return el; };
    me('who_user', 'porque falha o build de producao?' + String.fromCharCode(10) + 'e uma segunda linha que ninguem le', 5 * 3600e3);
    addMsgMd('assistant', 'pi', 'porque falta um include no topo do ficheiro', null);
    toolCard('bash', { command: 'make -j8' }, false, { key: 'tool_ok', tail: ' 8s' });
    // long filler: the chat must really scroll at a desktop height, or a "jump"
    // moves nothing and every scroll assertion below passes for the wrong reason
    for (let i = 0; i < 6; i++) addMsgMd('assistant', 'pi', ('paragrafo de contexto ' + i + ' ').repeat(40), null);
    me('who_user', 'corre os testes unitarios ' + 'e diz-me quantos falharam, incluindo os que precisam de rede e os que correm sozinhos no sandbox de cada cenario, porque quero saber se algum deles depende de um ficheiro que nao esta la', 4 * 3600e3);
    appendLive('a correr testes agora mesmo'); finalizeLive('a correr testes agora mesmo', null, null, Date.now() - 3 * 3600e3);
    for (let i = 0; i < 4; i++) addMsgMd('assistant', 'pi', ('resultado ' + i + ' passou ' + i + ' de 12 ').repeat(30), null);
    me('who_user_steer', 'redireciona para os testes rapidos', 2 * 3600e3);
    const img = me('who_user', '', 600e3);
    appendImgs(img, [{ type: 'image', mimeType: 'image/gif', thumb: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }]);
    setupFrontier(false);
    chat.scrollTop = chat.scrollHeight;
    await wait(200);
    return 1; })()`;

  // ---- desktop tier: the chip belongs to the header's right-hand group ----
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  await ev(`(() => { chat.innerHTML = ''; setupFrontier(false); return 1; })()`);
  await sleep(200);
  const s0 = await navRead();
  const gate0 = s0.chip.disp === 'none' && s0.fab.disp === 'none';
  // The gate is read from the CLASS, not from the display: each trigger is only
  // displayed by its own tier, so on a wide window the FAB is `none` whatever the
  // gate says and a display-based gate test would pass for the wrong reason.
  const gated = (x) => (x.cls || '').split(/\s+/).includes('on');
  // ONE of my messages on screen is NOT «nowhere to jump» while the pager says
  // older ones are hidden: after a compaction the live window legitimately starts
  // mid-conversation, and a trigger that disappears because of where the cut
  // landed reads as «o botão desapareceu» (measured live: 1 user message on screen,
  // 106 older hidden, chip and FAB both absent). The honest boundary is nothing to
  // jump to AND nothing more to load — then, and only then, the trigger is away.
  await ev(`(async () => {
    chat.innerHTML = ''; if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
    BRANCH = null; BRANCH_CUT = 0; stickBottom = true;
    const el = addMsgMd('user', T('who_user'), 'a unica mensagem desta janela', 'who_user');
    el.__ts = Date.now() - 3600e3;
    for (let i = 0; i < 6; i++) addMsgMd('assistant', 'pi', ('paragrafo de contexto ' + i + ' ').repeat(40), null);
    setupFrontier(true); chat.scrollTop = chat.scrollHeight;
    await new Promise(r => setTimeout(r, 200)); return 1; })()`);
  await sleep(300);
  const g1 = await navRead();
  const gate1 = gated(g1.chip) && gated(g1.fab);
  await clickBox(g1.chip); await sleep(320);
  const g1o = await navRead();
  const gate1List = g1o.shown && (g1o.rows || []).length === 2 && g1o.rows[0].load
    && !g1o.rows[1].load && g1o.count === '1';
  await key("Escape"); await sleep(150);
  await ev(`(() => { setupFrontier(false); return 1; })()`); await sleep(250);
  const g2 = await navRead();
  const gate2 = !gated(g2.chip) && !gated(g2.fab);
  // …and with NONE of my messages loaded but the pager still a button, the trigger
  // is there: its list is the pager row, and from the rail that is the only door
  // to the older turns (the chat's own marker is at the top, which you cannot
  // reach without scrolling to it first).
  await ev(`(() => { chat.innerHTML = ''; if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
    BRANCH = null; BRANCH_CUT = 0;
    for (let i = 0; i < 4; i++) addMsgMd('assistant', 'pi', ('paragrafo de contexto ' + i + ' ').repeat(40), null);
    setupFrontier(true); return 1; })()`);
  await sleep(300);
  const g3 = await navRead();
  const gate3 = gated(g3.chip) && gated(g3.fab);
  await clickBox(g3.chip); await sleep(320);
  const g3o = await navRead();
  const gate3List = g3o.shown && (g3o.rows || []).length === 1 && g3o.rows[0].load;
  await key("Escape"); await sleep(150);
  await ev(seed); await sleep(350);
  const a = await navRead();
  if (a.gap > 2) await ev(`(() => { stickBottom = true; chat.scrollTop = chat.scrollHeight; chat.dispatchEvent(new Event('scroll')); return 1; })()`);
  const chipIdx = a.kids.indexOf('navBtn'), statusIdx = a.kids.indexOf('status'), bulkIdx = a.kids.indexOf('bulkWrap');
  // the chip is CENTERED on the window (asked 2025-11-21) and is out of the flex row,
  // so the right-hand group is «ícone · status»: the DOM order below is only about the
  // markup (the chip is absolutely placed); what matters is the painted geometry —
  // the chip centred on the viewport, the group hugging the right, and daylight between.
  const chipCentre = a.chip.l + a.chip.w / 2;
  const chipOk = a.chip.disp !== 'none' && chipIdx >= 0 && bulkIdx === chipIdx + 1 && bulkIdx + 1 === statusIdx
    && a.chip.r <= a.header.r && a.chip.t >= a.header.t && a.chip.b <= a.header.b
    && Math.abs(chipCentre - a.vw / 2) <= 1          // centred on the WINDOW, not on the row
    && a.chip.r + 4 <= a.bulkBox.l                   // and never touching the icon/status
    && a.bulkBox.r <= a.stBox.l && a.stBox.r <= a.header.r + 1
    && a.header.h === s0.header.h;                   // the chip must not grow the bar
  console.log("nav (jump between my messages) — one popup, two triggers");
  console.log(`  gate       : 0 user msgs -> chip ${s0.chip.disp}, fab ${s0.fab.disp} (want none/none); ${a.users} user msgs -> chip ${a.chip.disp}, fab ${a.fab.disp}`);
  console.log(`  gate 1/old : 1 message + a pager -> gated on: ${gate1} (want true); its list: ${(g1o.rows || []).length} rows, the first is the pager: ${!!(g1o.rows || [])[0] && g1o.rows[0].load}, count ${JSON.stringify(g1o.count)}; 1 message with NOTHING hidden -> gated on: ${gated(g2.chip)} (want false); 0 messages + a pager -> ${gate3} (want true), its list ${(g3o.rows || []).length} row(s) and it is the pager: ${!!(g3o.rows || [])[0] && g3o.rows[0].load}`);
  console.log(`  header     : ${JSON.stringify(a.kids)} — chip idx ${chipIdx} → ícone ${bulkIdx} → status ${statusIdx} (want consecutive); chip x ${a.chip.l}..${a.chip.r} centre ${Math.round(chipCentre)} (window centre ${a.vw / 2}), icon ${a.bulkBox.l}..${a.bulkBox.r}, status ${a.stBox.l}..${a.stBox.r} (header right ${a.header.r}); header h ${a.header.h} (baseline ${s0.header.h}); page gap ${a.gap} (the chat must scroll for a jump to mean anything)`);

  // the header band, chip up and the page NOT dimmed — the placement itself
  await shot("nav-header", "header");
  // the status cap: an ABSURD model name is the only thing that may be cut, and even
  // then it may never walk into the centered chip (its full text stays readable
  // through the title). This is the collision the old design cited against centering
  // the chip; the cap answers it. The chip's own width in BOTH languages is printed
  // too, because --navchip (the token the cap reads) has to cover the wider one.
  await ev(`(() => { LAST_MODEL = ('claude-opus-4-1-thinking-' + 'abcdefghij').repeat(8); updateStatus(true, null, null); return 1; })()`);
  await sleep(200);
  const cap = await navRead();
  const capOk = cap.stTxt.cut && cap.bulkBox.l >= a.chip.r + 4 && cap.stBox.r <= cap.header.r + 1
    && cap.stTxt.ttl === cap.stTxt.txt && cap.header.h === s0.header.h;
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'pt'; s.dispatchEvent(new Event('change')); return 1; })()`);
  await sleep(250);
  const capPt = await navRead();
  await shot("nav-header-pt", "header");
  // the pt label is the widest real string, and it must still leave daylight
  const capPtOk = capPt.chip.w > cap.chip.w && capPt.bulkBox.l >= capPt.chip.r + 4
    && Math.abs(capPt.chip.l + capPt.chip.w / 2 - capPt.vw / 2) <= 1;
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'en'; s.dispatchEvent(new Event('change')); LAST_MODEL = ''; updateStatus(...LAST_ST); return 1; })()`);
  await sleep(200);
  const capBack = await navRead();
  const capBackOk = !capBack.stTxt.cut && capBack.stBox.l >= capBack.bulkBox.r;
  console.log(`  cap        : absurd model (${cap.stTxt.txt.length} ch) -> cut=${cap.stTxt.cut} status ${cap.stBox.l}..${cap.stBox.r}, ícone ${cap.bulkBox.l}..${cap.bulkBox.r} vs chip right ${a.chip.r} (daylight ${cap.bulkBox.l - a.chip.r}px), title kept=${cap.stTxt.ttl === cap.stTxt.txt}; chip width en ${cap.chip.w}px / pt ${capPt.chip.w}px (pt still centred, ícone daylight ${capPt.bulkBox.l - capPt.chip.r}px); restored -> cut=${capBack.stTxt.cut}`);

  // the chip's artwork is the SAME drawing as the rail FAB's (one glyph, two tiers), it is
  // drawn at scale exactly 1 (viewBox side == CSS px), and it never comes near the svg's
  // box (the round caps of the bubble's strokes are the extremes). A shrunk copy is not a
  // smaller icon, it is an unreadable one: the letter's clear space is 1.8 glyph units, so
  // at 16 CSS px it would be 1.4px — under the floor — and every stroke would land on a
  // fractional pixel phase (the seam the bulk glyph note is about).
  const sameGlyph = JSON.stringify(a.chipKids.paths) === JSON.stringify(a.fabPaths);
  const sc = a.chipKids.box && a.chipKids.box.w / parseFloat((a.chipKids.vb || '0 0 1 1').split(' ')[2]);
  // the pill is stretched by the header's padding box (39px of a 40px band — it was that
  // way before the glyph existed, which is why the header's height never moves), so what
  // can go wrong is the ARTWORK: it must be the same drawing at scale exactly 1, sitting
  // in the middle of the pill with real air above and below it.
  const glyphOk = a.chipKids.kids[0] === 'svg' && a.chipKids.kids[1] === 'span'
    && Math.abs(sc - 1) < 1e-6
    && Math.abs((a.chipKids.box.t + a.chipKids.box.h / 2) - (a.chip.t + a.chip.h / 2)) <= 1
    && a.chip.h - a.chipKids.box.h >= 8
    && a.chipKids.box.w >= 21;   // < 21px and the letter's 1.8u clear space is under 1.8px
  // the chip is a whole glyph plus words, so the desktop FLOOR (761px) is where a long
  // model name and the widest label meet: the chip stays centred, the group stays clear
  const floor = {};
  for (const [w, lang] of [[761, 'en'], [761, 'pt']]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
    await ev(`(() => { const s = document.getElementById('langSel'); s.value = '${lang}'; s.dispatchEvent(new Event('change')); LAST_MODEL = 'claude-opus-4-1-20250929-thinking-identifier-very-long-for-the-test'; updateStatus(true, null, null); return 1; })()`);
    await sleep(250);
    const f = await navRead();
    floor[lang] = { centred: Math.abs(f.chip.l + f.chip.w / 2 - f.vw / 2) <= 1,
      daylight: f.bulkBox.l - f.chip.r, inHeader: f.chip.r <= f.header.r && f.stBox.r <= f.header.r + 1,
      noScroll: (await ev('document.documentElement.scrollWidth')) <= f.vw, chipW: f.chip.w, cut: f.stTxt.cut };
    await ev(`(() => { LAST_MODEL = ''; updateStatus(...LAST_ST); return 1; })()`);
    await sleep(150);
  }
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
  // the loop must leave the language as it found it: every later step assumes English
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'en'; s.dispatchEvent(new Event('change')); LAST_MODEL = ''; updateStatus(...LAST_ST); return 1; })()`);
  await sleep(250);
  const floorOk = floor.en.centred && floor.en.daylight >= 4 && floor.en.inHeader && floor.en.noScroll
    && floor.pt.centred && floor.pt.daylight >= 4 && floor.pt.inHeader && floor.pt.noScroll && floor.pt.cut;
  console.log(`  761 floor  : en chip ${floor.en.chipW}px centred=${floor.en.centred} ícone daylight ${floor.en.daylight}px no-hscroll=${floor.en.noScroll} | pt chip ${floor.pt.chipW}px centred=${floor.pt.centred} daylight ${floor.pt.daylight}px cortado=${floor.pt.cut}`);
  console.log(`  chip glyph : kids ${JSON.stringify(a.chipKids.kids)} h ${a.chipKids.kids.join('/')} viewBox ${JSON.stringify(a.chipKids.vb)} scale ${sc}; chip box h ${a.chip.h} (computed ${a.chipKids.h}, content ${a.chipKids.content}, padding ${a.chipKids.pad}, children ${JSON.stringify(a.chipKids.kids2)}) in a ${a.header.h}px header; the same paths as the FAB: ${sameGlyph}`);

  // at rest the backdrop is invisible AND inert (a fixed overlay that eats taps
  // while hidden is the classic way a feature grows an invisible bug)
  const backRest = a.back.op === '0' && a.back.pe === 'none';
  // open by a real click on the chip, sampled MID-fade and then at rest
  await pressAt(Math.round(a.chip.l + a.chip.w / 2), Math.round(a.chip.t + a.chip.h / 2));
  await sleep(70);
  const mid = await navRead();
  await sleep(400);
  const b = await navRead();
  const fadeOk = Number(mid.back.op) > 0.05 && Number(mid.back.op) < 0.9
    && Number(mid.chip.op) === 1                     // the desktop chip does NOT step aside
    && Number(b.back.op) === 1 && Number(b.chip.op) === 1;
  const listOk = b.shown && (b.rows || []).length === a.users
    && (b.rows || []).every((r) => !r.load)
    && (b.rows || []).every((r) => r.x.indexOf('include') === -1 && r.x.indexOf('make -j8') === -1)
    && (b.rows || []).some((r) => r.x.indexOf('por que') === 0 || r.x.indexOf('porque') === 0)
    && (b.rows || []).some((r) => r.x === '') === false
    && (b.rows || []).every((r) => /\d/.test(r.t));
  const cntOk = b.count === String(a.users) && b.countR && b.popBox && b.countR.r >= b.popBox.r - 18;
  await shot("nav-desktop");   // the modal list, the dimmed page behind it
  // the popup is a MODAL: vertically centred on the screen, the page behind it
  // dimmed — and the backdrop is what makes an outside click an outside click
  const modalOk = b.shown && b.popBox
    && b.back.l <= 1 && b.back.t <= 1 && b.back.r >= b.vw - 1 && b.back.b >= b.vh - 1
    && Math.abs((b.popBox.t + b.popBox.b) / 2 - b.vh / 2) <= 10
    && b.popBox.b <= b.field.t                        // never over the composer
    && b.back.pe !== 'none';
  console.log(`  popup      : shown=${b.shown} rows=${(b.rows || []).length} (want ${a.users}) head=${JSON.stringify(b.head)} counter=${JSON.stringify(b.count)} at x=${b.countR && b.countR.r} (popup right ${b.popBox && b.popBox.r})`);
  console.log(`  rows       : ${JSON.stringify((b.rows || []).map(r => r.x))}`);
  console.log(`  times      : ${JSON.stringify((b.rows || []).map(r => r.t))}`);
  console.log(`  modal      : backdrop ${b.back.l},${b.back.t} -> ${b.back.r},${b.back.b} (window ${b.vw}x${b.vh}), opacity ${b.back.op}, pointer-events ${b.back.pe}; popup centre y ${b.popBox && Math.round((b.popBox.t + b.popBox.b) / 2)} (screen ${b.vh / 2}), above the field: ${b.popBox && b.popBox.b <= b.field.t}`);
  console.log(`  fades      : backdrop ${a.back.op} -> ${mid.back.op} -> ${b.back.op}; chip opacity ${a.chip.op} -> ${mid.chip.op} -> ${b.chip.op} (desktop: the chip stays at 1 while its own list is open); at rest the backdrop is invisible+inert: ${backRest}`);
  // …and the visible chip is NOT a second door: the dimmer sits above the header, so a click
  // landing on the chip is an outside click (the list closes), and the same button opens it
  // again afterwards. What must not happen is the chip vanishing (that was the old design).
  await clickBox(b.chip); await sleep(320);
  const afterChip = await navRead();
  const chipDoorOk = afterChip.shown === false && Math.abs(Number(afterChip.chip.op) - 1) < 0.06;
  await clickBox(afterChip.chip); await sleep(350);
  const reOpen = await navRead();
  const reopenOk = reOpen.shown && (reOpen.rows || []).length === a.users && Number(reOpen.chip.op) === 1;
  console.log(`  chip under the dimmer: opacity while open ${b.chip.op}; a click on it closes the list (the dimmer is above it): ${chipDoorOk}; the same button opens it again: ${reopenOk}`);
  // The pill's OWN BOX, on the device grid: the artwork inside it obeys the viewBox phase
  // rule, but `margin:auto` centring parks its left edge on a fraction of a pixel for most
  // window widths (measured 547.875 at 1200px, DPR 1) — and then the pill's two top edges
  // land in DIFFERENT phases, which is the seam class («vê-se subtilmente as letras por
  // trás»). snapLiveBoxes() puts it back; a lone `left` would move it only HALF (the two
  // auto margins share it), so `right`/`bottom` mirror it.
  const chipGrid = await ev(`(() => { const c = document.getElementById('navBtn');
    const b = c.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
    const off = (v) => { const x = v * dpr; return Math.abs(x - Math.round(x)); };
    return { raw: [+b.left.toFixed(4), +b.top.toFixed(4)], dpr,
             dl: +off(b.left).toFixed(3), dt: +off(b.top).toFixed(3),
             wrote: [c.style.left || '-', c.style.right || '-', c.style.top || '-', c.style.bottom || '-'] }; })()`);
  console.log(`   caixa do chip: ${JSON.stringify(chipGrid.raw)} @ dpr ${chipGrid.dpr} — fora da grelha em ${chipGrid.dl}/${chipGrid.dt} px de dispositivo (tolerância ${chipGrid.dpr / 16}); escrito ${JSON.stringify(chipGrid.wrote)}`);
  const chipGridOk = chipGrid.dl <= chipGrid.dpr / 16 && chipGrid.dt <= chipGrid.dpr / 16;
  if (!chipGridOk) console.log(`   PROBLEM-caixa: a caixa do chip do header nao esta na grelha do dispositivo (off ${chipGrid.dl}/${chipGrid.dt}) — snapLiveBoxes nao apanhou o chip, ou os offsets espelhados (left/right) nao estao a ser escritos`);
  const fit = fitOf(b, true);   // the desktop tier: a column row
  console.log(`  fit        : head ${fit.headH}px vs rows ${fit.rows}px (a wide caption: >= 44px and no taller than the shortest row); text off-centre by ${fit.off}px (want ~0 for a row with no time); the head label is centred too: ${fit.headTxt}`);

  // a jump: the pin lets go BEFORE the glide, the target pulses, and its pinned
  // header plate is not cut by the chat's top edge
  const before = b;
  const r0 = (b.rows || [])[0];
  await clickBox(r0 && r0.box);
  await sleep(900);
  const c = await navRead();
  const jumpOk = !c.shown && c.stickBottom === false && c.top < before.top - 40
    && c.jumps >= 1 && c.firstUser && c.firstUser.top >= 10 && c.firstUser.top <= 90
    && c.firstUser.head >= 4 && c.gap > 40;   // head/top are already measured from the chat's own top edge
  console.log(`  jump       : scrollTop ${before.top} -> ${c.top}, pin=${c.stickBottom} (want false), pulse=${c.jumps}, target top ${c.firstUser && c.firstUser.top}px below the chat edge (its header at ${c.firstUser && c.firstUser.head}), gap=${c.gap}`);
  // and the pin really is gone: new content under the reader must NOT yank them down
  await ev(`(appendLive('conteudo novo enquanto o leitor esta la em cima'), finalizeLive('conteudo novo enquanto o leitor esta la em cima', null, null, Date.now()), 1)`);
  await sleep(250);
  const d0 = await navRead();
  const noYank = d0.gap > 40 && d0.stickBottom === false;
  console.log(`  no yank    : content grew under the reader, gap stayed ${d0.gap} (pin ${d0.stickBottom}) — want it wide, not 0`);

  // the trigger comes back with the popup (a button that stays faded out is a
  // feature that disappeared)
  await sleep(500);
  const back1 = await navRead();
  const backOn = Math.abs(Number(back1.chip.op) - 1) < 0.06 && Number(back1.back.op) === 0;
  console.log(`  returns    : chip opacity ${back1.chip.op} (wants ~1), backdrop ${back1.back.op} (wants 0)`);

  // Esc and a click on the backdrop both close it (the backdrop IS the outside)
  await clickBox((await navRead()).chip); await sleep(320);
  const opened = (await navRead()).shown;
  await key("Escape");
  const afterEsc = await navRead();
  await clickXY(8, 8);
  await sleep(400);
  const afterOut = await navRead();
  const closeOk = opened && afterEsc.shown === false && Number(afterEsc.chip.op) > 0.5
    && afterOut.shown === false && Math.abs(Number(afterOut.chip.op) - 1) < 0.06;
  console.log(`  closes     : opened=${opened}, after Esc=${afterEsc.shown}, after an outside click=${afterOut.shown} (want false/false)`);

  // ---- mobile tier: a third FAB in the rail, the popup above the composer ----
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(450);
  // parked at the bottom and pinned: the state a reader is really in when they
  // reach for the list, and the state where a jump has to let go of the pin
  await ev(`(() => { stickBottom = true; chat.scrollTop = chat.scrollHeight; chat.dispatchEvent(new Event('scroll')); return 1; })()`);
  await sleep(300);
  const m = await navRead();
  const fabOk = m.chip.disp === 'none' && m.fab.disp !== 'none'
    && Math.abs(390 - m.fab.r - 14) <= 2                                    // the rail: right:14px
    // never collides: fabBottom is display:none while pinned, so its ANCHOR is
    // the composer's top edge minus its 8px margin (bottom:100% + margin)
    && m.fab.t > m.fabTop.b + 8 && m.fab.b < m.composer.t - 8
    // centred on the CHAT, not on the window: the composer takes the bottom of
    // main, so main's centre is half a composer too low
    && Math.abs((m.fab.t + m.fab.h / 2) - (m.chatBox.t + m.chatBox.h / 2)) <= 12
    && Math.abs((m.fab.t + m.fab.h / 2) - (m.main.t + m.main.h / 2)) >= 12;
  console.log(`  mobile fab : chip ${m.chip.disp}, fab ${m.fab.disp} x ${m.fab.l}..${m.fab.r} (window 390, rail 14), y ${m.fab.t}..${m.fab.b}; fabTop ends ${m.fabTop.b}, composer starts ${m.composer.t}; main centre ${Math.round(m.main.t + m.main.h / 2)}`);

  await clickBox(m.fab);
  await sleep(320);                     // the fade must have landed before the reading
  const m1 = await navRead();
  const popMobile = m1.shown && m1.popBox
    && Math.abs(m1.popBox.l - m1.field.l) <= 1 && Math.abs(m1.popBox.r - m1.field.r) <= 1
    && m1.popBox.b <= m1.field.t
    && Math.abs((m1.popBox.t + m1.popBox.b) / 2 - m1.vh / 2) <= 10
    && Number(m1.fab.op) === 0 && Number(m1.back.op) === 1;
  const fitM = fitOf(m1, false);   // the phone tier: 44px targets, one line, head included
  console.log(`  fit (phone): head ${fitM.headH}px vs rows ${fitM.rows}px; centring offsets ${fitM.off}px; head ${fitM.head}, text ${fitM.txt}, all rows a 44px target: ${fitM.tall}`);
  const untouched = m1.top === m.top && m1.stickBottom === m.stickBottom
    && m1.fabBottom.disp === m.fabBottom.disp;
  await shot("nav-mobile");    // the rail FAB and the list above the composer
  console.log(`  mobile pop : shown=${m1.shown} box ${m1.popBox && m1.popBox.l}..${m1.popBox.r} y ${m1.popBox && m1.popBox.t}..${m1.popBox && m1.popBox.b}; field ${m1.field.l}..${m1.field.r} top ${m1.field.t} — above it: ${m1.popBox && m1.popBox.b <= m1.field.t}`);
  console.log(`  untouched  : scrollTop ${m.top}->${m1.top}, pin ${m.stickBottom}->${m1.stickBottom}, fabBottom ${m.fabBottom.disp}->${m1.fabBottom.disp} (opening must move nothing)`);

  // a jump from the FAB: the reader goes UP, fabBottom takes over the way back.
  // row 0 is the oldest message loaded, so this is an upward move by construction
  const jr = (m1.rows || [])[0];
  await clickBox(jr && jr.box);
  await sleep(900);
  const m2 = await navRead();
  const fabBottomOk = m2.top < m1.top - 20 && m2.stickBottom === false && m2.fabBottom.disp !== 'none';
  await clickBox(m2.fabBottom);
  await sleep(900);
  const m3 = await navRead();
  const fabBack = Math.abs(Number(m3.fab.op) - 0.72) < 0.06;   // .fab rests at .72
  const backOk = fabBottomOk && m3.gap <= 2 && m3.stickBottom === true;
  console.log(`  fab jump   : scrollTop ${m1.top} -> ${m2.top}, pin ${m2.stickBottom}, fabBottom ${m2.fabBottom.disp}; the ↓ FAB back: gap ${m3.gap}, pin ${m3.stickBottom}; the nav FAB faded back in: ${m3.fab.op} (rest .72)`);

  // ---- the pager row: the popup's first row loads older turns, in place ----
  // 140 hidden entries, one PAGE_MAX page per click: the second open is the first
  // that CAN show the count (nobody knows how many are hidden before the first
  // get_entries — exactly like the frontier marker itself).
  const pager = await ev(`(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const mk = (i, parent) => ({ type: 'message', id: 'n' + i, parentId: parent,
      message: { role: i % 3 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: 'turno antigo ' + i }],
        timestamp: Date.now() - (400 - i) * 6e5 } });
    const ent = []; let prev = null;
    for (let i = 0; i < 160; i++) {
      if (i === 150) { ent.push({ type: 'compaction', id: 'c150', parentId: prev, tokensBefore: 123456,
        summary: 'resumo', firstKeptEntryId: 'n140' }); prev = 'c150'; }
      ent.push(mk(i, prev)); prev = 'n' + i;
    }
    const realPost = window.postCommand;
    window.__restore = () => { window.postCommand = realPost; };
    window.postCommand = (cmd, cb) => (cmd.type === 'get_entries')
      ? cb({ type: 'response', success: true, data: { entries: ent, leafId: 'n159' } })
      : realPost(cmd, cb);
    if (navOpen()) closeNav();
    setupFrontier(true);
    await wait(150);
    return { label: FRONTIER.textContent };
  })()`);
  await clickBox((await navRead()).fab);
  const p0 = await navRead();
  const pRow = (p0.rows || [])[0];
  const pagerShown = p0.shown && pRow && pRow.load === true && /\u2b06/.test(pRow.x)
    && (p0.rows || []).length === p0.users + 1;
  console.log(`  pager row  : frontier ${JSON.stringify(pager && pager.label)}; first row load=${pRow && pRow.load} text ${JSON.stringify(pRow && pRow.x)}; rows=${(p0.rows || []).length} users=${p0.users} (want rows = users + 1)`);
  await clickBox(pRow && pRow.box);
  await sleep(2200);
  const p1 = await navRead();
  const q1 = (p1.rows || [])[0];
  // the list GREW IN PLACE: same popup, a whole page of my older messages under
  // it, and the row now knows the count it could not know before
  const counted = p1.shown && q1 && q1.load === true && /60/.test(q1.x);
  const grows = p1.users > p0.users && p1.kids2 > p0.kids2
    && (p1.rows || []).length > (p0.rows || []).length
    && (p1.rows || []).some(r => r.x.indexOf('turno antigo 60') === 0);
  console.log(`  grows here : users ${p0.users} -> ${p1.users}, rows ${(p0.rows || []).length} -> ${(p1.rows || []).length}, chat children ${p0.kids2} -> ${p1.kids2}; pager row now ${JSON.stringify(q1 && q1.x)}`);
  await clickBox(q1 && q1.box);
  await sleep(2800);
  const p2 = await navRead();
  const done = p2.shown && !(p2.rows || []).some(r => r.load) && (p2.rows || []).length === p2.users;
  console.log(`  to the root: users ${p2.users}, rows ${(p2.rows || []).length}, load rows ${(p2.rows || []).filter(r => r.load).length} (want none: the frontier is a label now)`);
  // the numbers this tier must honour come from the shipped files, never from here: one
  // source, so retuning the popup is a CSS edit and not a test edit (and a token someone
  // deleted turns the flags red instead of making them vacuous)
  const navCss = readFileSync(path.join(ROOT, "static", "app.css"), "utf8");
  const navJs  = readFileSync(path.join(ROOT, "static", "app.js"), "utf8");
  const mWide = /#navPop \{ --headh: (\d+)px; --rowmin: (\d+)px; max-height: min\((\d+)vh, (\d+)px\);/.exec(navCss);
  const mPopW = /#navPop \{ width: min\((\d+)vw, (\d+)px, calc\(100vw - (\d+)px\)\); \}/.exec(navCss);
  const mCapW = /EXCERPT_WIDE = (\d+)/.exec(navJs);
  const mCapN = /EXCERPT_NARROW = (\d+)/.exec(navJs);
  const WIDE_HEADH = mWide ? Number(mWide[1]) : 0;
  const WIDE_ROWMIN = mWide ? Number(mWide[2]) : 0;
  const WIDE_MAXVH = mWide ? Number(mWide[3]) : 0, WIDE_MAXPX = mWide ? Number(mWide[4]) : 0;
  const WIDE_VW = mPopW ? Number(mPopW[1]) : 0;
  const WIDE_WCAP = mPopW ? Number(mPopW[2]) : 0, WIDE_EDGE = mPopW ? Number(mPopW[3]) : 0;
  const CAP_WIDE = mCapW ? Number(mCapW[1]) : 0, CAP_NARROW = mCapN ? Number(mCapN[1]) : 0;
  const tokSrcOk = WIDE_ROWMIN > 0 && WIDE_HEADH > 0 && WIDE_MAXVH > 0 && WIDE_MAXPX > 0
    && WIDE_VW > 0 && WIDE_WCAP > 0 && WIDE_EDGE > 0 && CAP_WIDE > 0 && CAP_NARROW > 0;
  // The room is the request («pode ficar ainda mais comprido e um pouco mais alto também»,
  // and 2026-11-23: «o header e o botão conversa compactada não precisam de ficar tão
  // altos … expandas até 75% do width da página, mas com máximo de 650/700px»), so it gets
  // a FLOOR, not a copy of the token: reading the token back would only prove the layout
  // obeys CSS (which the box check below already says), while a floor is what stops the
  // popup creeping back to the phone's size while every other flag stays green. The phone
  // list is 420px wide and capped at 560px tall; the chrome strip stays a 44px target and
  // must stay no TALLER than the rows it sits with (that is the request, not a regression),
  // and a row's floor stays a touch target without becoming the row's height.
  const roomOk = WIDE_VW >= 70 && WIDE_WCAP >= 640 && WIDE_WCAP <= 720 && WIDE_HEADH >= 44
    && WIDE_ROWMIN >= 44
    && WIDE_MAXPX >= 900 && WIDE_MAXVH >= 88
    && CAP_WIDE >= 180 && CAP_WIDE > CAP_NARROW * 1.5;
  console.log(`  sala       : largura ${WIDE_VW}vw ate ${WIDE_WCAP}px (piso 70vw / 640px, teto 720px), faixa chrome ${WIDE_HEADH}px · piso da linha ${WIDE_ROWMIN}px (altura nao: a linha e o que o seu conteudo e), altura ${WIDE_MAXPX}px / ${WIDE_MAXVH}vh (pisos 900 / 88), excerpt ${CAP_NARROW}->${CAP_WIDE} chars`);
  console.log(`  tokens     : piso da linha ${WIDE_ROWMIN}px, faixa ${WIDE_HEADH}px, caixa ate ${WIDE_MAXVH}vh/${WIDE_MAXPX}px, largura ${WIDE_VW}vw/${WIDE_WCAP}px, excerpt ${CAP_NARROW}/${CAP_WIDE} chars (todos lidos dos ficheiros)`);
  // the width is a min() of three, so the number a box check can compare against is a
  // function of the window, never a constant copied from the CSS
  const wantW = (vw) => Math.min(Math.round(vw * WIDE_VW / 100), WIDE_WCAP, vw - WIDE_EDGE);

  // ---- the phone tier, with the same long message: ONE line, capped at 90 chars ----
  // (the excerpt is sliced for the tier the CSS clamps on, so the cap and the clamp are
  // one rule; this is the half that must NOT grow)
  const nRow = (p1.rows || []).find((r) => r.x.indexOf('corre os testes') === 0);
  const narrowOk = p1.rowh === '44px' && p1.rowmin === '' && nRow && nRow.x.length <= CAP_NARROW
    && /…$/.test(nRow.x) && nRow.nx.h < 24 && nRow.box.h >= 44;
  console.log(`  phone row  : --rowh ${p1.rowh}, sem piso proprio (${JSON.stringify(p1.rowmin)}), ${JSON.stringify(nRow && nRow.x.slice(0, 24))}… = ${(nRow || {}).x && (nRow || {}).x.length} chars, one line (h ${(nRow || {}).nx && (nRow || {}).nx.h}), row ${(nRow || {}).box && (nRow || {}).box.h}px`);
  // ---- the SAME list on the wide tier: a taller box and TWO lines per row ----
  // Crossing the tier with the list OPEN is the case the matchMedia listener exists
  // for: a stale slice stays under 90 characters, which is exactly what this reads.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(520);
  const wd = await navRead();
  const wRow = (wd.rows || []).find((r) => r.x.indexOf('corre os testes') === 0);
  const wideOk = wd.shown && wd.rowmin === `${WIDE_ROWMIN}px` && wd.popBox
    && (wd.popBox.r - wd.popBox.l) >= wantW(1200) - 2 && wd.popBox.h > 620
    && (wd.rows || []).length > 40
    && wRow && wRow.x.length > CAP_NARROW && wRow.x.length <= CAP_WIDE + 1 && /…$/.test(wRow.x)
    && wRow.nx.h >= 2 * wRow.lh - 2 && wRow.nx.h <= 2 * wRow.lh + 2
    // the time on its own line, at the right, and the words across the whole row
    && wRow.nt.t >= wRow.nx.b - 1
    && Math.abs(wRow.nt.r - (wRow.box.r - wRow.pr)) <= 1.5
    && wRow.nx.r >= wRow.box.r - wRow.pr - 2;
  const rowsFit = (wd.rows || []).filter((r) => r.nt).slice(0, 4).map((r) => `t+${r.nt.t - r.nx.b} right${Math.abs(r.nt.r - (r.box.r - r.pr))} nx→${r.box.r - r.pr - r.nx.r}`).join(' | ');
  console.log(`  wide list  : --rowh ${wd.rowh}, popup ${(wd.popBox || {}).l}..${(wd.popBox || {}).r} (largura ${(wd.popBox || {}).w}, want ${wantW(1200)}) y ${(wd.popBox || {}).t}..${(wd.popBox || {}).b} (altura ${(wd.popBox || {}).h}, acima do teto do telefone de 560px}), ${(wd.rows || []).length} linhas`);
  console.log(`  wide tempo : linha própria ${rowsFit} (t+ = gap abaixo das palavras; right = desvio da margem direita; nx→ = folga das palavras ate ao fim da linha, want ~0)`);
  console.log(`  wide row   : ${JSON.stringify(wRow && wRow.x)} = ${(wRow || {}).x && (wRow || {}).x.length} chars em TWO lines (nx h ${(wRow || {}).nx && (wRow || {}).nx.h} = 2 x ${wRow && wRow.lh}px de linha, row ${(wRow || {}).box && (wRow || {}).box.h}px) — the slice re-cut by the tier listener`);
  // A ROW IS ITS CONTENT (asked 2026-11-23: «põe o `last-child` do conteúdo das mensagens
  // com menos padding vertical … curiosamente nem sempre acontece … não sei a razão»). The
  // reason was the two-line token as a MIN-HEIGHT: every wide row measured 76px whether its
  // excerpt held one line or two, so a short message wore two lines of air and only the
  // short rows looked wrong — which is exactly why one session looked right and the next
  // did not. The expected height is computed from the live page's own padding, line boxes
  // and gap, never from a constant copied out of the CSS.
  const rc = wd.rowCss;
  const linesOf = (r) => (rc && r.nx ? Math.round(r.nx.h / rc.lhX) : 0);
  const tall = (wd.rows || []).find((r) => r.nt && linesOf(r) >= 2);
  const shrt = (wd.rows || []).find((r) => r.nt && linesOf(r) === 1);
  const wantH = (n) => (rc ? rc.pt + rc.pb + n * rc.lhX + rc.gap + rc.lhT : 0);
  const contentOk = !!rc && !!tall && !!shrt
    && Math.abs(tall.box.h - wantH(2)) <= 2 && Math.abs(shrt.box.h - wantH(1)) <= 2
    && tall.box.h - shrt.box.h >= rc.lhX - 2 && tall.box.h - shrt.box.h <= rc.lhX + 2
    && shrt.box.h >= WIDE_ROWMIN && tall.box.h >= WIDE_ROWMIN;
  console.log(`  linha=conteudo : 2 linhas ${tall && tall.box.h}px (quer ${wantH(2).toFixed(1)} = padding ${rc && rc.pt}/${rc && rc.pb} + 2x${rc && rc.lhX} + gap ${rc && rc.gap} + hora ${rc && rc.lhT}) · 1 linha ${shrt && shrt.box.h}px (quer ${wantH(1).toFixed(1)}) · diferenca ${tall && shrt ? tall.box.h - shrt.box.h : '?'}px = uma linha de texto · piso ${WIDE_ROWMIN}px`);
  // the width is a min() of THREE terms, so which one wins is a property of the window,
  // not of the token: a static read cannot tell a box that grows with the page from one
  // pinned at the cap (asked 2026-11-23: «expandas até 75% do width da página, mas com
  // máximo de 650/700px»). Two windows, the same open list: each must land on the number
  // the formula predicts, and the narrower window must give the narrower box.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 900, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  const wdN = await navRead();
  const wideGrowOk = wd.shown && wdN.shown && wd.popBox && wdN.popBox
    && Math.abs(wd.popBox.w - wantW(1200)) <= 2 && Math.abs(wdN.popBox.w - wantW(900)) <= 2
    && wdN.popBox.w < wd.popBox.w;
  console.log(`  largura    : 1200px -> ${(wd.popBox || {}).w}px (want ${wantW(1200)}) | 900px -> ${(wdN.popBox || {}).w}px (want ${wantW(900)}) | cresce com a janela: ${wideGrowOk}`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  // ---- the pager row at a wide window: it is chrome, not one of my messages ----
  // (asked 2026-11-23: «o botão «conversa compactada» não precisa de ficar com a altura
  // das mensagens» and «centra verticalmente o texto»). Every earlier pager step runs on
  // the phone tier, so nothing had ever measured that row wide. The step establishes its
  // own state (the frontier back to «hidden turns exist»), reads the row it causes, then
  // restores the frontier exactly as it found it, so the steps below see the same list.
  await ev(`(() => { setupFrontier(true); return 1; })()`); await sleep(350);
  const wl = await navRead();
  const loadRow = (wl.rows || []).find((r) => r.load);
  const msgH = (wl.rows || []).filter((r) => !r.load).map((r) => r.box.h);
  const minMsg = msgH.length ? Math.min(...msgH) : 0, maxMsg = msgH.length ? Math.max(...msgH) : 0;
  const centred = !!loadRow && Math.abs((loadRow.nx.t + loadRow.nx.h / 2) - (loadRow.box.t + loadRow.box.h / 2)) <= 1.5;
  const loadOk = wl.shown && !!loadRow && msgH.length > 0
    && loadRow.box.h >= 44 && loadRow.box.h < minMsg            // shorter than a message, still a target
    && centred                                                  // its words sit in the middle
    && wl.headBox && Math.abs(wl.headBox.h - loadRow.box.h) <= 1 // one chrome strip, one height
    && loadRow.nx.h <= 2 * loadRow.lh + 2;                      // and it never grew a second line
  console.log(`  faixa chrome: head ${wl.headBox && wl.headBox.h}px · pager ${(loadRow || {}).box && loadRow.box.h}px (texto ${(loadRow || {}).nx && (loadRow.nx.t - (loadRow.box.t))}px do topo, ${(loadRow || {}).nx && loadRow.nx.h}px de linha) vs mensagens ${minMsg}..${maxMsg}px; centrado: ${centred}; mais curto que uma mensagem: ${!!loadRow && msgH.length > 0 && loadRow.box.h < minMsg}`);
  await ev(`(() => { setupFrontier(false); return 1; })()`); await sleep(350);
  // ---- the artefact the reader saw on hover ----
  // (2026-11-23: «existe este artefacto em baixo … dá este glitch visual quando se faz
  // hover»). The cue is the popup's own colour and a hovered row is --panel2, so with the
  // cue INSET the row's colour survived in the two side gutters while only its middle
  // washed out — a lighter rectangle inside the popup's bottom edge. The probe reads the
  // cue's solid band as ONE row of pixels across the inside of the box and compares the
  // LEFT EDGE (the gutter the inset used to leave bare) with the body of the strip: flat
  // means no seam. A point clear of the rounded corner (12px) and of the scrollbar.
  // (panel's red channel is 23, the hover colour is 30 — the inset left a ~7 gap.)
  const washProbe = await (async () => {
    const pb = (await navRead()).popBox;
    if (!pb) return { missing: true };
    const yBand = pb.b - 5;             // inside the cue's solid band, clear of its border
    // The step ESTABLISHES what it measures: a row must cover that band with enough of
    // itself visible to sample twice (once inside the cue's band, once above it). At the
    // resting scroll the row cut by the bottom edge was 4px tall, the sample landed on the
    // NEXT row (not hovered) and both samples agreed for nothing — the map printed at the
    // popup's bottom-left corner showed it: hover colour up to y849, panel from y850.
    let geo = null;
    for (let tries = 0; tries < 4 && !geo; tries++) {
      geo = await ev(`(() => { const pop = document.getElementById('navPop');
        const l = pop.querySelector('.navlist'); const lb = l.getBoundingClientRect();
        for (const r of l.querySelectorAll('.navrow')) {
          const b = r.getBoundingClientRect();
          if (b.top < ${yBand} - 1 && b.bottom > ${yBand} + 1) {
            const visTop = Math.max(b.top, lb.top), visBot = Math.min(b.bottom, lb.bottom);
            if (visBot - visTop >= 40) return { visTop, visBot, top: b.top, bottom: b.bottom };
          }
        }
        return null; })()`);
      if (!geo) { await ev(`(() => { const l = document.querySelector('#navPop .navlist'); l.scrollTop += 24; return 1; })()`); await sleep(200); }
    }
    if (!geo) return { missing: 'no row covers the cue band with 40px visible' };
    const yAbove = Math.round(geo.visTop + 6);     // same row, above the cue's band
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved",
      x: Math.round((pb.l + pb.r) / 2), y: Math.round((geo.visTop + geo.visBot) / 2) });
    await sleep(250);
    const stripAt = async (y, x0, w) => {
      const s = await cdp("Page.captureScreenshot", { format: "png",
        clip: { x: x0, y, width: w, height: 1, scale: 1 } });
      const im = pngDecode(Buffer.from(s.data, "base64"));
      const col = [];
      for (let x = 0; x < im.w; x++) col.push(im.px(x, 0));
      return col;
    };
    const mean = (a) => Math.round(a.reduce((s, v) => s + v, 0) / a.length);
    const band = await stripAt(yBand, pb.l + 5, (pb.r - 30) - (pb.l + 5));
    const above = await stripAt(yAbove, pb.l + 5, 40);     // same columns, above the cue
    const corner = mean(await stripAt(pb.b - 2, pb.l + 1, 1));  // the extreme corner pixel
    const out = { edge: mean(band.slice(0, 5)), body: mean(band.slice(12, band.length - 12)),
                  above: mean(above), corner, profile: band.slice(0, 22).join(' '),
                  row: Math.round(geo.bottom - geo.top), yBand, yAbove,
                  cue: (await navRead()).cueB, pop: pb };
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
    return out;
  })();
  // the precondition, asserted not assumed: the row under the mouse must really be in its
  // hover colours (30) in those columns, or the two samples below agree for nothing
  const noSeam = !washProbe.missing && Math.abs(washProbe.edge - washProbe.body) <= 2;
  const clipOk = !washProbe.missing && washProbe.corner < washProbe.edge - 5;
  const hoverWashOk = !washProbe.missing && noSeam && clipOk && washProbe.above >= 28;
  console.log(`  hover wash : faixa do cue no fundo — edge ${washProbe.edge} vs corpo ${washProbe.body} (sem costura: ${noSeam}) · canto ${washProbe.corner} < ${washProbe.edge - 5} (a borda redonda vence o gradiente: ${clipOk}) · pré-condition hover ${washProbe.above} a y=${washProbe.yAbove} (want ~30) · linha ${washProbe.row}px amostrada a y=${washProbe.yBand} · cue x ${(washProbe.cue || {}).l}..${(washProbe.cue || {}).r} op ${(washProbe.cue || {}).op} na caixa ${(washProbe.pop || {}).l}..${(washProbe.pop || {}).r} · [${washProbe.profile}]`);
  // back to the phone tier for the steps below (they measure the thumb world)
  await key("Escape"); await sleep(200);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(450);
  await clickBox((await navRead()).fab); await sleep(320);
  // ---- the head is a FIXTURE, not the first row. A real session has dozens of my
  // messages, the box is capped, and on the phone the thumb does the scrolling:
  // the caption must stay put while the rows slide under it. Checked three ways —
  // it did not move, the rows did, and the point at its top belongs to IT and not
  // to the row that travelled under it (plus: an opaque background, because a
  // transparent sticky head is a head with a hole in it).
  const f0 = await navRead();
  const scrollable = f0.listScroll && f0.listScroll.sh - f0.listScroll.ch > 60;
  const pb = f0.popBox;
  await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round((pb.l + pb.r) / 2),
    y: Math.round(pb.t + pb.h - 40), deltaX: 0, deltaY: 400 });
  await sleep(350);
  const f1 = await navRead();
  // the scroll lives in the ROWS' box: the caption box never scrolls, and the
  // scrollbar belongs to the list, so it starts under the head instead of running
  // up alongside it (the user asked for exactly that: «o scrollbar não pode ocupar
  // o header»)
  const headFixed = !!scrollable && !!f1.headBox && Math.abs(f1.headBox.t - f0.headBox.t) <= 1
    && f1.listScroll.st > 40 && f1.rows[0].box.t < f0.rows[0].box.t && f1.popScroll.st === 0;
  const barOk = !!f1.listBox && !!f1.headBox && f1.listBox.oy === 'auto'   /* the bar belongs to the list */
    && f1.listBox.t >= f1.headBox.b - 1 && f1.listBox.b <= f1.popBox.b + 1;
  const headPaint = await ev(`(() => { const h = document.querySelector('#navPop .navhead');
    const r = h.getBoundingClientRect();
    const at = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + 6));
    return { over: !!(at && at.closest && at.closest('.navhead')) }; })()`);
  const headOwned = headPaint.over;
  const ls = (o) => o.listScroll ? `${o.listScroll.ch}/${o.listScroll.sh} st=${o.listScroll.st}` : 'NO ROWS SCROLLER';
  console.log(`  head fixed : rows box ${ls(f0)} -> ${ls(f1)}; the popup itself scrolled ${f1.popScroll && f1.popScroll.st} (want 0); scrollable: ${scrollable}; head y ${f0.headBox && f0.headBox.t} -> ${f1.headBox && f1.headBox.t} (must not move), row 1 went ${f0.rows[0].box.t} -> ${f1.rows[0].box.t}; the scroller starts at y ${f1.listBox && f1.listBox.t} under the head's bottom ${f1.headBox && f1.headBox.b} and ends ${f1.listBox && f1.listBox.b} (popup bottom ${f1.popBox.b}), overflow-y ${f1.listBox && f1.listBox.oy}`);
  // ---- the same cut-off cue the tool boxes already have: the rows dissolve at
  // the list's top and bottom edges, and the cue FADES OUT (never snaps) over the
  // last fade-height of scroll, so at either end there is nothing to see. It is
  // inset from the popup's edges on purpose: it must not lick the rounded corners
  // nor wash over the list's own scrollbar.
  const fadeRead = () => ev(`(() => {
    const w = document.querySelector('#navPop .navscroll'), l = w && w.querySelector('.navlist');
    if (!w || !l) return { missing: true };
    const R = (e) => { const b = e.getBoundingClientRect();
      return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right) }; };
    const d = (e) => e ? Object.assign(R(e), { op: +getComputedStyle(e).opacity, pos: getComputedStyle(e).position }) : null;
    const cs = getComputedStyle(l), ws = getComputedStyle(w);
    return { wrap: d(w), list: d(l), down: d(w.querySelector('.tfade:not(.up)')), up: d(w.querySelector('.tfade.up')),
             siblings: [...w.children].every(e => e.parentElement === w) && l.parentElement === w,
             banned: [cs, ws].some(c => (c.maskImage !== 'none' || c.webkitMaskImage !== 'none'
                   || c.filter !== 'none' || c.position === 'sticky') ),
             popBox: R(document.getElementById('navPop')),
             popCss: (() => { const c = getComputedStyle(document.getElementById('navPop'));
               return { ovf: c.overflow, rad: c.borderRadius }; })(),
             head: R(document.querySelector('#navPop .navhead')) };
  })()`);
  const fm = await fadeRead();
  await ev(`(() => { const l = document.querySelector('#navPop .navlist'); l.scrollTop = 0; return 1; })()`);
  await sleep(400);
  const ft = await fadeRead();
  await ev(`(() => { const l = document.querySelector('#navPop .navlist'); l.scrollTop = l.scrollHeight; return 1; })()`);
  await sleep(400);
  const fb = await fadeRead();
  // half a fade-height short of the bottom: the cue must be HALF dissolved (this
  // is what stops the last line sliding in while the cue snaps off). The distance is the
  // whole measurement, so the step ASSERTS it: it re-asserts the scroll until the real
  // distance-from-bottom is the one it asked for (a list that grew between writing
  // scrollTop and reading it used to leave the reader 40px up, and the cue then read
  // opacity 1 — a red rampOk that said nothing about why). The number is printed.
  let fhAt = await ev(`(() => { const l = document.querySelector('#navPop .navlist');
    const dist = () => Math.round(l.scrollHeight - l.clientHeight - l.scrollTop);
    l.scrollTop = l.scrollHeight - l.clientHeight - 14;
    for (let i = 0; i < 4 && Math.abs(dist() - 14) > 2; i++) {
      l.scrollTop = l.scrollHeight - l.clientHeight - 14;
    }
    return dist(); })()`);
  await sleep(400);
  const fh = await fadeRead();
  const op = (o) => (o && typeof o.op === 'number') ? o.op : -1;   // -1 = no cue at all
  const rampOk = op(fh.down) > 0.3 && op(fh.down) < 0.75 && fhAt <= 16;
  const fadeMidOk = op(fm.down) > 0.9 && op(fm.up) > 0.9;
  const endsOk = op(ft.up) < 0.02 && op(ft.down) > 0.5 && op(fb.down) < 0.02 && op(fb.up) > 0.5;
  // both cues reach the box's own edges (they used to be inset by the rows' padding, and
  // that inset is what made a hovered row keep its colour in the side gutters — the
  // «glitch visual quando se faz hover» shot); and what protects the rounded corners is
  // the popup clipping its own overlays, which is therefore asserted here, not assumed
  const cuesWideOk = !fm.missing && fm.down.l <= fm.popBox.l + 1 && fm.down.r >= fm.popBox.r - 1
    && fm.down.t >= fm.head.b - 1 && fm.down.b <= fm.popBox.b + 1
    && fm.up.t >= fm.head.b - 1 && fm.up.b <= fm.list.b + 1
    && fm.popCss && fm.popCss.ovf === 'hidden' && parseFloat(fm.popCss.rad) >= 10;
  const shapeOk = !fm.missing && fm.siblings && !fm.banned && fm.down.pos === 'absolute';
  // both cues span the whole scroller, top and bottom (an inset cue bites into any
  // full-width hairline among the rows — the pager row's separator came out as two short
  // stubs with a washed-out middle — and it leaves the hovered row's colour outside it)
  const spanOk = !fm.missing && fm.up.l <= fm.list.l + 1 && fm.up.r >= fm.list.r - 1
    && fm.down.l <= fm.list.l + 1 && fm.down.r >= fm.list.r - 1;
  // The seam the user saw: a popup centred by `translateY(-50%)` lands on a
  // FRACTION of a device pixel when its height is odd, the head's 1px hairline is
  // then antialiased across TWO rows, and the fade — which starts at that same
  // fractional edge — covers one of them and not the other: one bright pixel row
  // between the caption and the dimmed text (the top of a «T»). Geometry alone
  // cannot see that, so this one reads the pixels: the boundary strip must have a
  // single bright row (the hairline) with the popup's own colour on BOTH sides of
  // it (panel is ~23 here; a half-painted border lands at 29-35).
  const seamStrip = await (async () => {
    const top = Math.round((f1.headBox || {}).b) - 3;
    const shot = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 150, y: top, width: 160, height: 9, scale: 1 } });
    const img = pngDecode(Buffer.from(shot.data, "base64"));
    const rows = [];
    for (let y = 0; y < img.h; y++) { let sd = 0; for (let x = 0; x < img.w; x++) sd += img.px(x, y); rows.push(Math.round(sd / img.w)); }
    return { top, rows };
  })();
  const smax = Math.max(...seamStrip.rows), smi = seamStrip.rows.indexOf(smax);
  const seamOk = smax >= 30 && seamStrip.rows[smi - 1] <= 26 && seamStrip.rows[smi + 1] <= 26;
  console.log(`  no seam    : strip y ${seamStrip.top}..${seamStrip.top + seamStrip.rows.length - 1}, mean per row ${seamStrip.rows.join(' ')} — one hairline row (${smax}) with the panel's own colour on both sides (${seamStrip.rows[smi - 1]} / ${seamStrip.rows[smi + 1]}): ${seamOk}`);
  console.log(`  list fades : mid scroll \u2193${op(fm.down)} \u2191${op(fm.up)} (want both ~1); at the top \u2193${op(ft.down)} \u2191${op(ft.up)} (want the top cue invisible, 0); at the bottom \u2193${op(fb.down)} \u2191${op(fb.up)} (want the bottom cue invisible, 0); bottom cue x ${fm.down && fm.down.l}..${fm.down && fm.down.r} inside popup ${fm.popBox && fm.popBox.l}..${fm.popBox.r}, y ${fm.down && fm.down.t}..${fm.down && fm.down.b} under the head's bottom ${fm.head && fm.head.b}; cues are siblings of the scroller: ${fm.siblings}; ramp at 14px from the bottom: ↓${op(fh.down)} (want ~0.5, not 1); distance actually held: ${fhAt}px (want 14)`);
  await ev(`window.__restore ? window.__restore() : 1;`);

  // a language swap rebuilds the popup's chrome and never touches the words I
  // wrote (the img-only placeholder is chrome we draw, so it DOES follow)
  await ev(`(() => { if (navOpen()) closeNav(); return 1; })()`);
  await sleep(150);
  await clickBox((await navRead()).fab);
  const L0 = await navRead();
  const words = (rs) => (rs || []).map(r => r.x).filter(t => t.indexOf('\ud83d\uddbc') !== 0);
  const picRow = (rs) => (rs || []).map(r => r.x).filter(t => t.indexOf('\ud83d\uddbc') === 0);
  const w0 = words(L0.rows), i0 = picRow(L0.rows);
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'pt'; s.dispatchEvent(new Event('change')); return 1; })()`);
  await sleep(400);
  const L1 = await navRead();
  const w1 = words(L1.rows), i1 = picRow(L1.rows);
  const swapOk = L0.shown && L1.shown && (L0.head || []).join() !== (L1.head || []).join()
    && w0.length === w1.length && w0.length > 3 && w0.every((t, i) => t === w1[i])
    && i0.length === 1 && i1.length === 1 && i0[0] !== i1[0]
    // the chip's words are chrome (they follow the language) and its ARTWORK survives the
    // swap: data-i18n lives on the span, never on the button
    && L0.chipKids.kids[0] === 'svg' && L1.chipKids.kids[0] === 'svg'
    && L0.chipKids.txt !== L1.chipKids.txt && L1.chipKids.txt.indexOf('mensagens') !== -1;
  console.log(`  lang swap  : head ${JSON.stringify(L0.head)} -> ${JSON.stringify(L1.head)}; my words unchanged: ${w0.every((t, i) => t === w1[i])} (${w0.length} rows); the placeholder row follows the language: ${JSON.stringify(i0)} -> ${JSON.stringify(i1)}; the chip's label ${JSON.stringify(L0.chipKids.txt)} -> ${JSON.stringify(L1.chipKids.txt)} and its svg is still there: ${L1.chipKids.kids[0] === 'svg'}`);
  await key("Escape");
  // back to the wide tier on purpose: the assertions below click the header chip,
  // and after clearDeviceMetricsOverride the tier would be whatever the harness
  // window happens to be — a chip that is display:none there fails for the wrong
  // reason
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  // ---- the time column: the year only earns its place when the date is not this
  // year. A four-digit year inside a list of «my messages» squeezes the words it
  // is there to introduce, and it is also noise for anything the reader is in the
  // middle of — while a row from another year that does not say which year is a
  // lie by omission. Checked twice: on fmtTs directly and through the real
  // producer, in a row of the actual list.
  const yr = await ev(`new Date().getFullYear()`);
  const tDirect = await ev(`(() => ({ today: fmtTs(Date.now()),
    sameYear: fmtTs(new Date(${yr}, 5, 15, 9, 5).getTime()),
    otherYear: fmtTs(new Date(${yr} - 2, 0, 15, 10, 30).getTime()) }))()`);
  const tYear = (tDirect.otherYear.match(/\b\d{4}\b/) || [])[0];
  const tOk = !/[/\-]/.test(tDirect.today)                    // today: a time, nothing else
    && !/\b\d{4}\b/.test(tDirect.sameYear)                   // this year: no year at all
    && !!tYear && Number(tYear) !== yr;                       // another year: THAT year
  await ev(`(async () => {
    chat.innerHTML = ''; if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
    BRANCH = null; BRANCH_CUT = 0; stickBottom = true;
    const a = addMsgMd('user', T('who_user'), 'deste ano, dia diferente', 'who_user');
    a.__ts = new Date(${yr}, 5, 15, 9, 5).getTime();
    const b = addMsgMd('user', T('who_user'), 'de outro ano', 'who_user');
    b.__ts = new Date(${yr} - 2, 0, 15, 10, 30).getTime();
    setupFrontier(false); chat.scrollTop = chat.scrollHeight;
    await new Promise(r => setTimeout(r, 200)); return 1; })()`);
  await sleep(300);
  const tOpen = await navRead();
  await clickBox(tOpen.chip); await sleep(320);
  const tRows = (await navRead()).rows || [];
  const tRowOk = tRows.length === 2 && !/\b\d{4}\b/.test(tRows[0].t) && /\b\d{4}\b/.test(tRows[1].t);
  // read the rows THIS step captured, never a `b` captured hundreds of lines earlier (a
  // name reused by another step is how this print once lied about a working app). The
  // rule is not «no four digits anywhere» but «a four-digit year is never THIS year»: a
  // row of another year must carry its year, or the row is a lie by omission.
  const noYear = (tRows.length === 2) && tRows.every(r => {
    const y = (r.t.match(/\b\d{4}\b/) || [])[0];
    return y === undefined || Number(y) !== yr;
  });
  // …and the SAME rule at the other two doors that print a date: the sidebar's
  // session rows and the lightbox context strip. Consistency is a property of the
  // formatter, not of one list, so all three are driven through their real
  // producers here (renderSessions from a seeded LAST_SESSIONS, the strip from a
  // real image attached to a real message).
  const doors = await ev(`(() => {
    LAST_SESSIONS = { cwd: '/', sessions: [
      { path: 'a.jsonl', name: 'deste ano', mtime: new Date(${yr}, 5, 15, 9, 5).getTime() / 1000, size: 2048 },
      { path: 'b.jsonl', name: 'de outro ano', mtime: new Date(${yr} - 2, 0, 15, 10, 30).getTime() / 1000, size: 1024 } ] };
    renderSessions();
    const subs = [...document.querySelectorAll('#sessionList .sub')].map(e => e.textContent.trim());
    // the section head counts the rows it names. The words and the number are
    // separate nodes: data-i18n writes textContent, so a count baked into the h2
    // itself would be wiped by the next language swap.
    const hEl = document.getElementById('sessCount').closest('h2');
    const head = { count: document.getElementById('sessCount').textContent,
                   words: hEl.querySelector('[data-i18n]').textContent,
                   full: hEl.textContent, key: hEl.querySelector('[data-i18n]').dataset.i18n,
                   wordsMatchKey: hEl.querySelector('[data-i18n]').textContent === T(hEl.querySelector('[data-i18n]').dataset.i18n) };
    // the ACTIVE session is emphasised in that same list: one lit row, the one
    // that is really running, and the mark must follow a change of active session
    // WITHOUT redrawing the list (a redraw would drop an armed delete confirm)
    activeSession = 'b.jsonl'; markActiveSession();
    const rows0 = [...document.querySelectorAll('#sessionList .entry')];
    const lit = (rs) => { const e = rs.find(x => x.classList.contains('live')); return e && { path: e.dataset.path, cur: e.getAttribute('aria-current'), tt: e.title }; };
    // the paint itself: hairline and wash are read from the COMPUTED style, so a
    // CSS «simplification» that drops one of them is caught, not eyeballed
    const pc = getComputedStyle(rows0.find(e => e.classList.contains('live')));
    const live0 = { lit: rows0.filter(e => e.classList.contains('live')).length, which: lit(rows0),
      shadow: pc.boxShadow, bg: pc.backgroundColor,
      othersClean: rows0.filter(e => !e.classList.contains('live')).every(e => !e.hasAttribute('aria-current') && !e.title) };
    activeSession = 'a.jsonl'; markActiveSession();
    const rows1 = [...document.querySelectorAll('#sessionList .entry')];
    const live1 = { sameNodes: rows1.length === rows0.length && rows1.every((e, i) => e === rows0[i]),
      which: lit(rows1), oldRowDimmed: !rows0[1].classList.contains('live') && !rows0[1].hasAttribute('aria-current') && !rows0[1].title };
    activeSession = null; markActiveSession();
    const liveOff = [...document.querySelectorAll('#sessionList .entry')].every(e => !e.classList.contains('live'));
    const el = addMsgMd('assistant', 'pi', 'uma mensagem com imagem', null);
    el.__ts = new Date(${yr}, 5, 15, 9, 5).getTime();
    appendImgs(el, [{ type: 'image', mimeType: 'image/gif', thumb: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }]);
    openLightbox(chat.querySelector('img.att'));
    const ctx = $('lbCtx').textContent;
    closeLightbox();
    return { subs, ctx, head, live0, live1, liveOff }; })()`);
  const liveOk = doors.live0 && doors.live0.lit === 1 && doors.live0.which && doors.live0.which.path === 'b.jsonl'
    && doors.live0.which.cur === 'true' && (doors.live0.which.tt || '').length > 0 && doors.live0.othersClean
    && /inset/.test(doors.live0.shadow) && /90, 162, 247/.test(doors.live0.bg)
    && doors.live1.sameNodes && doors.live1.which && doors.live1.which.path === 'a.jsonl'
    && doors.live1.oldRowDimmed && doors.liveOff;
  // the row's tooltip is baked at USE time, so it must follow a language swap —
  // and the emphasis itself must survive the redraw the swap triggers
  // the row's tooltip is baked at USE time, so it must follow a language swap —
  // and the emphasis must survive the redraw the swap triggers. The swap re-derives
  // the active session from LAST_ST (the status truth), so the seed is a status
  // that says this session is running, not a hand-set variable.
  const ttSwap = await ev(`(() => { const sel = document.getElementById('langSel');
      const was = sel.value, st = LAST_ST;
      LAST_ST = [true, '/', 'b.jsonl']; activeSession = 'b.jsonl'; markActiveSession();
      const titles = () => [...document.querySelectorAll('#sessionList .entry')].map(e => e.title).filter(Boolean);
      const headTxt = () => document.getElementById('sessCount').closest('h2').textContent;
      const before = titles();
      const headBefore = headTxt();
      sel.value = was === 'en' ? 'pt' : 'en'; sel.dispatchEvent(new Event('change'));
      const after = titles();
      const headAfter = headTxt();
      const litAfter = [...document.querySelectorAll('#sessionList .entry')].filter(e => e.classList.contains('live')).length;
      sel.value = was; sel.dispatchEvent(new Event('change'));
      const back = JSON.stringify(titles()) === JSON.stringify(before);   // same language, same words
      LAST_ST = st; updateStatus(...st);
      return { before, after, differ: JSON.stringify(before) !== JSON.stringify(after),
        headBefore, headAfter,
        litAfter, litBefore: before.length, backAsItWas: back }; })()`) || {};
  // the head's words follow the language, the count survives the swap (it lives in
  // its own node — data-i18n on the h2 would have printed the words and eaten the number)
  const headSwapOk = /\(2\)/.test(ttSwap.headBefore) && /\(2\)/.test(ttSwap.headAfter)
    && ttSwap.headBefore !== ttSwap.headAfter;
  const headOk = doors.head && doors.head.count === ' (2)' && doors.head.full === doors.head.words + ' (2)'
    && doors.head.wordsMatchKey === true && doors.head.key === 'sessions_here';
  const ttOk = ttSwap.litBefore === 1 && ttSwap.differ === true && ttSwap.litAfter === 1
    && ttSwap.backAsItWas === true;
  const doorOk = doors.subs.length === 2
    && !/\b\d{4}\b/.test(doors.subs[0]) && /\b\d{4}\b/.test(doors.subs[1])
    && !/\b\d{4}\b/.test(doors.ctx) && doors.subs[0].split(' ')[0] === (doors.ctx.match(/\d{2}\/\d{2}/) || [''])[0];
  console.log(`  its tooltip: ${JSON.stringify(ttSwap.before)} → ${JSON.stringify(ttSwap.after)} (must follow the language), still ${ttSwap.litAfter} lit after the redraw it triggers, back as it was ${ttSwap.backAsItWas}`);
  console.log(`  section head: ${JSON.stringify(doors.head && doors.head.full)} — the count is baked by renderSessions and lives in its own node (words ${JSON.stringify(doors.head && doors.head.words)} → ${JSON.stringify(ttSwap.headAfter)})`);
  console.log(`  its paint  : ${JSON.stringify(doors.live0.shadow)} over ${JSON.stringify(doors.live0.bg)} (hairline + accent wash; the hover chip must stay brighter — measured 27 idle / 37 hovered / 42 active / 51 active+hover)`);
  // the name of the active session is the FILE it is saved in and nothing else, and the
  // directory lives under the heading that names the list, plain (asked 2025-11-26: «no
  // nome da sessao tira o directorio; mete o nome do directorio, sem ser a negrito, logo
  // abaixo de «sessoes neste directorio»»). Both are painted by the app's own producers,
  // and the fixture's directory is literally <img src=x> . dir on purpose: these strings
  // used to be textContent / a <b>, so neither may turn a path into markup or lose a char.
  // (the fixture below feeds it that string and the guard requires imgs === 0)
  // the old wording, kept for the reader:
  // is literally `<img src=x> · dir` on purpose: this string used to be textContent, so a
  // move to innerHTML must not turn a path into markup and must not lose a character.
  const ai = await ev(`(() => {
      const was = LAST_ST, wasSess = LAST_SESSIONS;
      const FILE = 'a<img src=q>.jsonl';
      // one fixture path that carries BOTH facts to prove: markup (it must never become
      // markup) and a length that does not fit (it must be cut with an ellipsis)
      const DIR = '/home/zepedro/Projectos/<img src=q>/um-diretorio-que-nao-cabe-na-barra-lateral';
      const LNAME = 'arranjar o idioma dos banners push quando o telemovel esta em segundo plano';
      LAST_SESSIONS = { cwd: DIR, sessions: [
        { path: FILE, name: LNAME, mtime: Date.now() / 1000, size: 1234 } ] };
      renderSessions();            // the one producer of the rows paints the dir line too
      const hd = document.getElementById('hereDir'), stats = document.getElementById('stats');
      const statsIn = { inActive: (() => { const g = stats.closest('.gbody'); return !!g && g.id === 'grpSessionsBody'; })(),
                        notInModel: !stats.closest('#modelSection'),
                        afterActions: (() => { const a = stats.parentElement.querySelector('.actions');
                          return !!a && !!(stats.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING); })(),
                        hiddenStopped: getComputedStyle(stats).display, shownRunning: null, hiddenNow: null };
      const lineH = (e) => { const cs = getComputedStyle(e);
        const lh = cs.lineHeight === 'normal' ? Math.round(parseFloat(cs.fontSize) * 1.2) : parseFloat(cs.lineHeight);
        return lh; };
      const dirRead = () => ({ txt: hd.textContent, title: hd.title, kids: hd.children.length,
        imgs: hd.querySelectorAll('img').length,
        w: Math.round(parseFloat(getComputedStyle(hd).fontWeight)),
        ell: getComputedStyle(hd).textOverflow, ws: getComputedStyle(hd).whiteSpace, ov: getComputedStyle(hd).overflowX,
        cut: hd.scrollWidth > hd.clientWidth, sw: hd.scrollWidth, cw: hd.clientWidth,
        h1: Math.round(hd.getBoundingClientRect().height), lh: Math.round(lineH(hd)),
        gap: Math.round(document.getElementById('newSessBtn').getBoundingClientRect().top
                        - hd.getBoundingClientRect().bottom),
        underHead: (() => { const h = hd.parentElement.querySelector('h2');
          return !!h && !!(hd.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_PRECEDING); })() });
      const rowRead = () => { const nm = document.querySelector('#sessionList .entry .nm');
        if (!nm) return { missing: true };
        return { txt: nm.textContent, title: nm.title, ell: getComputedStyle(nm).textOverflow,
          ws: getComputedStyle(nm).whiteSpace, disp: getComputedStyle(nm).display,
          cut: nm.scrollWidth > nm.clientWidth, sw: nm.scrollWidth, cw: nm.clientWidth,
          h1: Math.round(nm.getBoundingClientRect().height), lh: Math.round(lineH(nm)),
          imgs: nm.querySelectorAll('img').length,
          right: Math.round(nm.getBoundingClientRect().right),
          rowRight: Math.round(nm.parentElement.getBoundingClientRect().right) }; };
      const dir0 = dirRead(), row0 = rowRead();
      updateStatus(true, DIR, '/home/ze/.pi/sessions/' + FILE);
      statsIn.shownRunning = getComputedStyle(stats).display;
      updateStatus(false, DIR, '/home/ze/.pi/sessions/' + FILE);
      statsIn.hiddenNow = getComputedStyle(stats).display;      // pi stopped: a stale count is a lie
      updateStatus(true, DIR, '/home/ze/.pi/sessions/' + FILE);
      statsIn.shownAgain = getComputedStyle(stats).display;
      // the session numbers are TWO lines and the percent has at most two decimals
      // (asked 2025-11-26: «tokens: 1115.4k in / 514.4k out · contexto:
      // 50.27732849121094% de 262.1k» is one wall). Painted through the app's own
      // painter, and the words are compared against what the dictionary says AT that
      // moment — the fixture page happens to be Portuguese, and an assertion that
      // spells «contexto» is a claim about the fixture, not about the app.
      const wasStats = LAST_STATS;
      const SD = { tokens: { input: 1115400, output: 514400 },
                   contextUsage: { percent: 50.27732849121094, contextWindow: 262144 } };
      LAST_STATS = SD; paintStats(SD);       // exactly what fetchStats() leaves behind, so
                                             // the swap below has something to re-say
      const stTxt = () => {
        const kids = [...stats.children];
        const lh = parseFloat(getComputedStyle(stats).lineHeight) || 0;
        return { n: kids.length, words: kids.map(k => k.textContent),
          oneLineEach: kids.every(k => Math.abs(k.getBoundingClientRect().height - lh) <= 1),
          lh: Math.round(lh), h: Math.round(stats.getBoundingClientRect().height),
          wantTok: T('stats_tokens_lbl') + ' ' + T('stats_tokens_val', { i: fmt(1115400), o: fmt(514400) }),
          wantCtx: T('stats_context_lbl') + ' ' + T('stats_context_val', { p: fmtPct(SD.contextUsage.percent), w: fmt(262144) }),
          // the label is chrome, the number is not: weight of each half, and whether the
          // label starts in a capital (no regex here: an escaped class in an ev() template
          // arrives mangled — compare the character with its own cases instead)
          lbl: kids.map(k => { const e = k.querySelector('.slbl'); return e ? e.textContent : null; }),
          lblW: kids.map(k => { const e = k.querySelector('.slbl'); return e ? getComputedStyle(e).fontWeight : null; }),
          valW: kids.map(k => { const e = k.querySelector('.slbl + span'); return e ? getComputedStyle(e).fontWeight : null; }),
          cap: kids.map(k => { const e = k.querySelector('.slbl'); if (!e) return false;
            const c = e.textContent.charAt(0); return c === c.toUpperCase() && c !== c.toLowerCase(); }),
          first: kids.map(k => k.textContent.indexOf((k.querySelector('.slbl') || {}).textContent) === 0),
          spaced: kids.map(k => { const e = k.querySelector('.slbl'); return e
            && k.textContent.charAt(e.textContent.length) === ' '; }),
          pct: (fmtPct(SD.contextUsage.percent)),
          shape: [fmtPct(7), fmtPct(33.333), fmtPct(0.5), fmtPct(99.999), fmtPct(null), fmtPct('abc')].join('|'),
          lang: document.getElementById('langSel').value };
      };
      const stA = stTxt();
      const box = document.getElementById('activeInfo');
      const read = () => ({ txt: box.textContent, kids: [...box.children].map(c => c.tagName),
        wN: Math.round(parseFloat(getComputedStyle(box).fontWeight)),
        noDir: box.textContent.indexOf('dir') < 0 && box.textContent.indexOf('/') < 0,
        nf: '(' + T('new_file') + ')', imgs: box.querySelectorAll('img').length });
      const one = read();
      updateStatus(true, DIR, null);
      const two = read();
      const dir1 = dirRead();   // the directory line does not move when the file half changes
      const sel = document.getElementById('langSel'), lg = sel.value;
      sel.value = lg === 'en' ? 'pt' : 'en'; sel.dispatchEvent(new Event('change'));
      const three = read(); const dirPt = dirRead();
      const stB = stTxt();      // read with NO harness repaint: the app re-said them, or it did not
      sel.value = lg; sel.dispatchEvent(new Event('change'));
      // THE COMPACTATION COUNT — the parenthetical the app paints after the context window.
      // It is a fact about the FILE, so each half is owned by a different probe: the server
      // half is tools/servercheck.py's, this half is the painter's, fed the answer exactly as
      // the server sends it. Rules asserted: a parenthesis with the PLURAL word, one with the
      // SINGULAR word, NO parenthesis at all for zero or for a missing answer, none for an
      // answer about a session that is not the one open, and the WORD is chrome — a language
      // swap re-says it with no harness repaint.
      const wasComp = LAST_COMP;
      const compLine = (n, key) => {
        LAST_COMP = (n === null) ? null : { key: (key === undefined ? (activeSession || activeCwd) : key), n: n };
        paintStats(SD);
        const k = stats.children[1];
        return k ? k.textContent : '';
      };
      const ctxWant = T('stats_context_lbl') + ' ' + T('stats_context_val',
                        { p: fmtPct(SD.contextUsage.percent), w: fmt(262144) });
      const c2 = compLine(2), c1 = compLine(1), c0 = compLine(0), cNull = compLine(null);
      const cStale = compLine(3, '/algum/outro/ficheiro.jsonl');
      LAST_COMP = { key: activeSession || activeCwd, n: 12 }; paintStats(SD);
      const cPt = stats.children[1].textContent;
      sel.value = (lg === 'en' ? 'pt' : 'en'); sel.dispatchEvent(new Event('change'));
      const cOther = stats.children[1].textContent;
      const cWantOther = T('stats_context_lbl') + ' ' + T('stats_context_val',
                          { p: fmtPct(SD.contextUsage.percent), w: fmt(262144) })
                        + ' (12 ' + PL('compactions', 12) + ')';
      sel.value = lg; sel.dispatchEvent(new Event('change'));
      LAST_COMP = wasComp; paintStats(SD);
      const compR = { want: ctxWant, c2: c2, c1: c1, c0: c0, cNull: cNull, cStale: cStale,
                      cPt: cPt, cOther: cOther, cWantOther: cWantOther,
                      w1: PL('compactions', 1), w2: PL('compactions', 2) };
      updateStatus(...was); LAST_SESSIONS = wasSess; renderSessions();
      LAST_STATS = wasStats; if (wasStats) paintStats(wasStats); else stats.textContent = '';
      return { one, two, three, dir0, dir1, dirPt, row0, statsIn, stA, stB, comp: compR, lang: lg }; })()`) || {};
  const a0 = ai.one || {}, a1 = ai.two || {}, a2 = ai.three || {};
  // the weight is the CSS's, not the <b> tag's: the UA default is 700 and the app asks for
  // ONE step (600), so the guard compares against the number declared in app.css — a rule
  // that stops matching its own class then shows up as 700 and goes red (the first version
  // of this check only required ">= 600", which the UA default satisfies for free)
  // «sem ser a negrito» is measured, not hoped for: the line's computed weight is the plain
  // one (400) AND app.css must not declare a weight for that selector at all (a rule that
  // stops matching its own selector is invisible to a >= check)
  const hD = ai.dir0 || {}, hD1 = ai.dir1 || {}, hDP = ai.dirPt || {}, stIn = ai.statsIn || {};
  const sA = ai.stA || {}, sB = ai.stB || {};
  // the parenthetical: relations, not spellings — the words come from the page's own
  // dictionary, so this says nothing about which language the fixture happens to start in
  const cr = ai.comp || {};
  const compOk = !!cr.want
    && cr.c2.indexOf(cr.want + ' (2 ') === 0 && cr.c2.endsWith(')') && cr.c2.length > cr.want.length
    && cr.c1.indexOf(cr.want + ' (1 ') === 0 && cr.c1.endsWith(')')
    && cr.c0 === cr.want && cr.cNull === cr.want && cr.cStale === cr.want
    && cr.cPt.indexOf(cr.want + ' (12 ') === 0
    && cr.cOther === cr.cWantOther && cr.cOther !== cr.cPt
    && !!cr.w1 && !!cr.w2 && cr.w1 !== cr.w2;
  // the weight the CSS declares for the label, read from the file rather than trusted:
  // the app asks for ONE step (600), and a rule that stopped matching its own selector
  // would leave the label at 400 while every text check stayed green
  const stLblCss = (/#stats \.slbl \{ font-weight: (\d+); \}/.exec(navCss) || [])[1] || null;
  const sRow = ai.row0 || {}, LONGNAME = 'arranjar o idioma dos banners push quando o telemovel esta em segundo plano';
  const hereBoldInCss = /#hereDir[^}]*font-weight/.test(navCss);
  const AN = { name: a0.txt === 'a<img src=q>.jsonl', noDir: a0.noDir === true, noKids: a0.kids.join(',') === '',
    // the whole path is written, not its last element (a list of sessions of a directory
    // called `webpi` under two parents would say the same word twice)
    imgs0: a0.imgs === 0, w400: a0.wN === 400,
    dirTxt: hD.txt.startsWith('/home/') && hD.txt.endsWith('nao-cabe-na-barra-lateral'),
    title: hD.title === '/home/zepedro/Projectos/<img src=q>/um-diretorio-que-nao-cabe-na-barra-lateral',
    dirImgs: hD.imgs === 0, dirKids: hD.kids === 0,
    dirW: hD.w === 400, noBoldCss: hereBoldInCss === false, underHead: hD.underHead === true,
    dirStill: hD1.txt === hD.txt && hDP.txt === hD.txt, noFile: a1.txt === a1.nf,
    // the whole path (not its last element), and a path that does not fit is CUT, not
    // wrapped: one line box, an ellipsis, and the room under it before the big button
    pathFull: hD.txt === '/home/zepedro/Projectos/<img src=q>/um-diretorio-que-nao-cabe-na-barra-lateral',
    cut: hD.cut === true && hD.ell === 'ellipsis' && hD.ws === 'nowrap' && hD.ov === 'hidden',
    oneLine: Math.abs(hD.h1 - hD.lh) <= 1, gapOk: hD.gap >= 8,
    rowEll: sRow.ell === 'ellipsis' && sRow.ws === 'nowrap' && sRow.disp === 'block',
    rowCut: sRow.cut === true && Math.abs(sRow.h1 - sRow.lh) <= 1,
    rowTitle: sRow.title === LONGNAME && sRow.txt === '💬 ' + LONGNAME && sRow.imgs === 0,
    // the label follows the language: each moment's text must be what the app's own
    // dictionary says AT that moment (nf is read inside read()), so the check does not
    // assume which language the fixture happens to start in — it started in pt here
    swap: a1.txt === a1.nf && a2.txt === a2.nf && a2.txt !== a1.txt, inAct: stIn.inActive === true,
    notModel: stIn.notInModel === true, afterAct: stIn.afterActions === true,
    shown: stIn.shownRunning !== 'none', hid: stIn.hiddenNow === 'none', again: stIn.shownAgain !== 'none',
    // two lines, each its own node and one line box tall
    stLines: sA.n === 2 && sA.oneLineEach === true && Math.abs(sA.h - 2 * sA.lh) <= 2,
    stWords: sA.words[0] === sA.wantTok && sA.words[1] === sA.wantCtx,
    // the two halves of each line: label capital, label at the front, a real space between
    // label and number (a copy of the line must not read «Tokens:1.1M»), and the weights —
    // the label's being the number app.css DECLARES (a rule that stopped matching its own
    // selector shows up as 400 and goes red; the UA's 700 for a <b> would go red too)
    stLbl: (sA.lbl || []).every(Boolean) && (sA.cap || []).every(Boolean)
      && (sA.first || []).every(Boolean) && (sA.spaced || []).every(Boolean),
    stLblW: (sA.lblW || []).every(w => w === stLblCss) && (sA.valW || []).every(w => w === '400'),
    stPct: sA.pct === '50.28' && sA.words[1].indexOf('50.28') >= 0 && sA.words[1].indexOf('50.277') < 0
      && sA.words[1].indexOf('50.27732849121094') < 0,
    stShape: sA.shape === '7|33.33|0.5|100|?|?',
    // a language swap re-says BOTH lines (they are words we draw), in the new language
    stSwap: sB.lang !== sA.lang && sB.words[1] === sB.wantCtx && sB.words[0] === sB.wantTok
      && sB.words[1] !== sA.words[1] && sB.pct === '50.28'
      // the label survives the swap capital and bold too: it is chrome, so the other
      // language must not hand it back in lower case or at the plain weight
      && (sB.cap || []).every(Boolean) && (sB.lblW || []).every(w => w === stLblCss)
      && (sB.valW || []).every(w => w === '400') };
  const activeNameOk = Object.values(AN).every(Boolean);
  console.log('  activeName : ' + Object.entries(AN).map(([k, v]) => k + '=' + v).join(' ')
    + ' (idioma da página ' + JSON.stringify(ai.lang) + ')');
  // every term of the verdict has a name and is printed: a verdict of many conjunctions
  // that says only PROBLEM is a reading exercise, not a diagnosis
  console.log(`  nome ativo : ${JSON.stringify(a0.txt)} (sem directório: ${a0.noDir}, peso ${a0.wN}, filhos ${JSON.stringify(a0.kids)}, imgs ${a0.imgs}); sem ficheiro ${JSON.stringify(a1.txt)} → ${JSON.stringify(a2.txt)} no outro idioma`);
  console.log(`  dir aqui   : ${JSON.stringify(hD.txt)} — caminho todo, imgs ${hD.imgs}, cortado ${hD.cut} (${hD.sw}>${hD.cw}) com ${JSON.stringify(hD.ell)}/${JSON.stringify(hD.ws)}, uma linha ${hD.h1}px (linha ${hD.lh}px), peso ${hD.w}, gap até ao botão ${hD.gap}px`);
  console.log(`  nome linha : ${JSON.stringify(sRow.txt && sRow.txt.slice(0, 24))}… cortado ${sRow.cut} (${sRow.sw}>${sRow.cw}) com ${JSON.stringify(sRow.ell)}, altura ${sRow.h1}px (linha ${sRow.lh}px), title ${JSON.stringify((sRow.title || '').slice(0, 24))}…, fim à direita ${sRow.right} vs linha ${sRow.rowRight}`);
  console.log(`  tokens 2ln : ${JSON.stringify((sA.words || []))} | uma linha cada ${sA.oneLineEach} (${sA.h}px / linha ${sA.lh}px) | percent ${JSON.stringify(sA.pct)} | formas ${JSON.stringify(sA.shape)}`);
  console.log(`  rótulos    : ${JSON.stringify(sA.lbl)} maiúsculo ${(sA.cap||[]).join(',')} · peso ${(sA.lblW||[]).join(',')} (a css diz ${stLblCss}), número ${(sA.valW||[]).join(',')} · espaço depois do rótulo ${(sA.spaced||[]).join(',')}; no outro idioma: ${JSON.stringify(sB.lbl)} peso ${(sB.lblW||[]).join(',')}`);
  console.log(`  no idioma  : ${JSON.stringify(sA.lang)} → ${JSON.stringify(sB.lang)}: ${JSON.stringify((sB.words || []))} (re-dito pela app, sem o harness pintar)`);
  console.log(`  tokens em  : Sessão ativa ${stIn.inActive}, fora do bloco do modelo ${stIn.notInModel}, depois dos 4 botões ${stIn.afterActions}; visível a correr ${JSON.stringify(stIn.shownRunning)}, ao parar ${JSON.stringify(stIn.hiddenNow)}, a correr de novo ${JSON.stringify(stIn.shownAgain)}`);
  console.log(`  compactaçōes: ${JSON.stringify(cr.c2)} · 1: ${JSON.stringify(cr.c1)} · zero: ${JSON.stringify(cr.c0)} · sem resposta: ${JSON.stringify(cr.cNull)} · doutro ficheiro: ${JSON.stringify(cr.cStale)} · troca de idioma: ${JSON.stringify(cr.cPt)} → ${JSON.stringify(cr.cOther)}`);
  console.log(`  active row : lit ${doors.live0 && doors.live0.lit} → ${JSON.stringify(doors.live0 && doors.live0.which)}; others clean ${doors.live0 && doors.live0.othersClean}; after a change of active WITHOUT a redraw: same nodes ${doors.live1 && doors.live1.sameNodes}, now lit ${JSON.stringify(doors.live1 && doors.live1.which)}, old row dimmed ${doors.live1 && doors.live1.oldRowDimmed}; nothing lit with no active ${doors.liveOff}`);
  console.log(`  same rule  : session rows ${JSON.stringify(doors.subs.map(s => s.split(' · ')[0]))} (one year away, the other must show its year); lightbox strip ${JSON.stringify(doors.ctx.split(' · ')[1])} (this year: no year, same date format as the list)`);
  await cdp("Emulation.clearDeviceMetricsOverride"); await sleep(200);
  console.log(`  times      : today ${JSON.stringify(tDirect.today)}, same year ${JSON.stringify(tDirect.sameYear)}, other year ${JSON.stringify(tDirect.otherYear)}; in the list: ${JSON.stringify(tRows.map(r => r.t))}; no year among this year's rows: ${noYear}`);
  // the height token exists in THREE tiers, and their source order is what decides the
  // winner: `hover: none` and `min-width: 761px` are both plain media blocks, so the
  // wide one must come after the touch one (this harness reports `hover: none` in every
  // configuration, so a wide window that wins the tie is exactly what is measured here)
  const cssNav = readFileSync(path.join(ROOT, "static", "app.css"), "utf8");
  const iBase = cssNav.indexOf("#navPop { --rowh: 40px");
  const iTouch = cssNav.indexOf("@media (hover: none) { #navPop { --rowh: 44px; } }");
  const iWide = cssNav.indexOf(`#navPop { --headh: ${WIDE_HEADH}px; --rowmin: ${WIDE_ROWMIN}px; max-height: min(${WIDE_MAXVH}vh, ${WIDE_MAXPX}px); }`);
  const tokTiers = iBase >= 0 && iTouch >= 0 && iWide > iTouch;
  console.log(`  tokens css : base ${iBase}, toque ${iTouch}, largo ${iWide} (o bloco largo tem de vir DEPOIS do de toque)`);
  console.log(`  token      : base 40px ${iBase >= 0}, toque 44px ${iTouch >= 0}, largo (piso ${WIDE_ROWMIN}px + faixa ${WIDE_HEADH}px) ${iWide >= 0} e escrito DEPOIS do de toque ${iWide > iTouch} (a ordem ganha o empate — os dois sao media blocks)`);
  const errs = await ev("window.__nerr || []");
  console.log(`  page errors: ${errs.length ? errs.join(' ; ') : 'none'}`);
  console.log("  flags      : " + Object.entries({ gate0, gate1, gate1List, gate2, gate3, gate3List, chipOk, capOk, capPtOk, capBackOk, sameGlyph, glyphOk, floorOk, listOk, cntOk, modalOk,
    fadeOk, backRest, backOn, chipDoorOk, reopenOk, chipGridOk,
    jumpOk, noYank, closeOk, fabOk, popMobile, untouched, fabBottomOk, backOk, fabBack, pagerShown,
    counted, grows, done, swapOk, fitHead: fit.head, fitTxt: fit.txt, fitHeadTxt: fit.headTxt,
    fitMHead: fitM.head, fitMTxt: fitM.txt, fitMTall: fitM.tall,
    noYear, tOk, tRowOk, doorOk, liveOk, ttOk, headOk, headSwapOk, scrollable, headFixed, headOwned,
    narrowOk, wideOk, wideGrowOk, loadOk, contentOk, tokTiers, tokSrcOk, roomOk, activeNameOk,
    fadeMidOk, endsOk, cuesWideOk, shapeOk, rampOk, seamOk, spanOk, hoverWashOk, compOk, errs: errs.length }).map(([k, v]) => k + '=' + v).join(' '));
  // the date the DESKTOP list prints. Reported 2025-11-22 from a 2560x1440 screenshot
  // ONE rule in both tiers (decided 2026-11-23: the desktop list asked once for «a data por
  // extenso, com ano» and that made the same formatter print two different facts depending on
  // the window width — which is the exact complaint that started the rule, «the list and the
  // sidebar disagree»). Today: a time alone. This year: day/month + time. Another year: the
  // date WITH that year. Seeded through the real producer (addMsgMd + __ts -> updateNav),
  // read in both tiers, so a tier that opts out is caught here.
  // the probe below asks the page WHICH tier it is in, so this step must put the page in
  // the wide tier itself: the step before cleared the override and the harness window is
  // 520px — a «desktop» read there is a phone read that agrees with itself, and the check
  // that compares the two tiers becomes vacuous
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  const nd = await ev(`(() => {
    const yr = new Date().getFullYear();
    const t0 = new Date(); t0.setHours(9, 5, 0, 0);              // today
    const t1 = new Date(yr, 5, 15, 9, 5);                        // this year
    const t2 = new Date(yr - 2, 0, 15, 10, 30);                  // another year
    const TS = [t0, t1, t2].map(d => d.getTime());
    TS.forEach((ms, i) => { const el = addMsgMd('user', 'user', 'mensagem ' + (i + 1), 'user');
      el.__ts = ms; });
    const read = () => {
      document.getElementById('navBack').classList.add('show'); updateNav();
      const rows = [...document.querySelectorAll('#navPop .navrow')]
        .filter(r => r.querySelector('.nx') && r.querySelector('.nt')).slice(-3);
      return { dates: rows.map(r => r.querySelector('.nt').textContent),
        fits: rows.every(r => { const t = r.querySelector('.nt'); return t.scrollWidth <= t.clientWidth + 1; }),
        wide: navWide() };
    };
    const wide = read();
    const diag = { msgs: document.querySelectorAll('#chat .msg.user').length,
      rows: document.querySelectorAll('#navPop .navrow').length,
      shown: document.getElementById('navBack').classList.contains('show'),
      listKids: document.querySelector('.navscroll .navlist') ? document.querySelector('.navscroll .navlist').children.length : -1,
      myN: myMsgs().length };
    const sub = [...document.querySelectorAll('#sessionList .entry .sub')].map(e => e.textContent);
    document.getElementById('navBack').classList.remove('show');
    return { wide, diag, sub, TS,
      want: TS.map(ms => fmtTs(ms)),
      wantPlain: TS.map(ms => fmtTs(ms)) };
  })()`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(250);
  const ndPhone = await ev(`(() => {
    document.getElementById('navBack').classList.add('show'); updateNav();
    const rows = [...document.querySelectorAll('#navPop .navrow')]
      .filter(r => r.querySelector('.nx') && r.querySelector('.nt')).slice(-3);
    const out = { dates: rows.map(r => r.querySelector('.nt').textContent), wide: navWide() };
    document.getElementById('navBack').classList.remove('show');
    return out; })()`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  // the read() result is the SUB-object nd.wide — taking the parent made the desktop half
  // of the check read `undefined` for ever (a vacuous half-guard: it could only ever be
  // false, and printed «[] … undefined» while the app was right). The phone probe returns
  // its read object directly, which is why one tier looked fine and the other did not.
  const ndWide = (nd && nd.wide) || {}, ndP = ndPhone || {};
  const ndYear = (t) => /\b\d{4}\b/.test(t);
  // the same three rows read in the phone tier: identical strings, because one formatter
  // with one rule is the whole point of the feature
  const ruleIn = (ds) => ds && ds.length === 3 && !/[/\-]/.test(ds[0])   // today: a time alone
    && !ndYear(ds[1]) && !!ds[1]                                         // this year: no year
    && ndYear(ds[2]);                                                    // another year: its year
  const ndDateOk = ndWide.wide === true && ruleIn(ndWide.dates)
    && ndWide.dates.join('|') === (nd.want || []).join('|')
    && ndWide.fits === true
    && ndP.wide === false && ruleIn(ndP.dates)
    && ndP.dates.join('|') === (nd.wantPlain || []).join('|')
    && ndWide.dates.join('|') === ndP.dates.join('|')                   // and the tiers agree
    && (nd.sub || []).filter(ndYear).length === 1;      // the sidebar keeps its own rule
  console.log(`  [diag] ${JSON.stringify(nd.diag)}`);
  console.log(`  data (desktop): ${JSON.stringify((ndWide.dates || []))} — mesma regra do telemovel ${(ndWide.dates || []).join('|') === (ndP.dates || []).join('|')}, caixa que a contem ${ndWide.fits}`);
  console.log(`  data (telemovel): ${JSON.stringify((ndP.dates || []))} — a de hoje e a deste ano sem ano, a de outro ano com ele`);
  console.log(`  sem fuga p/ sidebar: ${JSON.stringify((nd.sub || []).map(x => x.split(' · ')[0]))}`);
  const navOk = compOk && gate0 && gate1 && gate1List && gate2 && gate3 && gate3List
    && chipOk && capOk && capPtOk && capBackOk && sameGlyph && glyphOk && floorOk && listOk && cntOk && modalOk && fadeOk && backRest && backOn
    && jumpOk && noYank && closeOk && fabOk && popMobile && untouched && fabBottomOk
    && backOk && fabBack && chipDoorOk && reopenOk && chipGridOk && pagerShown && counted && grows && done && swapOk
    && fit.head && fit.txt && fit.headTxt && fitM.head && fitM.txt && fitM.headTxt && fitM.tall
    && noYear && tOk && tRowOk && doorOk && liveOk && ttOk && headOk && headSwapOk && scrollable && headFixed && headOwned
    && narrowOk && wideOk && wideGrowOk && loadOk && contentOk && tokTiers && tokSrcOk && roomOk && activeNameOk && ndDateOk
    && fadeMidOk && endsOk && cuesWideOk && shapeOk && rampOk && seamOk && spanOk && hoverWashOk && errs.length === 0;
  const navLate = { ndDateOk, fadeMidOk, endsOk, cuesWideOk, shapeOk, rampOk, seamOk, spanOk, hoverWashOk, wideGrowOk, loadOk, contentOk };
  console.log(`  ${navOk ? "OK — a chip and a chat-centred rail FAB, one modal list (dimmed page, real fades, the trigger fades out and back in), jumps disarm the pin, the pager grows the list in place, backdrop/Esc/choosing all close it, a swap re-labels only chrome"
    : "PROBLEM — false after the flags line above: " + Object.keys(navLate).filter((k) => !navLate[k]).join(" ")}`);
}

if (want("side")) {
  // The desktop sidebar collapses, and the SAME header button is the sidebar's door on
  // both tiers: wide window = collapse the panel that is part of the page (default
  // EXPANDED, remembered), phone = push the drawer. What is asserted is the pair of
  // facts that must never disagree — the panel that is there and the name the button
  // gives itself — plus the relayout the collapse causes and the tier crossing.
  const sideProbe = `(async () => {
    const wait = (n) => new Promise(r => setTimeout(r, n));
    const R = (e) => { const b = e.getBoundingClientRect();
      return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right),
               w: Math.round(b.width), h: Math.round(b.height) }; };
    const b = document.getElementById('menuBtn');
    const as = document.getElementById('sidebar'), c = document.getElementById('chat');
    const msg = chat.querySelector('.msg');
    const cs = getComputedStyle(chat);
    const cr = chat.getBoundingClientRect();
    const pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0;
    const mr = msg ? msg.getBoundingClientRect() : null;
    // the sticky plate's extents must match the CURRENT geometry, not the last layout:
    // recomputing them here and comparing with the written vars is what catches a
    // relayout nobody re-measured (the plates would then leak a foreign bubble in the
    // gutter — a seam the eye catches)
    // clientLeft belongs to the ELEMENT, not to the rect: cr.clientLeft is undefined,
    // the whole expression goes NaN, and JSON hands it back as null — which reads like a
    // missing measurement instead of a broken one
    const wantR = mr ? Math.round((cr.left + chat.clientLeft + chat.clientWidth - pr) - mr.right) : null;
    const wantL = mr ? Math.round((mr.left) - (cr.left + pl)) : null;
    return { btn: R(b), btnDisp: getComputedStyle(b).display,
      aria: b.getAttribute('aria-label'), title: b.title, exp: b.getAttribute('aria-expanded'),
      aside: R(as), asideDisp: getComputedStyle(as).display, chat: R(c), body: document.body.className,
      // the chat's BOX width (offsetWidth), kept next to the rect width so a vertical
      // scrollbar appearing/vanishing with the wrap is visible as a 10px difference
      chatOw: c.offsetWidth,
      asideCls: as.className,
      swap: c.classList.contains('chatSwap'),
      stored: localStorage.getItem('webpi:side'), scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth, wide: window.matchMedia('(min-width: 761px)').matches,
      drawer: as.classList.contains('open'), scrim: document.getElementById('scrim').classList.contains('show'),
      ext: msg ? { l: parseInt(msg.style.getPropertyValue('--extL') || '0', 10),
                   r: parseInt(msg.style.getPropertyValue('--extR') || '0', 10),
                   wantL, wantR } : null };
  })()`;
  // ---- the contract of the roll (asked 2026-11-23) ----
  // The panel slides, and the chat re-lays out ONCE per toggle — a second ResizeObserver on
  // #chat counts how many widths the toggle produces. More than one means someone put the
  // chat back on the panel's leash, which is the design that was measured and rejected
  // (~21ms of layout per frame with 200 bubbles: every width step makes syncMsgExtents
  // re-measure every bubble's plate extents). WHEN the single change lands is the contract
  // the reader asked for (2026-11-23, second pass): «ao expandir o sidebar coloca
  // imediatamente o chat na posição final, e não apenas quando termina o scroll» — BOTH
  // directions take the final width at the START. Asserted over the whole roll window (see
  // rideRead), not at one instant: the ride starts a frame or two after the press, and a
  // fixed sample cannot tell a late start from no ride (one measured x=-7 while the panel
  // was genuinely mid-transition).
  const armWidthCount = `(() => {
    window.__ws = [];
    if (window.__wro) window.__wro.disconnect();
    window.__wro = new ResizeObserver(() => {
      const w = Math.round(document.getElementById('chat').clientWidth);
      if (!window.__ws.length || window.__ws[window.__ws.length - 1] !== w) window.__ws.push(w);
    });
    window.__wro.observe(document.getElementById('chat'));
    return 1; })()`;
  const readWidthCount = `(() => { const w = window.__ws || [];
    if (window.__wro) { window.__wro.disconnect(); window.__wro = null; }
    return { widths: w, changes: Math.max(0, w.length - 1) }; })()`;
  // A mid-flight probe lives INSIDE the page (harness lesson): a sample taken through CDP
  // measures a roll that has already finished. This one records [ms, panel.left, chat
  // clientWidth, rolling?, dip?] every 25ms for 320ms, armed just before the press.
  const armRide = `(() => { window.__ride = [];
    const as = document.getElementById('sidebar'), c = document.getElementById('chat');
    const t0 = performance.now();
    const tick = () => {
      window.__ride.push([Math.round(performance.now() - t0),
        Math.round(as.getBoundingClientRect().left), c.offsetWidth, c.clientWidth,
        as.classList.contains('rolling') ? 1 : 0, c.classList.contains('chatSwap') ? 1 : 0]);
      if (performance.now() - t0 < 320) setTimeout(tick, 25);
    };
    setTimeout(tick, 0); return 1; })()`;
  const readRide = `(() => window.__ride || [])()`;
  // What a ride must show: inside the roll window the chat held EXACTLY ONE box width and it
  // is the FINAL one (the position lands at once, never half-way), the panel was caught
  // off-home at least twice and strictly between the two stages at least twice (the ride
  // exists), and the dip ran. The BOX width (offsetWidth) is the quantity, not clientWidth:
  // a wrap that changes whether the list overflows makes its own vertical scrollbar appear
  // or vanish (measured: a 10px flap on the collapse, 1190 inside the roll vs 1200 at rest,
  // the scrollbar reserve), and that is a consequence of the new width, not a second move.
  const rideRead = (ride, finalW) => {
    const mid = ride.filter((s) => s[4] === 1);          // samples inside the roll window
    const ws = Array.from(new Set(mid.map((s) => s[2])));
    const bars = Array.from(new Set(mid.map((s) => s[2] - s[3])));
    const between = mid.filter((s) => s[1] < -6 && s[1] > -318).length;
    const offHome = mid.filter((s) => s[1] <= -6).length;
    return { n: mid.length, ws, bars, between, offHome, dip: mid.some((s) => s[5] === 1),
      oneFinal: ws.length === 1 && ws[0] === finalW,
      series: ride.map((s) => `${s[0]}ms x=${s[1]} w=${s[2]}${s[4] ? ' R' : ''}${s[5] ? ' dip' : ''}`).join(' · ') };
  };
  // ---- a wide window: the default state is the one the app has always shown ----
  // Deterministic opening, whatever an earlier scenario left behind: Escape closes any
  // overlay (a #navBack still showing would eat the real press below and the step would
  // measure the modal, not the sidebar), the drawer is closed, and the language is pinned
  // because this scenario reads the button's NAME in a specific language.
  await ev(`(() => { hideKMenus(); if (typeof closeNav === 'function') closeNav();
    closeSidebar(false); document.body.classList.remove('sideAway');
    localStorage.removeItem('webpi:side');
    sideAway = false;                                  // the in-page state, not just the storage
    const s = document.getElementById('langSel'); window.__wasLang = s.value;
    s.value = 'en'; s.dispatchEvent(new Event('change'));
    applySide(); return 1; })()`);
  await sleep(250);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  await ev(`(() => {
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    for (let i = 0; i < 14; i++) addMsgMd('assistant', 'pi', ('paragrafo de contexto ' + i + ' ').repeat(24), null);
    for (let i = 0; i < 5; i++) addMsgMd('user', 'Utilizador', 'a minha mensagem ' + i, 'who_user');
    chat.scrollTop = chat.scrollHeight; return 1; })()`);
  await sleep(350);
  const s0 = await ev(sideProbe);
  const field0 = await ev(`(() => { const t = document.getElementById('input');
    // a draft long enough to WRAP: its height is then a real measurement of the width the
    // composer got, so a collapse that did not re-run autoGrow() shows up as two equal
    // heights for two different widths
    t.value = 'rascunho longo ' + 'que ocupa vadas linhas no campo e precisa de espaco para caber inteiro '.repeat(7);
    autoGrow(); return Math.round(t.getBoundingClientRect().height); })()`);
  // the real press, not a synthetic .click(): a keyboard/Tab user reaches this button
  // too, and a pointer press is what a human does
  const mbtn = s0.btn;
  await ev(armWidthCount);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(mbtn.l + mbtn.w / 2), y: Math.round(mbtn.t + mbtn.h / 2) });
  await ev(armRide);                                   // armed BEFORE the press: it must
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: Math.round(mbtn.l + mbtn.w / 2), y: Math.round(mbtn.t + mbtn.h / 2), button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: Math.round(mbtn.l + mbtn.w / 2), y: Math.round(mbtn.t + mbtn.h / 2), button: "left", clickCount: 1 });
  await sleep(110);
  await shot("side-roll-out");            // the panel mid-slide, over the chat it left
  await sleep(320);
  const ride1 = await ev(readRide);
  await sleep(280);
  const s1 = await ev(sideProbe);
  const wc1 = await ev(readWidthCount);
  const field1 = await ev(`(() => Math.round(document.getElementById('input').getBoundingClientRect().height))()`);
  const growOk = field0 >= field1 + 20;          // wider field = fewer lines for the same draft
  const collapsed = s1.asideDisp === 'none' && s1.body.includes('sideAway') && s1.exp === 'false'
    && s1.stored === 'away' && s1.chat.w >= s0.chat.w + 310 && s1.scrollW <= s1.innerW && growOk
    && s1.ext && s1.ext.l === s1.ext.wantL && s1.ext.r === s1.ext.wantR
    && (s1.aria || '') !== (s0.aria || '') && /Show|Mostrar/.test(s1.aria || '');
  console.log(`  aberto     : botao ${JSON.stringify(s0.aria)} aria-expanded ${s0.exp}; sidebar ${s0.aside.w}px, chat ${s0.chat.w}px, campo ${field0}px`);
  console.log(`  colapsado  : sidebar ${s1.asideDisp}, chat ${s1.chat.w}px (+${s1.chat.w - s0.chat.w}), rascunho ${field0}px → ${field1}px (mais largo = menos linhas); botao ${JSON.stringify(s1.aria)} aria-expanded ${s1.exp}; guardado ${JSON.stringify(s1.stored)}; scrollW ${s1.scrollW}/${s1.innerW}`);
  console.log(`  extents    : escritos --extL ${s1.ext && s1.ext.l} --extR ${s1.ext && s1.ext.r} vs recalculados ${s1.ext && s1.ext.wantL}/${s1.ext && s1.ext.wantR} (devem bater: a placa nao pode vazar para o gutter)`);
  // the state is remembered: a reload must not silently re-open the panel
  await ev(`(() => { localStorage.setItem('webpi:keepThink', '1'); return 1; })()`);
  await ev(`location.reload()`);
  await sleep(1200);
  if (!(await pageReady("side"))) console.log("  PROBLEM — the page never came back after the reload");
  const s2 = await ev(sideProbe);
  const remembered = s2.asideDisp === 'none' && s2.body.includes('sideAway') && s2.exp === 'false'
    && /Show|Mostrar/.test(s2.aria || '');
  const pressLanded = s1.asideDisp === 'none';   // the pointer press must really reach the button
  console.log(`  reload     : sidebar ${s2.asideDisp}, botao ${JSON.stringify(s2.aria)} aria-expanded ${s2.exp} (por defeito so expande quando nada foi guardado)`);
  await ev(`(() => { document.getElementById('langSel').value = 'pt'; document.getElementById('langSel').dispatchEvent(new Event('change')); return 1; })()`);
  await sleep(300);
  const s3 = await ev(sideProbe);
  const langOk = /Mostrar a barra lateral/.test(s3.aria || '') && s3.title === s3.aria && s3.exp === 'false';
  console.log(`  idioma     : ${JSON.stringify(s0.aria)} → ${JSON.stringify(s3.aria)} (o nome depende do ESTADO, por isso volta a ser escrito na troca)`);
  // back to expanded, and the name must say the opposite verb
  await ev(armWidthCount);
  await ev(armRide);
  await ev(`(() => { document.getElementById('menuBtn').click(); return 1; })()`);
  await sleep(110);
  await shot("side-roll-in");             // the panel riding in, chat already at its final width
  await sleep(320);
  const ride2 = await ev(readRide);
  await sleep(280);
  const s4 = await ev(sideProbe);
  const wc2 = await ev(readWidthCount);
  const backOk = s4.asideDisp === 'flex' && s4.exp === 'true' && /Esconder a barra lateral/.test(s4.aria || '')
    && s4.stored === 'open' && !s4.body.includes('sideAway') && s4.chat.w === s0.chat.w;
  console.log(`  de novo    : sidebar ${s4.asideDisp} (${s4.aside.w}px), chat ${s4.chat.w}px, botao ${JSON.stringify(s4.aria)} aria-expanded ${s4.exp}, guardado ${JSON.stringify(s4.stored)}`);
  // The roll, measured in both directions from the in-page series: the panel really moves,
  // the chat holds ONE width through the roll and it is the final one, the dip runs, and no
  // half-state is left behind at rest.
  const r1 = rideRead(ride1, s1.chatOw);
  const r2 = rideRead(ride2, s4.chatOw);
  const rollOutOk = r1.n >= 3 && r1.between >= 2 && r1.offHome >= 2 && r1.oneFinal && r1.dip;
  const rollInOk = r2.n >= 3 && r2.between >= 2 && r2.offHome >= 2 && r2.oneFinal && r2.dip;
  const onceOk = wc1.changes === 1 && wc2.changes === 1
    && !/rolling/.test(s1.asideCls) && !/rolling/.test(s4.asideCls);
  console.log(`  roll colapso  : amostras do roll ${r1.n}, painel entre as duas etapas ${r1.between}x, fora de casa ${r1.offHome}x, dip ${r1.dip}, UMA caixa e ela a final ${r1.oneFinal} (${JSON.stringify(r1.ws)} final ${s1.chatOw}; barra do chat ${JSON.stringify(r1.bars)}px)`);
  console.log(`                  ${r1.series}`);
  console.log(`  roll expansao : amostras do roll ${r2.n}, painel entre as duas etapas ${r2.between}x, fora de casa ${r2.offHome}x, dip ${r2.dip}, UMA caixa e ela a final ${r2.oneFinal} (${JSON.stringify(r2.ws)} final ${s4.chatOw}; barra do chat ${JSON.stringify(r2.bars)}px)`);
  console.log(`                  ${r2.series}`);
  console.log(`  saltos        : larguras do chat por direcao ${JSON.stringify(wc1.widths)} / ${JSON.stringify(wc2.widths)} — UM salto cada: ${wc1.changes === 1}/${wc2.changes === 1}, sem meio-estado: ${!/rolling/.test(s1.asideCls) && !/rolling/.test(s4.asideCls)}`);
  // ---- and the SAME button on a phone pushes the DRAWER; a stored «away» must not
  // hide it, because there the sidebar opens over the page. This is the crossing a real
  // device does: collapse on a wide window, then the window (or the orientation) gets
  // narrow — the matchMedia listener is what re-decides, never a guess.
  await ev(`(() => { document.getElementById('menuBtn').click(); return 1; })()`);   // collapse again
  await sleep(550);
  // back to the app's default language: the phone steps below read the button's NAME, so
  // they must say which language they are reading it in
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'en'; s.dispatchEvent(new Event('change')); return 1; })()`);
  await sleep(250);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(600);
  const p0 = await ev(sideProbe);
  const awayNoHide = p0.asideDisp !== 'none' && !p0.body.includes('sideAway')
    && p0.exp === null && /Open the sidebar/.test(p0.aria || '') && p0.stored === 'away';
  const pb = p0.btn;
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: Math.round(pb.l + pb.w / 2), y: Math.round(pb.t + pb.h / 2) }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(450);
  const p1 = await ev(sideProbe);
  const drawerOk = p1.drawer && p1.scrim && p1.asideDisp !== 'none';
  await ev(`(() => { closeSidebar(false); return 1; })()`);
  await sleep(250);
  // the SECOND door, measured on its own: force the class here while a tester is looking.
  // app.js never sets it on this tier, so the tier listener is what keeps the drawer
  // alive — and this asserts the CSS rule is width-gated as well, which is the door that
  // holds even if that listener is ever missed.
  const forced = await ev(`(() => { document.body.classList.add('sideAway');
    return new Promise((r) => setTimeout(() => {
      const d = getComputedStyle(document.getElementById('sidebar')).display;
      document.body.classList.remove('sideAway');
      r(d);
    }, 300)); })()`);
  const cssDoor = forced !== 'none';
  console.log(`  porta css  : classe sideAway FORÇADA no telefone → sidebar ${forced} (a regra é gated pela largura, por isso a gaveta não desaparece)`);
  // back to a wide window: the remembered preference is honoured again, no re-tap needed
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const p2 = await ev(sideProbe);
  const crossedBack = p2.asideDisp === 'none' && p2.body.includes('sideAway') && p2.exp === 'false';
  await ev(`(() => { document.getElementById('menuBtn').click(); localStorage.removeItem('webpi:side');
    // leave the language exactly as this scenario found it: a later scenario may be
    // reading words in the language the previous one left on screen
    const s = document.getElementById('langSel');
    if (window.__wasLang && s.value !== window.__wasLang) { s.value = window.__wasLang; s.dispatchEvent(new Event('change')); }
    return 1; })()`);
  await sleep(250);
  console.log(`  telefone   : com «away» guardado, sidebar ${p0.asideDisp} (nao escondida), botao ${JSON.stringify(p0.aria)} sem aria-expanded; um toque abre a gaveta (${p1.drawer}) com scrim (${p1.scrim}); de volta a largo: ${p2.asideDisp}`);
  const defaultOpen = s0.asideDisp === 'flex' && s0.exp === 'true' && s0.btnDisp !== 'none'
    && s0.stored === null;                       // nothing stored and the panel is part of the page
  // What would the ALTERNATIVE design cost — the chat following the sidebar frame by
  // frame (a continuous width roll)? Measured, not assumed, because it is the number that
  // decides the design. 200 real bubbles, then 12 steps of a width roll, each timed twice:
  // the layout the step forces, and the WHOLE frame (the app's own per-frame machinery runs
  // inside it: msgRO re-measures every bubble's plate extents, the chat's RO re-anchors the
  // FABs, every box re-derives its cues). The last number is the single swap the design we
  // chose pays. A COST, printed, never a guard — the contract is the geometry.
  const cost = await ev(`(async () => {
    const roll = async () => {
      const as = document.getElementById('sidebar');
      let t0 = performance.now();
      for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const base = Math.round((performance.now() - t0) / 3);   // the double-rAF wait alone
      const lay = [], frame = [];
      for (let k = 0; k < 12; k++) {
        const w = 320 - k * 20;
        t0 = performance.now();
        as.style.width = as.style.minWidth = w + 'px';
        void chat.scrollHeight;
        lay.push(Math.round(performance.now() - t0));
        t0 = performance.now();
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        frame.push(Math.round(performance.now() - t0));
      }
      t0 = performance.now();
      as.style.width = as.style.minWidth = '';
      void chat.scrollHeight;
      const swap = Math.round(performance.now() - t0);
      const f = frame.map(v => v - base);
      return { base, swap, worst: Math.max.apply(null, f), avg: Math.round(f.reduce((s, v) => s + v, 0) / f.length), total: f.reduce((s, v) => s + v, 0), lay };
    };
    const seed = (n) => {
      chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
      for (let i = 0; i < n; i++) addMsgMd(i % 2 ? 'assistant' : 'user', i % 2 ? 'pi' : T('who_user'),
        ('paragrafo de contexto ' + i + ' ').repeat(12), null);
      setupFrontier(false);
    };
    seed(30); const small = await roll();
    seed(200); const big = await roll();
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear(); setupFrontier(false);
    return { small, big };
  })()`);
  const line = (n, c) => `${n} bolhas: frame ${c.avg}ms de media (pior ${c.worst}ms), ${c.total}ms por 12 passos · baseline rAF ${c.base}ms · layout forçado por passo ${c.lay.join('/')} · UM salto ${c.swap}ms`;
  console.log(`  custo de rolar a LARGURA (a janela do chat atras do sidebar): ${line(30, cost.small)}`);
  console.log(`                                                            : ${line(200, cost.big)}`);
  // ---- where you navigated TO is where you land. Asked 2026-11-26 («alinhar pelo título
  // «Diretórios»), cut 2026-11-27 («só alinha se não couber toda na janela»), and RE-ANCHORED
  // the same day on the «Diretório atual» caption, with three rules and the reason in the
  // user's own words: «o sidebar está sempre a fazer scroll para trás e para a frente».
  //   1. the caption is ABOVE the panel's top edge → bring it down to the edge;
  //   2a. not above, and the new list does not fit under it → bring it to the edge;
  //   2b. it all fits → the caption lands on the EXACT screen pixel it held before the
  //       repaint, scrolling the panel if it has to.
  // The fixtures are SIZED for that, from the measured geometry (a dir row ≈36px, the
  // category without rows ≈56px, the panel window 700px at 390x700 → the crossing point is
  // ~18 rows): `aa_cheia` lists 21 rows (~800px of category, cannot fit → must align) and
  // the `pin_*` pair lists 13 (~520px, fits → must be pinned). REAL folders in the sandbox,
  // never a stubbed /api/browse: the list being scrolled is the real one. The lesson that
  // the folder being tapped has children stays too — a tap into an empty folder lands at the
  // end of a short list and the guard reads the clamp instead of the app.
  for (let i = 0; i < 12; i++) mkdirSync(path.join(box, 'proj', 'pasta_' + i), { recursive: true });
  // EVERY pasta_i gets children, not only pasta_3: the tap step takes whichever folder
  // row is fully in the drawer's band, and a tap into an EMPTY folder lands the panel at
  // the end of a short list (the alignment cannot be reached, and the guard reads false
  // about an app that behaved). 2026-11-27: with one row visible-and-named as before, a
  // caption added above the list moved the rows and the tap fell on pasta_0.
  for (let i = 0; i < 12; i++)
    for (let j = 0; j < 4; j++) mkdirSync(path.join(box, 'proj', 'pasta_' + i, 'neto_' + j), { recursive: true });
  for (let j = 0; j < 12; j++) mkdirSync(path.join(box, 'proj', 'pasta_3', 'filho_' + j), { recursive: true });
  // The two sizes the pair needs at the narrow tier: `aa_cheia` lists 21 rows (the up-row
  // plus 20), and its `gordo_0` lists 21 again so a folder TAP can land on a must-align
  // folder too (the other 19 gordo_* are empty on purpose — a tap on one of those is the
  // «fits» half). Named so it SORTS FIRST among its siblings ('0' < every letter): the tap
  // step takes the first row fully inside the drawer's band, and a row that sorts last is
  // below the fold.
  const CHEIA = path.join(box, 'proj', 'aa_cheia');
  mkdirSync(path.join(CHEIA, 'gordo_0'), { recursive: true });
  for (let j = 0; j < 20; j++) mkdirSync(path.join(CHEIA, 'gordo_0', 'tiny_' + j), { recursive: true });
  for (let j = 1; j < 20; j++) mkdirSync(path.join(CHEIA, 'gordo_' + j), { recursive: true });
  // Rule 2b needs a REAL layout shift above the caption to undo, or the guard is vacuous:
  // it passes whatever the app does. The only folder-dependent thing above the «Diretório
  // atual» caption is the SESSIONS list (loadSessions repaints it before the act runs), so
  // the pair is identical in folder shape — 12 children each, so both lists fit — and differs
  // only in how many sessions the folder has: `pin_from` none, `pin_to` three. pi's own file
  // naming is reproduced here (session_dir_name in server.py) because the server, not the
  // page, decides what the list is.
  const PIN_FROM = path.join(box, 'proj', 'pin_from'), PIN_TO = path.join(box, 'proj', 'pin_to');
  for (const f of [PIN_FROM, PIN_TO])
    for (let j = 0; j < 12; j++) mkdirSync(path.join(f, 'q_' + j), { recursive: true });
  const seedSessions = (cwd, n) => {
    const d = path.join(box, 'sessions',
      '--' + cwd.replace(/^[\\/]+/, '').replace(/[\\/ :]/g, '-') + '--');
    mkdirSync(d, { recursive: true });
    for (let i = 0; i < n; i++) writeFileSync(path.join(d, 'seed_' + i + '.jsonl'),
      JSON.stringify({ type: 'session', id: 'seed_' + i, timestamp: '2026-11-27T10:00:00.000Z' })
      + '\n' + JSON.stringify({ type: 'message', message: { role: 'user',
        content: [{ type: 'text', text: 'sessao de teste ' + i }] } }) + '\n');
  };
  seedSessions(CHEIA, 3);   // the align half is measured where there is scroll room
  seedSessions(PIN_TO, 3);  // the pin half: three rows appear above the caption
  seedSessions(path.join(box, 'proj', 'pasta_0'), 3);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  await ev(`openSidebar(false); 1`); await sleep(300);
  const where = `(() => { const as = document.getElementById('sidebar'), h = document.getElementById('dirsHead');
    const ar = as.getBoundingClientRect(), hr = h.getBoundingClientRect();
    const rows = [...document.querySelectorAll('#dirList .entry')];
    const inView = rows.filter((e) => { const b = e.getBoundingClientRect();
      return b.top >= ar.top - 1 && b.bottom <= ar.bottom + 1; }).length;
    const cm = document.getElementById('closeMenu'), pr = document.getElementById('curRow');
    const shown = cm && getComputedStyle(cm).display !== 'none';
    const clearX = !shown || !pr ? true : pr.getBoundingClientRect().top >= cm.getBoundingClientRect().bottom;
    // the ANCHOR now is the «Diretório atual» caption, and what has to fit is the caption
    // plus the list under it, both as PAINTED boxes (at the wide tier #dirList is capped at
    // 26vh and owns its own bar: 20 folders paint as ~5 rows — «os 5 visíveis, não os 20»).
    const cap = document.getElementById('dirNowHead'), dl = document.getElementById('dirList');
    const cb = cap.getBoundingClientRect(), db = dl.getBoundingClientRect();
    const firstRow = dl.querySelector('.entry');
    // the ✕ clearance: the current-folder LINE is what lands under the circle now (it carries
    // the path button and the star, the two controls the reader needs most), so that is what
    // must start below the circle — the app's nudge is aimed at it.
    const clearRow = !shown || !firstRow ? true
      : (document.getElementById('curRow') || firstRow).getBoundingClientRect().top
        >= cm.getBoundingClientRect().bottom;
    const sec = h.closest('section'); const sr = sec ? sec.getBoundingClientRect() : null;
    return { head: Math.round(hr.top - ar.top), st: Math.round(as.scrollTop), clearX, clearRow,
             cap: Math.round(cb.top - ar.top), cat: Math.round(db.bottom - cb.top),
             catFits: (db.bottom - cb.top) <= as.clientHeight,
             ses: document.querySelectorAll('#sessionList .entry').length,
             secH: sr ? Math.round(sr.height) : null, vh: as.clientHeight,
             fits: sr ? sr.height <= as.clientHeight : null,
             gapX: shown && pr ? Math.round(pr.getBoundingClientRect().top - cm.getBoundingClientRect().bottom) : null,
             max: Math.round(as.scrollHeight - as.clientHeight), rows: rows.length, inView,
             first: rows.length ? rows[0].textContent.trim() : null }; })()`;
  // RULE 2a, the typed door: «Ir» onto a folder whose list does NOT fit under the caption
  // → the caption lands at the panel's top edge. Parked at the TOP first, so a caption
  // already at the edge proves nothing (the step establishes what it measures).
  await ev(`(() => { document.getElementById('sidebar').scrollTop = 0; return 1; })()`);
  await sleep(250);
  const atTopGo = await ev(where);
  await ev(`(async () => { const p = document.getElementById('pathInput');
    p.value = '${CHEIA}'; document.getElementById('goBtn').click();
    await new Promise(r => setTimeout(r, 900)); return 1; })()`);
  const atGo = await ev(where);
  // the tap door: establish the panel at the TOP first (a head already at the top
  // edge would prove nothing), then read the row's point IN THAT state — a point
  // measured before the scroll was reset lands somewhere else entirely, and the
  // step passes for the wrong reason (measured: the tap missed and hit the chat)
  await ev(`(() => { document.getElementById('sidebar').scrollTop = 0; return 1; })()`);
  await sleep(250);
  const atTop = await ev(where);
  // ANY folder row fully inside the drawer will do (a must-align one preferred): a step
  // whose tap
  // point depends on one named row sitting at an exact height dies when the panel grows
  // by one caption above the list (it did, 2026-11-27, when «Diretório atual» was added —
  // the row slid out of the band, rowPt came back null, and alignOk went false naming
  // nothing about the app). The claim is «a folder-row tap lines the panel up».
  const rowPt = await ev(`(() => { const as = document.getElementById('sidebar'), ar = as.getBoundingClientRect();
    const cand = [...document.querySelectorAll('#dirList .entry')].filter((e) => {
      if ((e.textContent || '').indexOf('..') !== -1) return false;   // the up-row is not the test
      const b = e.getBoundingClientRect();
      return b.top > ar.top + 4 && b.bottom < ar.bottom - 4; });
    if (!cand.length) return null;
    const r = cand.find((e) => /gordo_0/.test(e.textContent || '')) || cand[0];
    const b = r.getBoundingClientRect();
    return { x: Math.round(b.left + 40), y: Math.round(b.top + b.height / 2),
             name: r.textContent.trim(), emBanda: cand.length }; })()`);
  if (rowPt) {
    await cdp("Input.dispatchTouchEvent", { type: 'touchStart', touchPoints: [{ x: rowPt.x, y: rowPt.y, id: 77 }] });
    await sleep(60);
    await cdp("Input.dispatchTouchEvent", { type: 'touchEnd', touchPoints: [] });
  }
  await sleep(1100);
  const afterTap = await ev(where);
  console.log(`  (a âncora é a legenda «Diretório atual»: categoria (legenda + lista) pintada ${afterTap.cat}px vs janela do painel ${afterTap.vh}px → cabe? ${afterTap.catFits}; pelo «Ir» era ${atGo.cat}px, cabe? ${atGo.catFits})`);
  // Park helper: put the caption at a chosen pixel of the panel — a NEGATIVE one puts it
  // above the top edge (off the panel, the state rule 1 owns). The step establishes the
  // position it measures: «write the park once» is not enough, the app owns the scroll and
  // lands it back, and a park that depends on where the previous act left the panel makes
  // the next guard fail on its PRECONDITION instead of its outcome (seen with MUT H).
  const parkCap = (px) => ev(`(() => { const as = document.getElementById('sidebar'),
      c = document.getElementById('dirNowHead');
    const off = c.getBoundingClientRect().top - as.getBoundingClientRect().top + as.scrollTop;
    as.scrollTop = Math.min(Math.max(0, off - ${px}), as.scrollHeight - as.clientHeight);
    return 1; })()`);
  // RULE 1: the caption ABOVE the panel's top edge → it comes back down, even though this
  // folder's list would FIT (that is the whole difference from rule 2b: the pin would have
  // restored the pixel, and that pixel was off the top of the panel, so the folder list the
  // reader just navigated to would have been left invisible).
  await parkCap(-250); await sleep(300);
  const atTop1 = await ev(where);
  await ev(`(async () => { const p = document.getElementById('pathInput');
    p.value = '${path.join(CHEIA, 'gordo_7')}'; document.getElementById('goBtn').click();
    await new Promise(r => setTimeout(r, 900)); return 1; })()`);
  await sleep(300);
  const atR1 = await ev(where);
  console.log(`  regra 1: legenda ${atTop1.cap}px (ACIMA do topo do painel, categoria ${atTop1.cat}px cabe? ${atTop1.catFits}) → depois de navegar ${atR1.cap}px (painel a ${atR1.st} de ${atR1.max}, 1ª fileira desimpedida do ✕: ${atR1.clearRow}) — colada ao topo é inalcansável aqui: a lista nova não enche a janela, e sem contentos por baixo dela não há scroll que a suba até à borda`);
  // RULE 2b: the caption visible, the new list FITS — the caption must land on the EXACT
  // pixel it was on. The shift it has to undo is real: pin_to has three session rows above
  // the caption and pin_from has none (the sessions list is the one folder-dependent thing
  // above it). Parked shallow on purpose (st = max − 60) so the pin has room to move and the
  // verdict is not reading a clamp.
  await ev(`(async () => { const p = document.getElementById('pathInput');
    p.value = '${PIN_FROM}'; document.getElementById('goBtn').click();
    await new Promise(r => setTimeout(r, 900)); return 1; })()`);
  await sleep(300);
  await parkCap(200); await sleep(300);
  const atPinA = await ev(where);
  await ev(`(async () => { const p = document.getElementById('pathInput');
    p.value = '${PIN_TO}'; document.getElementById('goBtn').click();
    await new Promise(r => setTimeout(r, 900)); return 1; })()`);
  await sleep(300);
  const atPin1 = await ev(where);
  // the layout shift the app had to undo, from the app's own two quantities: the caption's
  // offset inside the content before and after (pixel + scroll). If this is ~0 the fixtures
  // changed nothing above the caption and the pin would be proving nothing.
  const pinShift = (atPin1.cap + atPin1.st) - (atPinA.cap + atPinA.st);
  console.log(`  regra 2b: legenda ao píxel ${atPinA.cap}px (painel a ${atPinA.st} de ${atPinA.max}, ${atPinA.ses} sessões, categoria ${atPinA.cat}px cabe? ${atPinA.catFits}) → depois de navegar para uma pasta com ${atPin1.ses} sessões: ${atPin1.cap}px (painel a ${atPin1.st} de ${atPin1.max}); o deslocamento que a aplicação teve de desfazer foi ${Math.round(pinShift)}px`);
  await shot("side-dirs", '#sidebar');
  // the ✕ of the drawer floats over whatever the top edge holds, and the alignment parks the
  // CURRENT-FOLDER LINE there — the line that carries the path button and the star, the two
  // controls the reader needs most — so those must land clear of the circle
  const collide = await ev(`(() => { const fb = document.getElementById('favBtn');
    const g = fb.getBoundingClientRect();
    const x = document.getElementById('closeMenu'), xr = x.getBoundingClientRect();
    const pr = document.getElementById('curRow');
    const RR = (e) => { const b = e.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.right), Math.round(b.width)]; };
    const pb = document.getElementById('pathBtn');
    window.__dbg = { row: RR(pr), pathBtn: RR(pb), fav: RR(fb),
      contains: pr.contains(fb) && pr.contains(pb), rowPad: getComputedStyle(pr).padding,
      rowDisp: getComputedStyle(pr).display, rowCls: pr.className,
      favML: getComputedStyle(fb).marginLeft, favT: getComputedStyle(fb).transform,
      secCls: pr.parentElement.className, sec: RR(pr.parentElement), secPad: getComputedStyle(pr.parentElement).padding,
      rows: [...document.querySelectorAll('#grpSessionsBody #curRow')].length,
      // o par vertical: o ✕ anda pela borda de TOPO do painel, e depois de navegar o topo é a
      // legenda «Diretório atual», com a linha do diretório por baixo. A cessão de largura não
      // voltou: o que se mede aqui é quem fica debaixo do círculo.
      rowY: [Math.round(pr.getBoundingClientRect().top), Math.round(pr.getBoundingClientRect().bottom)],
      xY: [Math.round(xr.top), Math.round(xr.bottom)],
      yOverlap: Math.min(pr.getBoundingClientRect().bottom, xr.bottom) - Math.max(pr.getBoundingClientRect().top, xr.top),
      aside: RR(document.getElementById('sidebar')) };
    return { favR: Math.round(g.right), xl: Math.round(xr.left), w: Math.round(xr.width),
             pad: getComputedStyle(pr).paddingRight, disp: getComputedStyle(x).display }; })()`);
  const dbg = await ev(`window.__dbg`);
  // «o ✕ só passa numa zona muito específica do scroll, e noutros botões nem é
  // considerado» — é o que esta sonda responde: para o ✕ (fixed, por isso não se move
  // com o painel) e pergunta o que está por baixo dele em três posições do painel.
  // elementsFromPoint, porque o primeiro da pilha é sempre o próprio ✕.
  const underX = await ev(`(async () => { const as = document.getElementById('sidebar');
    const x = document.getElementById('closeMenu'), xb = x.getBoundingClientRect();
    const cx = xb.left + xb.width / 2, cy = xb.top + xb.height / 2;
    const name = (e) => !e ? 'nada' : (e.id ? '#' + e.id : e.tagName.toLowerCase()
      + (e.classList && e.classList.length ? '.' + [...e.classList].join('.') : ''));
    const row = document.getElementById('curRow');
    const max = as.scrollHeight - as.clientHeight;
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const out = [];
    for (const want of [0, Math.round(max * 0.45), max]) {
      as.scrollTop = want; await frames();
      const stack = document.elementsFromPoint(cx, cy).map(name);
      const under = stack.find((n) => n !== '#closeMenu' && n !== '#scrim' && n !== 'aside'
        && !n.startsWith('#sidebar'));
      out.push({ st: as.scrollTop, under, topIsX: stack[0] === '#closeMenu',
                 sobAlinha: !!row && document.elementsFromPoint(cx, cy).includes(row),
                 stack: stack.slice(0, 4) });
    }
    const cb = x.getBoundingClientRect();
    return { max, out, xcx: Math.round(cb.left + cb.width / 2), xcy: Math.round(cb.top + cb.height / 2) }; })()`);
  const underRowStates = (underX.out || []).filter((o) => o.sobAlinha).length;
  // A exigência do utilizador: «um press no X tem SEMPRE prioridade sobre o que está por
  // baixo». Não é uma cessão de largura — a cessão de 46px foi RETIRADA, media-se a pagá-la a
  // todo o scroll enquanto o ✕ só passa em cima da linha numa janela estreita, e ela nunca
  // protegia os outros controlos por onde o ✕ passa (a cabeça do grupo a scrollTop 0, uma
  // fileira de pastas no fundo do painel). É ordem de empilhamento: z-index 45 sobre o painel
  // a 40. As duas metades, cada uma com dona:
  //   1) em TODAS as posições do painel, o primeiro elemento no centro do ✕ é o ✕;
  //   2) um TOQUE REAL nesse centro, com uma fileira por baixo, fecha a gaveta e NÃO abre a
  //      pasta — a metade 1 sozinha não prova o toque, e é aí que o ✕ ganhava a uma fileira.
  const stackOk = (underX.out || []).length === 3 && (underX.out || []).every((o) => o.topIsX);
  const whereEntry = (underX.out || []).find((o) => /entry/.test(o.under || ''));
  let pressOk = false, pressNote = 'sem posição com fileira por baixo do ✕';
  if (whereEntry) {
    await ev(`(() => { document.getElementById('sidebar').scrollTop = ${whereEntry.st}; return 1; })()`);
    await sleep(300);
    const beforeP = await ev(`({ path: document.getElementById('pathTxt').textContent,
      open: document.getElementById('sidebar').classList.contains('open') })`);
    await cdp("Input.dispatchTouchEvent", { type: 'touchStart', touchPoints: [{ x: underX.xcx, y: underX.xcy, id: 91 }] });
    await sleep(70);
    await cdp("Input.dispatchTouchEvent", { type: 'touchEnd', touchPoints: [] });
    await sleep(800);
    const afterP = await ev(`({ path: document.getElementById('pathTxt').textContent,
      open: document.getElementById('sidebar').classList.contains('open') })`);
    pressOk = beforeP.open && !afterP.open && afterP.path === beforeP.path;
    pressNote = `toque no centro do ✕ (${underX.xcx},${underX.xcy}) com ${whereEntry.under} por baixo: gaveta fechou ${!afterP.open} · navegou ${afterP.path !== beforeP.path}`;
    // o cenário restaura o que encontrou: a gaveta volta a abrir (sem deslizar, para não
    // encher o passo seguinte com uma animação pendurada)
    await ev(`openSidebar(false); 1`); await sleep(350);
  }
  // e a outra metade do pedido: «todo o conteúdo do sidebar pode ficar à largura total». A
  // linha do caminho enche a caixa de conteúdo do seu section, nos dois níveis — é isto que
  // impede alguém de «repor» a cessão de 46px por engano (o buraco voltaria, disfarçado).

  // ── A linha do directório actual é um BOTÃO que abre o próprio editor (o pedido de
  // 2026-11-27: «que fique destacado ... e com o cursor de mudar para maozinha, em vez do
  // cursor para escrever, com tooltip «Carregar para alterar directório»»). O que tem de ser
  // provado, em pares: que o RESTO não é um campo (a mão, não o caret; o tooltip diz o
  // caminho e o verbo), que um toque real abre o editor (o campo aparece, ganha o foco, a
  // estrela SAIR — o utilizador pediu «estrela sai durante edição» — e a linha NÃO cresce),
  // e que as três portas de saída fecham-no: Esc, um toque fora, e navegar.
  const lineShape = `(() => { const row = document.getElementById('curRow');
    const rb = row.getBoundingClientRect(), pb = document.getElementById('pathBtn');
    const cs = getComputedStyle(pb);
    const paint = (el) => { const r = el.getBoundingClientRect();
      // PINTADO, não o atributo: o 'hidden' é estado para AT, e uma regra de autor com
      // display (o caso do .curpath { display: block }) ganha ao [hidden] do UA — foi
      // assim que o rótulo ficou ao lado do editor («o input não tapa totalmente o texto»).
      return { d: getComputedStyle(el).display !== 'none', w: Math.round(r.width),
               l: Math.round(r.left), rgt: Math.round(r.right) }; };
    const INP = document.getElementById('pathInput'), GO = document.getElementById('goBtn');
    const P = paint(pb), I = paint(INP), G = paint(GO);
    return { rowH: Math.round(rb.height), rowW: Math.round(rb.width), rowL: Math.round(rb.left),
             btnH: Math.round(pb.getBoundingClientRect().height),
             pP: P, pI: I, pG: G,
             // o par que o olho vê: em edição o campo + «Ir» ENCHEM a linha (não sobra
             // rótulo nem buraco); em repouso é o rótulo + estrela que a enchem
             folga: Math.round(rb.width - I.w - G.w),
             campoDesdeBorda: Math.round(I.l - rb.left),
             cursor: cs.cursor, shown: P.d, inpShown: I.d, goShown: G.d,
             favShown: getComputedStyle(document.getElementById('favBtn')).display !== 'none',
             tip: pb.title, tipHasPath: pb.title.indexOf(document.getElementById('pathTxt').textContent) >= 0,
             tipHasVerb: pb.title.indexOf(T('path_tap')) >= 0,
             lbl: pb.getAttribute('aria-label'), ariaHasPath: (pb.getAttribute('aria-label') || '').indexOf(document.getElementById('pathTxt').textContent) >= 0,
             focused: document.activeElement ? document.activeElement.id : null,
             typed: INP.value,
             // o mais alto dos filhos É a altura da linha: sem imprimir quem é, um +4px não
             // diz se foi o campo, o «Ir» ou a estrela
             kids: [...document.getElementById('curRow').children].filter((c) => !c.hidden).map((c) =>
               (c.id || c.className) + ':' + Math.round(c.getBoundingClientRect().height)).join(' ') }; })()`;
  const e0 = await ev(lineShape);
  // o ponto da linha, relido a cada toque (o painel mexe-se entre passos, e a borda de baixo
  // da janela não é um alvo: a linha fica a ~40px dela depois de alinhar)
  const linePt = () => ev(`(() => { const b = document.getElementById('pathBtn').getBoundingClientRect();
    const y = Math.round(b.top + b.height / 2), x = Math.round(b.left + 40);
    const on = document.elementsFromPoint(x, y)[0];
    return { x, y, ok: !!on && !!(on.closest && on.closest('#pathBtn')) }; })()`);
  const tapLine = async (id) => { const q = await linePt();
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: q.x, y: q.y, id }] });
    await sleep(70);
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(450); return q; };
  const key = async (k, code, vk, text) => {
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await sleep(600); };
  const lpt = await tapLine(51);
  const e1 = await ev(lineShape);
  await shot("side-edit", '#sidebar');   // para o olho: a linha aberta no seu próprio editor
  // Esc fecha (e não fecha mais nada: a porta global do Esc fica do outro lado do stopPropagation)
  await key('Escape', 'Escape', 27, '');
  const e2 = await ev(lineShape);
  // Enter NAVEGA: é a outra porta do mesmo editor, e sem este passo um `applyPathEdit` ligado
  // só ao «Ir» passava verde (o harness navegava sempre pela porta programática)
  // a primeira fileira com caminho (a do «..» também serve: o que se testa é «o Enter leva-me
  // para onde escrevi», não a qual pasta)
  const target = await ev(`(() => { const r = [...document.querySelectorAll('#dirList .entry')]
      .find((e) => e.dataset.path);
    return r ? r.dataset.path : null; })()`);
  await tapLine(52);
  await ev(`(() => { const i = document.getElementById('pathInput'); i.value = ${JSON.stringify(target || '')};
    return i.value; })()`);
  await key('Enter', 'Enter', 13, '\r');
  const e3 = await ev(lineShape);
  const went = await ev(`document.getElementById('pathTxt').textContent`);
  // um toque FORA da linha fecha-a também (o leitor foi para outro lado sem navegar)
  await tapLine(53);
  const opt = await ev(`(() => { const r = document.getElementById('curRow').getBoundingClientRect();
    const y = Math.min(window.innerHeight - 30, Math.round(r.bottom + 90));
    return { x: Math.round(r.left + 60), y }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: opt.x, y: opt.y, id: 54 }] });
  await sleep(70);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(450);
  const e4 = await ev(lineShape);
  const editOk = e0.shown && e0.cursor === 'pointer' && !e0.inpShown && !e0.goShown && e0.favShown
    && e0.tipHasPath && e0.tipHasVerb && e0.ariaHasPath
    // abrir: o campo aparece, fica focado, traz o caminho todo escrito, a estrela SAI (o
    // utilizador pediu «estrela sai durante edição») e a linha não cresce (±2px)
    && lpt.ok && !e1.shown && e1.inpShown && e1.goShown && !e1.favShown
    && e1.focused === 'pathInput' && e1.typed === e0.tip.split('\n')[0]
    && Math.abs(e1.rowH - e0.rowH) <= 2
    // o editor TAPA a linha: o rótulo não está pintado (largura 0) e campo + «Ir» enchem a
    // linha, colados à borda esquerda (a queixa do utilizador: o input partilhava a linha com
    // o texto antigo, em vez de o cobrir)
    && !e1.pP.d && e1.pP.w === 0 && e1.pI.d && e1.campoDesdeBorda <= 1
    && Math.abs(e1.folga - 6) <= 3
    // …e em repouso é ao contrário: o rótulo pintado e o campo/«Ir» não pintados
    && e0.pP.d && e0.pI.w === 0 && !e0.pI.d && !e0.pG.d
    && e2.shown && !e2.inpShown                       // Esc
    && !!target && e3.shown && !e3.inpShown && went === target   // Enter navigou e fechou
    && e4.shown && !e4.inpShown && went === target;   // um toque fora fecha, sem navegar
  console.log(`  linha->editor:       emrepouso ${JSON.stringify({ h: e0.rowH, w: e0.rowW, label: e0.pP.w, campo: e0.pI.w, folga: e0.folga, kids: e0.kids, cursor: e0.cursor, inp: e0.inpShown, fav: e0.favShown, tip: e0.tip.slice(-24) })} → toque em ${JSON.stringify([lpt.x, lpt.y])} (por cima: ${lpt.ok}) ${JSON.stringify({ h: e1.rowH, w: e1.rowW, label: e1.pP.w, campo: e1.pI.w, ir: e1.pG.w, desdeBorda: e1.campoDesdeBorda, folga: e1.folga, kids: e1.kids, shown: e1.shown, inp: e1.inpShown, fav: e1.favShown, foco: e1.focused, valor: e1.typed === e0.tip.split('\n')[0] ? 'o caminho todo' : e1.typed })} → Esc ${JSON.stringify({ shown: e2.shown, inp: e2.inpShown })} → Enter para ${JSON.stringify(target)} ${JSON.stringify({ shown: e3.shown, inp: e3.inpShown, lido: went === target })} → toque fora ${JSON.stringify({ shown: e4.shown, inp: e4.inpShown, caminho: went === target })} (want: abrir com o campo focado, a estrela FORA e o campo a COBRIR a linha (rótulo 0px, folga = o gap de 6px), ALTURA IGUAL, e as três portas de saída — Esc, Enter que navega, toque fora)`);

  const fillOk = collide.pad === '0px' && dbg.row[1] === dbg.sec[1] - 12;
  // o estado de aterragem passou a ser um PAR: o cabeçalho ao/abaixo do topo do painel E a
  // linha do caminho desimpedida do círculo do ✕. A segunda metade é a que a regra do ✕
  // exige — por baixo do círculo o ✕ ganha sempre, e ali o toque deixaria de chegar aos
  // botões da linha (foi exatamente o que aconteceu quando a cessão de 46px saiu do CSS:
  // o toque na estrela passou a fechar a gaveta).
  // Rule 2a, both doors: the category does not fit → the caption lands at the edge, and the
  // landing state keeps its other half — no CONTROL parked under the drawer's ✕ (the element
  // under the circle now is the first folder row, not the path row: that row is above the
  // caption, so it is off the window after this alignment). The caption itself is a heading,
  // chrome, and may ride under the circle.
  const alignOk = !!rowPt && atTopGo.st === 0 && atTopGo.cap > 60
    && atTop.cap > 60 && atTop.catFits === false
    && atGo.cap >= -2 && atGo.cap <= 70 && atGo.clearRow && atGo.catFits === false
    && afterTap.cap >= -2 && afterTap.cap <= 70 && afterTap.clearRow && afterTap.catFits === false
    && afterTap.st > atTop.st && afterTap.inView >= 3 && /\.\./.test(afterTap.first || '');
  // Rule 1: it was above the edge, and the new list WOULD have fitted (so a pin-only app
  // leaves it invisible) — it comes back to the edge anyway.
  const rule1Ok = atTop1.cap < -20 && atTop1.st > 0 && atTop1.inView >= 1
    && atR1.cap >= 0 && atR1.clearRow && atR1.catFits === true
    // the pixel was deliberately NOT preserved (rule 1 outranks the pin): a pin would have
    // aimed at a caption already off the top of the panel and left it there
    && (atR1.cap - atTop1.cap) > 50;
  const pinNote_r1 = `estava a ${atTop1.cap}px do topo (fora; a lista cabia: ${atR1.catFits}) → voltou para ${atR1.cap}px, painel a ${atR1.st} de ${atR1.max}px`;
  // Rule 2b: the pixel is held, exactly. Non-vacuous because three session rows appeared
  // above the caption (ses 0 → 3) and the shift they caused is printed and required ≥ 20px;
  // without the app's compensation the caption would sit ~pinShift px away from where it was.
  const pinOk = atPinA.cap >= 40 && atPinA.cap <= atPinA.vh - 40 && atPinA.catFits === true
    && atPinA.ses === 0 && atPin1.ses === 3 && atPin1.catFits === true
    && Math.abs(atPin1.cap - atPinA.cap) <= 1 && Math.abs(pinShift) >= 20;
  const pinNote = `${atPinA.cap}px → ${atPin1.cap}px (deslocamento real ${Math.round(pinShift)}px, want |diff| <= 1)`;
  // the mirror: browse() of the SAME folder (a redraw, no user navigation) leaves the
  // scroll exactly where the reader left it
  const parked = Math.min(60, afterTap.max);
  await ev(`(() => { document.getElementById('sidebar').scrollTop = ${parked}; return 1; })()`);
  await sleep(250);
  await ev(`(async () => { browse(currentDir); await new Promise((r) => setTimeout(r, 1200)); return 1; })()`);
  await sleep(500);
  const redrawn = await ev(where);
  const redrawOk = redrawn.st === parked && parked !== afterTap.st;
  console.log(`  navegar para uma pasta cuja lista NÃO cabe sob a legenda (regra 2a): a legenda «Diretório atual» de ${atTopGo.cap}px para ${atGo.cap}px abaixo do topo do painel (categoria ${atGo.cat}px vs janela ${atGo.vh}px);`);
  console.log(`                         toque em ${JSON.stringify(rowPt && rowPt.name)}: antes ${atTop.cap}px (painel a ${atTop.st}), depois ${afterTap.cap}px (painel a ${afterTap.st} de ${afterTap.max}, ${afterTap.inView}/${afterTap.rows} linhas à vista, primeira ${JSON.stringify(afterTap.first)}, 1ª fileira desimpedida do ✕: ${afterTap.clearRow})`);
  console.log(`  navegar com a legenda ACIMA do topo (regra 1): ${pinNote_r1}`);
  console.log(`  navegar com tudo a caber (regra 2b, a âncora não se mexe): ${pinNote}`);
  console.log(`  linha do diretório actual, crua (row / pathBtn / favBtn / aside): ${JSON.stringify(dbg)}`);
  console.log(`  linha e ✕: botao da estrela acaba em ${collide.favR}, ✕ (display ${collide.disp}, ${collide.w}px) começa em ${collide.xl}; a linha enche o section sem cessao alguma: padding-right ${collide.pad} (want 0px — fim ${dbg.row[1]} vs sec ${dbg.sec[1]}−12 = ${dbg.sec[1] - 12})`);
  console.log(`  o que está por baixo do ✕ (fixed) conforme o scroll do painel:`);
  for (const o of (underX.out || [])) {
    console.log(`    painel a ${String(o.st).padStart(4)}px de ${underX.max}: sob o ✕ → ${o.under}  ·  linha do directório por baixo? ${o.sobAlinha}  ·  pilha ${JSON.stringify(o.stack)}`);
  }
  console.log(`  (${underRowStates} das ${(underX.out || []).length} posições põem a linha do directório debaixo do ✕ — e era só para isso que a cessão de 46px existia)`);
  console.log(`  prioridade do ✕: pilha com o ✕ em primeiro nas 3 posições ${stackOk}; ${pressNote} (want fechou=true, navegou=false) → pressOk=${pressOk}; linha à largura total do section: ${fillOk}`);
  console.log(`  redesenhar A MESMA pasta: painel deixado em ${parked}px → ${redrawn.st}px (want igual e parked ≠ ${afterTap.st}; boot e /api/status chamam browse() sem navegação do utilizador)`);
  // The SAME three rules in the other tier, and this is the case the user named (2026-11-27):
  // «em desktop a lista fica com uma scrollbar autónoma, por isso o que se considera não é
  // nº de directórios × altura da linha, mas a altura em pixeis do div — se só forem visíveis
  // 5 mas existirem 20, a altura deve reflectir os 5 visíveis, não os 20». At the wide tier
  // #dirList is capped at 26vh and owns its own bar, so aa_cheia — 20 children, 800px of
  // category on the phone, where rule 2a aligns it — paints ~250px here: it FITS, so the
  // caption must be pinned on its pixel instead. Rules 1 and 2a are unreachable at this tier
  // by geometry (the panel's whole scroll is shorter than the caption's offset, printed
  // below): the print says so instead of pretending a guard ran.
  await ev(`closeSidebar(false); 1`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  await ev(`(async () => { const p = document.getElementById('pathInput');
    p.value = '${PIN_FROM}'; document.getElementById('goBtn').click();
    await new Promise(r => setTimeout(r, 900)); return 1; })()`);
  await sleep(300);
  await parkCap(200); await sleep(300);
  const atPinW = await ev(where);
  await ev(`(async () => { const p = document.getElementById('pathInput');
    p.value = '${CHEIA}'; document.getElementById('goBtn').click();
    await new Promise(r => setTimeout(r, 900)); return 1; })()`);
  await sleep(400);
  const atPinW1 = await ev(where);
  const pinShiftW = (atPinW1.cap + atPinW1.st) - (atPinW.cap + atPinW.st);
  const widePinOk = atPinW.cap >= 40 && atPinW.cap <= atPinW.vh - 40 && atPinW.catFits === true
    && atPinW.ses === 0 && atPinW1.ses === 3
    && atPinW1.catFits === true && atPinW1.rows >= 20
    && Math.abs(atPinW1.cap - atPinW.cap) <= 1 && Math.abs(pinShiftW) >= 20;
  // «regra 1 é inalcansável aqui»: o painel inteiro não tem scroll que chegue para subir a
  // legenda acima do topo (max < offset da legenda), e a categoria nunca é maior que a janela
  const reachW = atPinW1.max < (atPinW1.cap + atPinW1.st) && atPinW1.cat <= atPinW1.vh;
  console.log(`  a largo (1200px), a MESMA pasta de 20 filhos: ${atPinW1.rows} fileiras mas a lista tem barra própria (26vh) →`
  );
  console.log(`                    categoria pintada ${atPinW1.cat}px vs janela ${atPinW1.vh}px → cabe? ${atPinW1.catFits} → a legenda é PINADA: ${atPinW.cap}px → ${atPinW1.cap}px (deslocamento ${Math.round(pinShiftW)}px, ${atPinW.ses}→${atPinW1.ses} sessões)`);
  console.log(`                    regras 1/2a fora de alcance neste nível (scroll máximo ${atPinW1.max}px < offset da legenda ${(atPinW1.cap + atPinW1.st)}px; categoria ${atPinW1.cat}px <= ${atPinW1.vh}px): ${reachW}`);
  rmSync(path.join(box, 'proj', 'pasta_3'), { recursive: true, force: true });
  rmSync(CHEIA, { recursive: true, force: true });
  for (const d of [PIN_FROM, PIN_TO, path.join(box, 'proj', 'pasta_0')]) {
    rmSync(d, { recursive: true, force: true });
    rmSync(path.join(box, 'sessions',
      '--' + d.replace(/^[\\/]+/, '').replace(/[\\/ :]/g, '-') + '--'), { recursive: true, force: true });
  }
  for (let i = 0; i < 12; i++) rmSync(path.join(box, 'proj', 'pasta_' + i), { recursive: true, force: true });
  await ev(`closeSidebar(false); 1`); await sleep(250);
  console.log("  flags      : " + Object.entries({ wideTier: s0.wide, defaultOpen, pressLanded, collapsed, remembered, langOk, backOk, awayNoHide, drawerOk, cssDoor, crossedBack, rollOutOk, rollInOk, onceOk, alignOk, rule1Ok, pinOk, redrawOk, stackOk, pressOk, fillOk, editOk, widePinOk, reachW }).map(([k, v]) => k + '=' + v).join(' '));
  console.log(`  ${collapsed && remembered && langOk && backOk && awayNoHide && drawerOk && cssDoor && crossedBack && s0.wide && defaultOpen && pressLanded && rollOutOk && rollInOk && onceOk && alignOk && rule1Ok && pinOk && redrawOk && stackOk && pressOk && fillOk && editOk && widePinOk && reachW ? "OK — one sidebar button, two tiers: the wide window collapses the panel WITH A ROLL (the panel slides, the chat re-lays out once per direction and takes its FINAL width at the START of either roll, remembered, plate extents re-measured, the composer follows), the button always names the verb it will do, and the phone keeps its drawer, and a folder change lands on the «Diretório atual» caption: back to the top edge when it is above it, to the top edge when the new list does not fit under it, and otherwise PINED to the exact screen pixel it had (the painted box decides «fits», not rows x row-height, so the wide tier pins a 20-folder list too) while a redraw of the same folder leaves the scroll alone, and the current folder is a BUTTON line (the hand, never a caret; its tooltip says the path and the verb) that opens its own editor — the star steps out while you type, the line does not grow, and Esc / a press outside / navigating put the label back" : "PROBLEM — see the flags above"}`);
}

if (want("groups")) {
  // The sidebar's two big groups (Sessões / Opções), open by default and remembered per
  // group. What is guarded is the shape the user asked for AND the two ways it can rot: the
  // state drifting from what an AT announces (so everything hangs off aria-expanded), and a
  // collapsed group that silently removes controls from the page (so the renderers must keep
  // working while the body is hidden, and reopening must give them back).
  const gProbe = `(() => {
    const R = (e) => { const b = e.getBoundingClientRect();
      return { t: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) }; };
    const idsIn = (sec) => ['activeInfo', 'sessionList', 'dirList', 'pathInput', 'modelSel', 'enterMode']
      .filter((i) => sec.querySelector('#' + i));
    // language-independent: which control lives in each section, in DOM order
    const order = [...document.querySelectorAll('#grpSessionsBody > section')].map(idsIn);
    const optOrder = [...document.querySelectorAll('#grpOptionsBody > section')].map(idsIn);
    const head = (id) => { const h = document.getElementById(id + 'Head');
      const cs = getComputedStyle(h), d = getComputedStyle(h.querySelector('.gdisc'));
      return { exp: h.getAttribute('aria-expanded'), box: R(h), minH: cs.minHeight,
               ctrl: h.getAttribute('aria-controls'), title: h.title,
               words: (h.querySelector('span') || {}).textContent,
               disc: { t: parseFloat(d.borderTopWidth), r: parseFloat(d.borderRightWidth),
                       b: parseFloat(d.borderBottomWidth), l: parseFloat(d.borderLeftWidth),
                       w: d.width, h: d.height, bw: d.borderWidth } }; };
    const body = (id) => { const el = document.getElementById(id + 'Body'); const cs = getComputedStyle(el);
      return { disp: cs.display, secs: el.querySelectorAll(':scope > section').length,
               inDom: !!el.querySelector('#sessionList'),
               roll: el.classList.contains('rolling'), inline: el.style.height,
               ovf: cs.overflow, oh: el.offsetHeight, sh: el.scrollHeight,
               dl: (document.getElementById('dirList') || {}).scrollTop }; };
    const rollClean = [...document.querySelectorAll('.gbody')]
      .filter((e) => e.classList.contains('rolling') || e.style.height !== '').length;
    const pi = document.getElementById('pathInput');
    // the renderers must keep painting while a group is shut (a hidden body is not a dead
    // one: the next directory change would otherwise arrive into nothing)
    LAST_SESSIONS = { cwd: '/', sessions: [
      { path: 'a.jsonl', name: 'uma sessao', mtime: Date.now() / 1000, size: 2048 } ] };
    renderSessions();
    const rows = document.querySelectorAll('#sessionList .entry').length;
    const cnt = (document.getElementById('sessCount').textContent || '').trim();
    return {
      wide: window.matchMedia('(min-width: 761px)').matches,
      rollClean,
      coarse: window.matchMedia('(hover: none)').matches,
      order, optOrder,
      s: head('grpSessions'), o: head('grpOptions'),
      sb: body('grpSessions'), ob: body('grpOptions'),
      stored: { s: localStorage.getItem('webpi:secSessions'), o: localStorage.getItem('webpi:secOptions') },
      rows, cnt, lang: document.getElementById('langSel').value,
      piName: pi.getAttribute('aria-label'), piTitle: pi.title,
      scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
    };
  })()`;
  // ▾ when open (one 7px top edge, 4px shoulders), ▸ when shut (one 7px left edge)
  const isDown = (d) => !!d && d.t === 7 && d.b === 0 && d.l === 4 && d.r === 4;
  const isRight = (d) => !!d && d.l === 7 && d.r === 0 && d.t === 4 && d.b === 4;
  // 700ms of settle: a tall body's roll is longer than SLIDE_MS now (the duration scales with
  // the visible distance), and an act that measures before it lands reads a mid-roll body as a
  // group that never collapsed (that is exactly what a 250ms wait did)
  const pressHead = async (id, waitMs = 1200) => {
    const p = await ev(`(() => { const b = document.getElementById('${id}Head').getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
    await sleep(waitMs);
  };
  // a clean default: nothing stored, a fresh load — because «open by default» is only proved
  // by a load, not by a toggle back
  const wasLang = await ev(`document.getElementById('langSel').value`) || 'en';
  await ev(`(() => { localStorage.removeItem('webpi:secSessions');
    localStorage.removeItem('webpi:secOptions');
    const s = document.getElementById('langSel'); s.value = 'en'; s.dispatchEvent(new Event('change'));
    return 1; })()`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await ev(`location.reload()`);
  await sleep(900);
  if (!(await pageReady("groups"))) console.log("  PROBLEM — the page never came back after the reload");
  await sleep(400);
  const g0 = await ev(gProbe) || {};
  console.log(`  ordem      : Sessões ${(g0.order || []).map((x) => x.join('+')).join(' → ')} | Opções ${(g0.optOrder || []).map((x) => x.join('+')).join(' → ')}`);
  console.log(`  aberto     : Sessões aria ${g0.s && g0.s.exp} corpo ${g0.sb && g0.sb.disp} (${g0.sb && g0.sb.secs} seções) · Opções aria ${g0.o && g0.o.exp} corpo ${g0.ob && g0.ob.disp}; chevrons ▾=${isDown(g0.s && g0.s.disc)} ▾=${isDown(g0.o && g0.o.disc)} ${JSON.stringify(g0.s && g0.s.disc)}; cabecalho ${g0.s && g0.s.box.h}px (min-height ${g0.s && g0.s.minH}); guardado ${JSON.stringify(g0.stored)}; caminho ${JSON.stringify(g0.piName)}/${JSON.stringify(g0.piTitle)}`);
  // collapse ONE group with a real pointer press
  await pressHead('grpSessions');
  const g1 = await ev(gProbe) || {};
  console.log(`  colapsado  : Sessões aria ${g1.s && g1.s.exp} corpo ${g1.sb && g1.sb.disp}, chevron ▸=${isRight(g1.s && g1.s.disc)} ▾=${isDown(g1.o && g1.o.disc)}; Opções intacto aria ${g1.o && g1.o.exp} corpo ${g1.ob && g1.ob.disp}; guardado ${JSON.stringify(g1.stored)}; cabecalho ${g1.s && g1.s.box.h}px; hscroll ${g1.scrollW}/${g1.innerW}`);
  // the renderers still paint into the hidden body, and the header is still a NAMED button
  const paintOk = g1.rows >= 1 && (g1.cnt || '').includes('(1)') && g1.sb.inDom === true
    && g1.s.ctrl === 'grpSessionsBody' && /Show|Mostrar/i.test(g1.s.title || '');
  console.log(`  pintado    : linhas de sessao ${g1.rows}, contagem ${JSON.stringify(g1.cnt)}, lista no DOM ${g1.sb && g1.sb.inDom}, aria-controls ${JSON.stringify(g1.s && g1.s.ctrl)}, tooltip ${JSON.stringify(g1.s && g1.s.title)} (queria 1/(1)/true/true/tooltip)`);
  // ---- the ROLL (asked 2025-11-25: «não dá para animar? fica tão 2010 sem animação») ----
  // Probed MID-FLIGHT on purpose (the nav-fade lesson): a height read after the press has
  // settled cannot tell an animation from an instant change, so «it animates» would otherwise
  // be an unverifiable claim. And the delay lives INSIDE the page: the probe itself does layout
  // reads plus a renderSessions(), so sampling 90ms after the press from the harness measured a
  // roll that had already finished (it read a shut group and called the collapse instant).
  // What is measured:
  //  * the box is still DISPLAYED and CLIPPED while it rolls and its height is strictly between
  //    the two ends — that in-between is the animation, nothing else produces it;
  //  * aria-expanded and the chevron already moved at the press, not when the roll ends;
  //  * the directory list keeps its own scrollTop while the box moves (only the box moves);
  //  * the roll ENDS by handing the height back to CSS: no inline height, no .rolling, and an
  //    open group still grows when content is added (a box pinned to a measured pixel would
  //    not — the quiet bug every height animation of a live region brings);
  //  * with the OS asking for reduced motion there is no roll at all;
  //  * neither a load nor a language swap ever rolls anything (rollClean).
  const probeAt = (ms) => ev(`new Promise((res) => setTimeout(() => res(${gProbe}), ${ms}))`);
  const setGroupTo = async (id, want) => {
    const now = await ev(`document.getElementById('${id}Head').getAttribute('aria-expanded')`);
    if ((now === 'true') !== want) await pressHead(id, 1200);  // outlast the roll of a tall body
  };
  await setGroupTo('grpSessions', true);
  // the park must be a REAL scroll: the sandbox's directory list is short, so the probe lends
  // it height (the pad is removed at the end of the act) — a scroller that cannot scroll
  // proves nothing about nothing being re-scrolled. The natural height is read AFTER the pad,
  // of course: the box being measured is the one the pad is inside.
  const parked = await ev(`(() => { const dl = document.getElementById('dirList');
    const pad = document.createElement('div'); pad.id = 'gScrollPad';
    pad.style.cssText = 'height:400px'; dl.appendChild(pad);
    dl.scrollTop = 30;
    return { top: dl.scrollTop, max: dl.scrollHeight - dl.clientHeight }; })()`);
  const natOpen = await ev(`document.getElementById('grpSessionsBody').offsetHeight`);
  await pressHead('grpSessions', 0);                   // collapse; the probe owns the delay
  const rMid = await probeAt(90) || {};
  await sleep(800);          // a tall body rolls longer than SLIDE_MS (speed, not tempo)
  const rShut = await ev(gProbe) || {};
  await pressHead('grpSessions', 0);                   // open again, same sampling
  const rUp = await probeAt(90) || {};
  await sleep(800);
  const rOpen = await ev(gProbe) || {};
  const grow = await ev(`(() => { const b = document.getElementById('grpSessionsBody');
    const before = b.offsetHeight; const d = document.createElement('div');
    d.style.cssText = 'height:60px'; b.appendChild(d);
    const grew = b.offsetHeight - before; d.remove();
    return { before, grew, box: 60 }; })()`) || {};
  console.log(`  rolar      : fechar a meio ${rMid.sb && rMid.sb.oh}px (natural ${natOpen}) display ${rMid.sb && rMid.sb.disp} clip ${rMid.sb && rMid.sb.ovf} rolling ${rMid.sb && rMid.sb.roll} aria ${rMid.s && rMid.s.exp} ▸=${isRight(rMid.s && rMid.s.disc)} lista em ${rMid.sb && rMid.sb.dl}px; fechada ${rShut.sb && rShut.sb.disp}/${JSON.stringify(rShut.sb && rShut.sb.inline)}/rolling ${rShut.sb && rShut.sb.roll}; abrir a meio ${rUp.sb && rUp.sb.oh}px rolling ${rUp.sb && rUp.sb.roll}; aberta ${rOpen.sb && rOpen.sb.oh}px inline ${JSON.stringify(rOpen.sb && rOpen.sb.inline)}; conteudo novo +${grow.grew}px (caixa ${grow.box}px); scroll da lista ${parked.top}/${parked.max}px -> ${rMid.sb && rMid.sb.dl} durante, ${rOpen.sb && rOpen.sb.dl} reaberta`);
  // the OS asking for reduced motion: no roll at all, the box is shut the same frame
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(250);
  await pressHead('grpSessions', 0);                   // it is open here (the grow act left it open)
  const rRM = await probeAt(60) || {};
  await cdp("Emulation.setEmulatedMedia", { features: [] });
  await sleep(250);
  console.log(`  sem motion : 60ms depois do toque -> display ${rRM.sb && rRM.sb.disp} altura ${rRM.sb && rRM.sb.oh} rolling ${rRM.sb && rRM.sb.roll}`);
  await ev(`(() => { const p = document.getElementById('gScrollPad'); if (p) p.remove(); return 1; })()`);
  // the group is shut again here, which is the state the reload act below expects
  // remembered across a reload (Options untouched, still open)
  await ev(`location.reload()`);
  await sleep(900);
  if (!(await pageReady("groups2"))) console.log("  PROBLEM — the page never came back after the reload");
  await sleep(400);
  const g2 = await ev(gProbe) || {};
  console.log(`  reload     : Sessões aria ${g2.s && g2.s.exp} corpo ${g2.sb && g2.sb.disp} ▸=${isRight(g2.s && g2.s.disc)}; Opções aria ${g2.o && g2.o.exp} corpo ${g2.ob && g2.ob.disp}; guardado ${JSON.stringify(g2.stored)}`);
  // language swap with one group shut: the words AND the state-dependent tooltip follow the
  // language, the state itself does not move
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'pt'; s.dispatchEvent(new Event('change')); return 1; })()`);
  await sleep(400);
  const g3 = await ev(gProbe) || {};
  const langOk = g3.s.words === 'Sessões' && g3.o.words === 'Opções'
    && g3.s.exp === 'false' && g3.sb.disp === 'none'
    && /Esconder Opções/.test(g3.o.title || '') && /Mostrar Sessões/.test(g3.s.title || '')
    && g3.piTitle === 'Caminho do diretório';
  console.log(`  idioma     : ${JSON.stringify(g0.s.words)}/${JSON.stringify(g0.o.words)} → ${JSON.stringify(g3.s.words)}/${JSON.stringify(g3.o.words)}; tooltips ${JSON.stringify(g3.s.title)} e ${JSON.stringify(g3.o.title)}; campo ${JSON.stringify(g3.piTitle)}; estado continua ${g3.s.exp}/${g3.sb.disp}`);
  // the two groups remember SEPARATELY: open one, shut the other, reload, both as left
  await pressHead('grpSessions');      // back open
  await pressHead('grpOptions');      // shut
  const g4 = await ev(gProbe) || {};
  const indepOk = g4.s.exp === 'true' && g4.sb.disp !== 'none' && g4.o.exp === 'false'
    && g4.ob.disp === 'none' && g4.stored.s === 'open' && g4.stored.o === 'shut';
  console.log(`  separados  : Sessões ${g4.s.exp}/${g4.sb.disp} (${JSON.stringify(g4.stored.s)}) · Opções ${g4.o.exp}/${g4.ob.disp} (${JSON.stringify(g4.stored.o)})`);
  // the phone tier honours what was stored (a group the user collapsed stays collapsed in the
  // drawer) and a tap inside the drawer re-opens it
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 3, mobile: true });
  await sleep(400);
  const p0 = await ev(gProbe) || {};
  await ev(`(() => { openSidebar(true); return 1; })()`);
  await sleep(500);
  const tapP = await ev(`(() => { const b = document.getElementById('grpOptionsHead').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: tapP.x, y: tapP.y }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(1300);
  const p1 = await ev(gProbe) || {};
  const phoneOk = p0.o.exp === 'false' && p0.ob.disp === 'none' && p0.s.exp === 'true'
    && p1.o.exp === 'true' && p1.ob.disp !== 'none' && p1.scrollW <= p1.innerW + 1 && p1.o.box.h >= 44;
  console.log(`  telefone   : gaveta aberta com Opções ${p0.o.exp}/${p0.ob.disp} e Sessões ${p0.s.exp}/${p0.sb.disp}; um toque no cabecalho → ${p1.o.exp}/${p1.ob.disp}; cabecalho ${p1.o.box.h}px (gaveta: min-height ${p1.o.minH}); hscroll ${p1.scrollW}/${p1.innerW}`);
  await ev(`(() => { closeSidebar(false); const s = document.getElementById('langSel');
    if (s.value !== '${wasLang}') { s.value = '${wasLang}'; s.dispatchEvent(new Event('change')); }
    localStorage.removeItem('webpi:secSessions'); localStorage.removeItem('webpi:secOptions');
    applyGroups(); return 1; })()`);
  await sleep(250);
  // the token exists with BOTH values (this harness reports hover:none everywhere, so a
  // media-only assertion would be a claim about the harness, not about the app)
  // ---- the roll must be VISIBLE where the reader looks (reported 2025-11-25: «Sessões não
  // está a animar a abrir, só a fechar. O resto funciona») ----
  // The first version of this guard measured only the BOX, and the box did roll in every state
  // I could build — so the report and the green scenario disagreed until the frames said what the
  // eye gets: a group body grows DOWNWARD from its header, so the top section lands at its
  // resting place in ONE frame (its edge went 0 -> 97px in 16ms and sat there for 200ms) and the
  // moving edge is at the bottom of the body — which, when the body is taller than the sidebar's
  // window, is off screen. Closing looks fine because the clip climbs THROUGH the lines the
  // reader is looking at. So the shape matters (15 sessions + a long dir list, like a real
  // project) and the measured fact is the first section's own edge, not the box height.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 640, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await ev(`(() => { const rows = [];
      for (let i = 0; i < 15; i++) rows.push({ path: 's' + i + '.jsonl', name: 'sessao numero ' + i,
                                               mtime: Date.now() / 1000, size: 4096 });
      LAST_SESSIONS = { cwd: '/', sessions: rows }; renderSessions();
      const dl = document.getElementById('dirList');
      for (let i = 0; i < 12; i++) { const d = document.createElement('div');
        d.className = 'entry'; d.textContent = 'pasta ' + i; dl.appendChild(d); }
      document.getElementById('modelSection').style.display = '';   // pi running
      return 1; })()`);
  // frames sampled INSIDE the page: height of the box, the top edge of its first section, and
  // whether a roll owns the box on that frame
  const srcTxt = readFileSync(path.join(ROOT, "static", "app.js"), "utf8");
  const gCap = /GROUP_MAX_PX_PER_FRAME = (\d+)/.exec(srcTxt);
  const gMax = /GROUP_ROLL_MAX_MS = (\d+)/.exec(srcTxt);
  const gFloor = /const GROUP_ROLL_MIN_MS = (\d+)/.exec(srcTxt);
  const DUR_MIN = gFloor ? Number(gFloor[1]) - 40 : 80;    // the floor the app itself applies
  const GROUP_PEAK_MAX = gCap ? Math.round(Number(gCap[1]) * 1.35) : 0;   // rAF gaps jitter a bit
  const DUR_MAX = gMax ? Number(gMax[1]) + 80 : 0;
  console.log(`  px/frame: teto declarado ${gCap && gCap[1]} | a guarda tolere ${GROUP_PEAK_MAX} | duracao maxima ${gMax && gMax[1]}ms`);
  const FRAMES = (id) => `new Promise((res) => { const b = document.getElementById('${id}Body');
    const s0 = b.querySelector('section');
    const t0 = performance.now(); const out = [];
    const tick = () => { out.push({ ms: Math.round(performance.now() - t0), h: b.offsetHeight,
                                    w: document.getElementById('sidebar').clientHeight,
                                    t: Math.round(s0.getBoundingClientRect().top),
                                    // the animation's own last keyframe: the height it is
                                    // driving towards, read from the effect, not sampled
                                    kH: (() => { const an = b.getAnimations(); if (!an.length) return null;
                                      const kf = an[an.length - 1].effect.getKeyframes();
                                      const v = kf[kf.length - 1].height;
                                      return v === undefined ? null : Math.round(parseFloat(v)); })(),
                                    na: b.getAnimations().length,
                                    r: b.classList.contains('rolling') ? 1 : 0 });
      if (performance.now() - t0 < 1500) requestAnimationFrame(tick); else res(out); };
    requestAnimationFrame(tick); })`;
  const flipTo = async (id, want) => {
    const now = await ev(`document.getElementById('${id}Head').getAttribute('aria-expanded')`);
    if ((now === 'true') !== want) {
      await ev(`document.getElementById('${id}Head').scrollIntoView({ block: 'nearest' })`);
      await pressHead(id, 1200);  // outlast the roll of a tall body
    }
  };
  const traceRoll = async (id, wantOpen, label) => {
    // put the group in the OPPOSITE state first, or the press closes what the label says it
    // opens and the verdict measures the wrong direction
    await flipTo(id, !wantOpen);
    // the header must be VISIBLE before the press: getBoundingClientRect of a header below the
    // aside's fold is a point in the chat, and the press lands on nothing (a first version of
    // this printed a constant height and called a working roll broken)
    const before = await ev(`(() => { const h = document.getElementById('${id}Head');
      h.scrollIntoView({ block: 'nearest' });
      const r = h.getBoundingClientRect(), a = document.getElementById('sidebar').getBoundingClientRect();
      return { top: Math.round(document.getElementById('${id}Body').querySelector('section').getBoundingClientRect().top),
               h: document.getElementById('${id}Body').offsetHeight,
               inView: r.top >= a.top - 1 && r.bottom <= a.bottom + 1 }; })()`);
    await sleep(150);
    const tf = ev(FRAMES(id)); await sleep(30);
    await pressHead(id, 0);
    const fr = await tf;
    await sleep(900);          // the frames run 900ms; the settle check comes after them
    const roll = fr.filter((f) => f.r);
    // how long the roll OWNED the box, from the page's own clock: this is a speed claim, so the
    // app's own number is not trusted here
    const dur = roll.length > 2 ? roll[roll.length - 1].ms - roll[1].ms : 0;
    const rest = await ev(`(() => { const b = document.getElementById('${id}Body');
      return { top: Math.round(b.querySelector('section').getBoundingClientRect().top),
               tf: getComputedStyle(b).transform, roll: b.classList.contains('rolling'),
               h: b.offsetHeight, anims: b.getAnimations().length }; })()`);
    // the user's own metric: how many pixels of the clip the reader is handed PER FRAME — and
    // only while the edge is INSIDE the sidebar's window, because the part of the travel under
    // the fold is allowed to be fast (that is the fix, not a bug). A front-loaded easing used to
    // hand over most of the distance in the first frames, which is where the eye is.
    const inWin = [], outWin = [];
    for (let i = 1; i < roll.length; i++) {
      const dt = roll[i].ms - roll[i - 1].ms;
      if (dt <= 0) continue;
      const sp = Math.abs(roll[i].h - roll[i - 1].h) / dt * 16.67;
      (Math.max(roll[i].h, roll[i - 1].h) <= roll[i].w ? inWin : outWin).push(sp);
    }
    const peak = inWin.length ? Math.round(Math.max(...inWin)) : 0;
    const peakOff = outWin.length ? Math.round(Math.max(...outWin)) : 0;
    // and the other half of the fix: when the body is TALLER than the window, the part under the
    // fold must not be paid the same rate (that is what moves the deceleration out of view). The
    // floor is 1.25x, not 2x: an invisible slice of ~100px is only a frame or two of travel, and
    // rAF samples landing inside it dilute the measured rate (measured 54 against a declared
    // 90px/frame) — the claim is "strictly faster", not "twice as fast".
    const taller = roll.length ? Math.max(...roll.map((f) => f.h)) > (roll[0].w || 0) : false;
    const tailFast = !taller || peakOff >= Math.round(peak * 1.25);
    const travel = roll.length > 2 ? Math.abs(roll[roll.length - 1].t - roll[1].t) : 0;
    const dir = roll.length > 2 ? Math.sign(roll[roll.length - 1].t - roll[1].t) : 0;
    const mono = roll.slice(1).every((f, i) => f.t === roll[i].t || Math.sign(f.t - roll[i].t) === dir);
    const grows = roll.length > 2 && (wantOpen
      ? roll[roll.length - 1].h > roll[1].h + 20 : roll[roll.length - 1].h < roll[1].h - 20);
    // The handoff must be SILENT: the height the ANIMATION says it will reach, and the height
    // CSS gives afterwards, are the same box (1 px of slack for rounding) — and nothing pins
    // it: no .rolling, no transform, no animation left holding it. This replaced «|settled
    // edge − last SAMPLED edge| <= 1 px», which was a phase-sensitive instant: when the body
    // is taller than the window the tail slice runs at 3x, so an rAF sample legitimately lands
    // one slice short of the end (measured 2026-11-27: last sample 623px while the keyframe and
    // the settled box were both 768px — the app never snapped, the sampler did; that term went
    // red alone for the first time the day a caption was added above the folder list and this
    // body grew ~50px). The edge pair is printed in the object, so a drift stays visible
    // without being charged to the app.
    const lastFrame = roll.length ? roll[roll.length - 1].t : before.top;
    const keyH = roll.length ? (roll[roll.length - 1].kH ?? null) : null;
    const handoffSilent = keyH !== null && Math.abs(rest.h - keyH) <= 1;
    const o = { inView: before.inView, travel, mono, grows, dur, peak, peakOff, taller, tailFast, restH: rest.h, restTop: rest.top, beforeTop: before.top, restTf: rest.tf, restRoll: rest.roll, keyH, handoffSilent, edgePair: [rest.top, lastFrame], anims: rest.anims };
    console.log(`  visivel ${label}: caixa ${roll.map((f) => f.h).join(' ')} | topo da 1a secao ${roll.map((f) => f.t).join(' ')} (percorre ${travel}px, monotono ${mono}, durou ${dur}ms, pico na janela ${peak}px/frame, fora ${peakOff}; a animação acaba em ${keyH}px, a caixa estabilizada tem ${rest.h}px; topo estabilizado ${rest.top} vs última amostra ${lastFrame}) | ${JSON.stringify(o)}`);
    return { label, wantOpen, inView: before.inView, restTop: rest.top, beforeTop: before.top,
             travel, mono, grows, dur, peak, peakOff, taller, tailFast, restTf: rest.tf, restRoll: rest.roll, keyH, handoffSilent, restH: rest.h,
             // A shut body has no edge to compare (a hidden rect is 0), so its claim is the box.
             ok: before.inView && travel >= 6 && mono && grows
                 && (wantOpen ? rest.h > 200 : rest.h === 0)
                 && handoffSilent
                 && dur >= DUR_MIN && dur <= DUR_MAX && peak <= GROUP_PEAK_MAX && tailFast
                 && restTfOk(rest) && !rest.roll && rest.anims === 0 };
  };
  // the shift must be GONE when the roll is over: a pinned translateY would sit the whole group
  // 10px out of place until something else repainted it
  const restTfOk = (rest) => rest.tf === 'none' || rest.tf === 'matrix(1, 0, 0, 1, 0, 0)';
  const trA = await traceRoll('grpSessions', true, ' Sessoes abrir');
  const trB = await traceRoll('grpSessions', false, ' Sessoes fechar');
  const trC = await traceRoll('grpOptions', true, ' Opcoes   abrir');
  // THE HANDOVER — press to open, then press again WHILE that roll is still running. Nothing
  // above touches this gesture: proven by mutation on 2026-11-23, deleting the roll's `cancel`
  // left every flag below green, because the suite measures a roll's speed and its resting
  // state and never a mid-flight reversal. What the handover owns is an identity claim, so it
  // is measured as one: (1) at most ONE animation may own the box at any frame — a new roll
  // cancels the one in flight, which is what lets it start from the height the eye is already
  // at; (2) when it is over, the box is landed by the NEWEST roll and nothing is left running.
  const HANDOVER = (id) => `new Promise((res) => { const b = document.getElementById('${id}Body');
    const t0 = performance.now(); const out = [];
    const tick = () => { out.push({ ms: Math.round(performance.now() - t0), h: b.offsetHeight,
                                    a: b.getAnimations().length,
                                    r: b.classList.contains('rolling') ? 1 : 0 });
      if (performance.now() - t0 < 900) requestAnimationFrame(tick); else res(out); };
    requestAnimationFrame(tick); })`;
  await flipTo('grpSessions', false);
  const th = ev(HANDOVER('grpSessions'));
  await ev(`document.getElementById('grpSessionsHead').scrollIntoView({ block: 'nearest' });`);
  await sleep(30);
  await pressHead('grpSessions', 0);            // open: the roll starts
  await sleep(70);                              // while it is still running (the roll is >= 120ms)
  await pressHead('grpSessions', 0);            // the reversal, mid-flight
  const frH = (await th).filter((f) => f.r);
  await sleep(900);                             // outlive both rolls before the landing check
  const land = await ev(`(() => { const b = document.getElementById('grpSessionsBody');
    return { h: b.offsetHeight, roll: b.classList.contains('rolling'), inline: b.style.height,
             anims: b.getAnimations().length,
             exp: document.getElementById('grpSessionsHead').getAttribute('aria-expanded') }; })()`);
  const maxAnims = frH.length ? Math.max(...frH.map((f) => f.a)) : 0;
  // the box was reversed while it had real height: if the reversal had snapped, the sampled
  // series would jump to 0 or to the natural height — the series is printed, and the height at
  // the frame after the second press is asserted to be a CONTINUATION, not a new start.
  const flipFrame = frH.find((f) => f.ms >= 100);
  const handoverOk = frH.length > 4 && maxAnims <= 1 && !!flipFrame && flipFrame.h > 4
    && land.anims === 0 && land.roll === false && land.inline === '' && land.exp === 'false'
    && land.h === 0;
  console.log(`  handover   : ${(frH.map((f) => f.h + 'px/' + f.a + 'a')).join(' ')}  →  `
    + 'max animações simultâneas ' + maxAnims + ' (queria 1) · invertida em '
    + (flipFrame ? flipFrame.h + 'px' : 'n/a')
    + ' · aterrou h=' + land.h + ' inline=' + JSON.stringify(land.inline)
    + ' rolling=' + land.roll + ' anims=' + land.anims + ' aria=' + land.exp);
  // the SPEED claim, measured: a taller body must roll LONGER (the same px/ms), never in the same
  // milliseconds as a short one — that is the whole difference between «same tempo» and «same
  // speed», and it is what was felt as «ao dobro da velocidade»
  // a taller body must roll LONGER, but the margin is RELATIVE, not a fixed 60ms: at 60px/frame a
  // 703px body wants ~10 frames and a 426px one ~7, so an absolute 60ms gap is larger than the
  // whole distance difference and the check would be red for reasons that have nothing to do with
  // the promise. The ratio keeps "duration follows the distance" and the old flat-tempo mutation
  // still fails it (167ms vs 166ms -> ratio 1.0).
  const speedOk = trA.dur >= trC.dur * 1.2 && trA.dur >= trC.dur + 30;
  // the real page repaints while it rolls (SSE + status polls); that must not eat the motion
  await flipTo('grpSessions', false);  const tpS = ev(FRAMES('grpSessions'));
  await ev(`document.getElementById('grpSessionsHead').scrollIntoView({ block: 'nearest' });`);
  await sleep(30);
  await pressHead('grpSessions', 0);
  for (let i = 0; i < 6; i++) { await ev(`renderSessions(); refreshState(); browse(currentDir);`); await sleep(50); }
  const frS = (await tpS).filter((f) => f.r);
  const travelS = frS.length > 2 ? Math.abs(frS[frS.length - 1].t - frS[1].t) : 0;
  console.log(`  visivel com repaints: topo ${frS.map((f) => f.t).join(' ')} (percorre ${travelS}px, durou ${frS[frS.length - 1].ms - frS[1].ms}ms)`);
  // and the phone tier, inside the drawer
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 3, mobile: true });
  await ev(`openSidebar(true)`); await sleep(400);
  const trD = await traceRoll('grpSessions', true, ' Sessoes abrir na gaveta');
  await ev(`(() => { closeSidebar(false); const s = document.getElementById('langSel');
    if (s.value !== '${wasLang}') { s.value = '${wasLang}'; s.dispatchEvent(new Event('change')); }
    localStorage.removeItem('webpi:secSessions'); localStorage.removeItem('webpi:secOptions');
    applyGroups(); return 1; })()`);
  await sleep(250);
  const motionOk = trA.ok && trB.ok && trC.ok && trD.ok && travelS >= 6 && speedOk && handoverOk
    && GROUP_PEAK_MAX > 0 && trA.peak <= GROUP_PEAK_MAX && trC.peak <= GROUP_PEAK_MAX
    && trA.taller && trA.tailFast;
  // the verdict is a long conjunction, so it prints its terms (a bare motionOk=false says
  // nothing about which claim moved)
  console.log(`  motionOk por partes    : okA=${trA.ok} okB=${trB.ok} okC=${trC.ok} okD=${trD.ok}`
    + ` travelS=${travelS} speedOk=${speedOk} handover=${handoverOk}`
    + ` peakA=${trA.peak}<=${GROUP_PEAK_MAX} peakC=${trC.peak}<=${GROUP_PEAK_MAX}`
    + ` tallerA=${trA.taller} tailFastA=${trA.tailFast} (off=${trA.peakOff} vs ${Math.round(trA.peak * 1.25)})`
    + ` handoffA=${trA.handoffSilent} (keyframe ${trA.keyH}px vs caixa ${trA.restH}px)`);
  console.log(`        objectos crus: A=${JSON.stringify(trA)} B=${JSON.stringify(trB)} C=${JSON.stringify(trC)} D=${JSON.stringify(trD)}`);
  // the token exists with BOTH values (this harness reports hover:none everywhere, so a
  // media-only assertion would be a claim about the harness, not about the app)
  const cssTxt = readFileSync(path.join(ROOT, "static", "app.css"), "utf8");
  const tokOk = cssTxt.includes("--growh: 40px") && cssTxt.includes("--growh: 44px");
  console.log(`  token css  : 40px presente ${cssTxt.includes("--growh: 40px")}, 44px sob hover:none ${cssTxt.includes("--growh: 44px")}`);
  const defaultOk = g0.s.exp === 'true' && g0.o.exp === 'true' && g0.sb.disp !== 'none'
    && g0.ob.disp !== 'none' && g0.stored.s === null && g0.stored.o === null
    && isDown(g0.s.disc) && isDown(g0.o.disc);
  const collapsed = g1.s.exp === 'false' && g1.sb.disp === 'none' && isRight(g1.s.disc) && isDown(g1.o.disc)
    && g1.o.exp === 'true' && g1.ob.disp !== 'none' && g1.stored.s === 'shut' && g1.stored.o === null;
  const remembered = g2.s.exp === 'false' && g2.sb.disp === 'none' && g2.o.exp === 'true'
    && g2.ob.disp !== 'none';
  const orderOk = (g0.order || []).map((x) => x.join('+')).join(',') === 'activeInfo,sessionList,dirList+pathInput'
    && (g0.optOrder || []).map((x) => x.join('+')).join(',') === 'modelSel,enterMode';
  const headerOk = g0.s.box.h >= 40 && g0.o.box.h >= 40 && (g0.coarse ? g0.s.box.h >= 44 : true);
  // the roll itself
  const rollDown = rMid.sb.disp === 'block' && rMid.sb.roll === true && rMid.sb.ovf === 'hidden'
    && rMid.sb.oh > 1 && rMid.sb.oh < natOpen
    && rMid.s.exp === 'false' && isRight(rMid.s.disc)
    && parked.top > 0 && rMid.sb.dl === parked.top;
  const rollUp = rUp.sb.disp === 'block' && rUp.sb.roll === true && rUp.sb.ovf === 'hidden'
    && rUp.sb.oh > 1 && rUp.sb.oh < natOpen && rUp.s.exp === 'true';
  const rollEnds = rShut.sb.disp === 'none' && rShut.sb.roll === false && rShut.sb.inline === ''
    && rOpen.sb.disp === 'block' && rOpen.sb.roll === false && rOpen.sb.inline === ''
    && Math.abs(rOpen.sb.oh - natOpen) <= 2
    // «a lista interior nunca é re-rolada» cobria DURANTE (em `rollDown`) e também depois
    // de a caixa aterrar — mas o *scroll* reaberto só era IMPRESSO: uma mutação que o
    // zera no instante em que o ror acaba (`dl.scrollTop = 0` no `finish`, 2026-11-27) deixou
    // todas as bandeiras verdadeiras. Isto é o dono que faltava.
    && rOpen.sb.dl === parked.top;
  const pinOk = grow.grew >= grow.box;                      // CSS owns the height again
  const rmOk = rRM.sb.disp === 'none' && rRM.sb.oh === 0 && rRM.sb.roll === false;
  const noAnimOk = g2.rollClean === 0 && g3.rollClean === 0;   // a load or a swap never rolls
  console.log("  flags      : " + Object.entries({ wideTier: g0.wide, defaultOk, collapsed, remembered, langOk, indepOk, phoneOk, orderOk, paintOk, headerOk, tokOk, rollDown, rollUp, rollEnds, handoverOk, pinOk, rmOk, noAnimOk, motionOk }).map(([k, v]) => k + '=' + v).join(' '));
  console.log(`  ${defaultOk && collapsed && remembered && langOk && indepOk && phoneOk && orderOk && paintOk && headerOk && tokOk && rollDown && rollUp && rollEnds && handoverOk && pinOk && rmOk && noAnimOk && motionOk ? "OK — two big groups (active session, sessions, directories under one; model/reasoning/interface under the other), open by default, remembered per group, the chevron and the hiding one single source (aria-expanded), they cap the clip at GROUP_MAX_PX_PER_FRAME INSIDE the sidebar's window (measured: a steady GROUP_MAX_PX_PER_FRAME inside the window, in both directions and both tiers; the part under the fold strictly faster) and spend the part of the travel under the fold faster, because paying it the same rate is what hid the deceleration out of view, the inner list is never re-scrolled, reduced motion and a load stay instant, the renderers keep painting into a hidden body, and the phone drawer honours and re-opens them" : "PROBLEM — see the flags above"}`);
}

if (want("bulk")) {
  // The header's «tools / reasoning» glyph: FOUR explicit verbs (never a toggle —
  // the state of a chat is genuinely mixed and a derived label would lie half the
  // time), a count line that matches that mix, and three closing doors (a row, a
  // click outside, Esc). What each flag below defends:
  //  * the glyph is the LAST control before the status (chip · icon · status on the
  //    desktop tier in BOTH chip states; title · icon on the phone, where the chip is away)
  //    and eats the free space, so the right-hand slot is taken — and the glyph must
  //    cost the header nothing (its height and the status box stay byte-identical);
  //  * the menu is clamped INSIDE the window (at 320px a left-anchored menu hangs
  //    off the right edge, a right-anchored one off the left);
  //  * a bulk change is HUMAN INTENT: cards it opened must not be re-closed by the
  //    auto-close observer as they slide out of view — without that hook the feature
  //    reads as «it works for a second, then undoes itself»;
  //  * the reader is not jumped: pinned stays pinned, mid-list the anchor bubble
  //    keeps its place;
  //  * the cap stops a huge session and SAYS so.
  const bflag = [];
  const check = (ok, why) => { if (!ok) bflag.push(why); };
  await ev(`window.__berr = []; window.addEventListener('error', e => { window.__berr.push(e.message + ' @' + e.lineno); });`);
  const seed = `(async () => {
    chat.innerHTML = ''; liveAssistantEl = null; liveText = ''; stickBottom = true;
    for (let i = 0; i < 6; i++) {
      handlePiEvent({ type: 'message_start', partial: false });
      appendLive('resposta ' + i + String.fromCharCode(10));
      const id = 'b' + i;
      handlePiEvent({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command: 'cmd ' + i, timeout: 30 } });
      handlePiEvent({ type: 'tool_execution_update', toolCallId: id, partialResult: 'linha A de ' + i + String.fromCharCode(10) + 'linha B' });
      handlePiEvent({ type: 'tool_execution_end', toolCallId: id, toolName: 'bash', result: { content: [{ type: 'text', text: 'saida ' + i }] }, isError: false });
      handlePiEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'resposta ' + i }] }, toolCallIds: [id] });
    }
    // live reasoning arrives as assistant-message parts (the same three the tail
    // scenario drives), not as bare top-level events
    for (let i = 0; i < 3; i++) {
      const ci = 90 + i;
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: ci } });
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: ci, delta: 'raciocinio ' + i } });
      handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: ci, content: 'raciocinio ' + i } });
      await new Promise(r => setTimeout(r, 20));
    }
    await new Promise(r => setTimeout(r, 500));
    // a mixed, HUMAN-made state: 2 tools closed, 1 reasoning bubble hidden
    for (const el of [...chat.querySelectorAll('.msg.tool')].slice(0, 2)) {
      el.querySelector('summary').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    const th0 = [...chat.querySelectorAll('.msg.thinking')][0];
    if (th0) th0.querySelector('summary').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 800));
    return { tools: chat.querySelectorAll('.msg.tool').length, think: chat.querySelectorAll('.msg.thinking').length };
  })()`;
  const mix = await ev(seed);
  const openOf = (sel) => ev(`(() => { const all = [...chat.querySelectorAll('${sel}')];
    return { n: all.length, open: all.filter(e => e.querySelector('details').open).length }; })()`);
  const t0 = await openOf('.msg.tool'), r0 = await openOf('.msg.thinking');
  console.log(`   seed: ${t0.open}/${t0.n} tools abertas, ${r0.open}/${r0.n} raciocinio, ${mix.tools} cards / ${mix.think} bolhas`);

  const glyphXY = () => ev(`(() => { const b = document.getElementById('bulkBtn').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
  const tapAt = async (p) => {
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(260);
  };
  const tapGlyph = async () => await tapAt(await glyphXY());
  const tapRow = async (re) => {
    // a row exists whether the menu is open or not, and its rect on a CLOSED menu
    // is the unclamped CSS default (x=-80) — a tap there hits nothing and the step
    // silently does nothing. So the open state travels with the row.
    const p = await ev(`(() => { const b = [...document.querySelectorAll('#bulkMenu button')];
      const norm = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const i = b.findIndex(x => ${re}.test(norm(x.textContent)));
      if (i < 0) return null; const q = b[i].getBoundingClientRect();
      // the point is computed from the UNTRANSFORMED box: the menu (class kmenu) slides in
      // from 4px above (translateY(-4px) → none over .13s), and a rect read during that
      // entrance is already 0-4px too high — which parked this tap in the 6px gap above
      // the panel. A tap there is an outside click: the menu closed (so the step looked
      // like it had worked) and the verb never ran — the flake read as «3/6 abertas». The
      // app's entrance motion is by design; the measurement has to subtract it.
      // NB the transform lives on the MENU (an ancestor's transform moves the child's
      // rect too), and getComputedStyle reads the element's OWN transform — so ask the
      // closest .kmenu, never the row.
      const ty = new DOMMatrixReadOnly(getComputedStyle(b[i].closest('.kmenu')).transform).f;
      // the WORDS are the target (a row of this menu starts with an 11px mark, and a
      // tap at left+12 lands on the mark's empty corner — fine in theory, flaky in
      // practice). Whether a tap on the mark itself works is asserted on purpose in
      // its own step below, not by every row tap by accident.
      return { x: Math.round(q.left + 60), y: Math.round(q.top + q.height / 2 - ty), label: b[i].textContent.trim(),
        menuOpen: document.getElementById('bulkMenu').classList.contains('show') }; })()`);
    if (!p) return null;
    // a row of a CLOSED menu sits at the unclamped CSS default and a tap there hits
    // nothing — that used to look like «the verb did not run», so it is now loud here
    if (!p.menuOpen) console.log(`     (tapRow: o menu ESTAVA FECHADO quando o toque partiu — rect ${JSON.stringify(p)})`);
    await tapAt(p);
    // the row's action lives on the click, and on touch the click is generated
    // ~300ms after the finger: a scenario that moves on after 260ms presses the
    // next control BEFORE that click lands, and the menu is still open — the press
    // then closes it (a legitimate close) and the following tap hits a closed menu.
    await sleep(520);
    return p;
  };
  const menuState = () => ev(`(() => {
    const m = document.getElementById('bulkMenu'), b = m.getBoundingClientRect();
    // is the WORD centred in its ROW? the text node of the head, the .lbl of a verb
    const centred = (host) => {
      const t = [...host.childNodes].find(n => n.nodeType === 3 && n.textContent.trim())
             || host.querySelector('.lbl');
      if (!t) return null;
      const r = document.createRange(); r.selectNodeContents(t);
      const lb = r.getBoundingClientRect(), rb = host.getBoundingClientRect();
      return +(((lb.top + lb.height / 2) - (rb.top + rb.height / 2))).toFixed(1);
    };
    const rows = [...m.querySelectorAll('button')].map(x => {
      const rb = x.getBoundingClientRect();
      const d = x.querySelector('.disc');
      return { txt: (x.querySelector('.lbl') || x).textContent.trim(), full: x.textContent.trim(),
        // NB: an SVG element's .className is an SVGAnimatedString, NOT a string — the
        // map has to read the attribute or every check below compares objects
        kids: [...x.children].map(c => c.getAttribute('class') || c.tagName.toLowerCase()),
        disc: d ? d.getAttribute('class') : '',
        fam: (x.querySelector('.ic') || {}).textContent || '',
        h: +rb.height.toFixed(1), off: centred(x),
        // every piece of the row (mark, family glyph, words) must share the row's
        // vertical centre: on a BLOCK row the inline triangle sits on the text
        // BASELINE, which is the same complaint as «the text is not centred» but in
        // the other direction — and Chromium's <button> centres its content by itself,
        // so the label alone can never reveal it
        cents: [...x.children].map(c => { const b = c.getBoundingClientRect();
          return +(((b.top + b.height / 2) - (rb.top + rb.height / 2)).toFixed(1)); }) };
    });
    const head = m.querySelector('.khead');
    return { show: m.classList.contains('show'), rows,
      head: { h: +head.getBoundingClientRect().height.toFixed(1), off: centred(head),
              rowh: getComputedStyle(m).getPropertyValue('--rowh').trim() },
      info: [...m.querySelectorAll('.kinfo')].map(x => x.textContent.trim()),
      l: Math.round(b.left), r: Math.round(b.right), innerW: window.innerWidth,
      open: document.getElementById('bulkBtn').getAttribute('aria-expanded') };
  })()`);

  // --- placement: the header's right-hand group (both chip states), and a header that
  //     is byte-identical without the icon
  let placed = true, costless = true;
  const placeInfo = [];
  for (const w of [1200, 390, 320]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: 640, deviceScaleFactor: 2, mobile: w < 700 });
    // the nav chip is raised by its own gate (guarded by the `nav` scenario); this
    // guard is about ORDER, and an OFF chip would make the desktop assertion degenerate
    // to «glyph between the title and the status» — which the WRONG placement also
    // satisfies (measured: moving the icon back before the chip stayed green until this
    // state was measured too).
    // the chip is raised by its own gate (guarded by the `nav` scenario); this guard is
    // about ORDER and GROUPING, so both states are measured — with the chip off at
    // 1200px the icon used to fall back to the title's side, which no order-only check
    // would ever see.
    const chipStates = w >= 761 ? [true, false] : [false];
    for (const chipOn of chipStates) {
      await ev(`document.getElementById('navBtn').classList.toggle('on', ${chipOn})`);
      await sleep(260);
    const p = await ev(`(() => {
      const g = (e) => { const b = e.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right) }; };
      const box = (sel) => { const b = document.querySelector(sel).getBoundingClientRect();
        return { h: Math.round(b.height), w: Math.round(b.width) }; };
      const nav = document.getElementById('navBtn');
      const shown = getComputedStyle(nav).display !== 'none';
      return { title: g(document.querySelector('h1')), glyph: g(document.getElementById('bulkBtn')),
        status: g(document.getElementById('status')), nav: shown ? g(nav) : null,
        header: box('header'), statusBox: box('#status'), docW: document.documentElement.scrollWidth };
    })()`);
    if (w === 1200) {
      const bx = await ev(`(() => { const b = document.getElementById('bulkBtn'), r = b.getBoundingClientRect(), c = getComputedStyle(b);
        return { h: +r.height.toFixed(2), boxSizing: c.boxSizing, pad: c.padding, border: c.borderTopWidth, lh: c.lineHeight,
                 svgH: getComputedStyle(b.querySelector('svg')).height, hdr: getComputedStyle(document.querySelector('header')).alignItems }; })()`);
      console.log('   caixa do glyph a 1200px:', JSON.stringify(bx));
      console.log('   alturas dos filhos do header:', JSON.stringify(await ev(`[...document.querySelector('header').children].map(e => e.tagName + (e.id ? '#' + e.id : '') + '=' + e.getBoundingClientRect().height + '/' + e.getBoundingClientRect().width).concat(['header=' + document.querySelector('header').getBoundingClientRect().height, ['h1=' + getComputedStyle(document.querySelector('h1')).lineHeight]] )`)));
    }
    // the header's order on desktop is now «este ícone · status»: the nav chip LEFT the
    // flex row (it is centered on the window, guarded by the `nav` scenario), so the icon
    // is the first member of the right-hand group and the chip is only required to stay
    // centred and clear of it. On the phone tier the chip is hidden and the same DOM order
    // lands the glyph right after the title, where the thumb reached it
    const desktop = w >= 761;
    const adj = desktop ? (p.status.l - p.glyph.r) : (p.glyph.l - p.title.r);
    const chipAdj = p.nav ? (p.glyph.l - p.nav.r) : null;
    const chipCentred = p.nav ? Math.abs((p.nav.l + p.nav.r) / 2 - w / 2) <= 1 : true;
    const orderOk = adj === 8 && (chipAdj === null || (chipAdj >= 4 && chipCentred)) &&
      p.glyph.l >= p.title.r && p.glyph.r <= p.status.l;
    if (!orderOk || p.docW > w + 1) placed = false;
    placeInfo.push(`${w}px chip=${chipOn}: glyph ${p.glyph.l}-${p.glyph.r} (titulo ate ${p.title.r}, ` +
      `${p.nav ? 'chip ' + p.nav.l + '-' + p.nav.r + ', ' : ''}status a partir de ${p.status.l}) ` +
      `adjacência ${adj}px, chip→ícone ${chipAdj}px, header ${p.header.h}px, doc ${p.docW}`);
    // the same header with the glyph hidden must measure the same
    const withG = p.header, withS = p.statusBox;
    await ev(`document.getElementById('bulkBtn').style.display = 'none'`);
    await sleep(200);
    const base = await ev(`(() => { const box = (sel) => { const b = document.querySelector(sel).getBoundingClientRect();
      return { h: Math.round(b.height), w: Math.round(b.width) }; };
      return { header: box('header'), statusBox: box('#status') }; })()`);
    await ev(`document.getElementById('bulkBtn').style.display = ''`);
    if (base.header.h !== withG.h || base.statusBox.w !== withS.w) {
      costless = false;
      placeInfo.push(`     CUSTO: header ${base.header.h} -> ${withG.h}px, status ${base.statusBox.w} -> ${withS.w}px`);
    }
    }
  }
  placeInfo.forEach(l => console.log("   " + l));
  check(placed, "o ícone não é o primeiro do grupo à direita do header (a ordem tem de ser ícone · status, com o chip centrado e à distância do ícone, nos DOIS estados do chip, sem cortes nem rolagem horizontal)");
  check(costless, "o glyph novo altera a altura do header ou a caixa do status");

  // --- the glyph's own geometry: the ink (stroke half-width and the round caps
  //     included) must stay inside the svg's box. A tip cut by one pixel is
  //     invisible to node --check, to getComputedStyle and to the eye.
  const ink = await ev(`(() => {
    const svg = document.querySelector('#bulkBtn svg'), vb = svg.viewBox.baseVal;
    const half = parseFloat(getComputedStyle(svg.querySelector('path')).strokeWidth) / 2;
    // sample every path at ~1u steps: the ink box, its centroid (length-weighted)
    // and the clearances between the artwork's parts
    // the back bubble's two ends deliberately end ON the front bubble's border (that
    // is what reads as «behind»), so they are excluded when measuring the daylight
    // between the two strokes: sample the path, then drop the first/last 1.5u.
    const paths = [...svg.querySelectorAll('path')].map(p => {
      const L = p.getTotalLength(), pts = [];
      for (let d = 0; d <= L; d += 1) pts.push(p.getPointAtLength(d));
      return { pts, L, trim: Math.round(Math.min(1.5, L / 4)) };
    });
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, sx = 0, sy = 0, tot = 0;
    for (const p of paths) for (let i = 0; i < p.pts.length - 1; i++) {
      const a = p.pts[i], b = p.pts[i + 1], len = Math.hypot(b.x - a.x, b.y - a.y);
      tot += len; sx += (a.x + b.x) / 2 * len; sy += (a.y + b.y) / 2 * len;
    }
    for (const p of paths) for (const q of p.pts) {
      if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
      if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
    }
    const ink = { l: minX - half, r: maxX + half, t: minY - half, b: maxY + half };
    const boxC = { x: (ink.l + ink.r) / 2, y: (ink.t + ink.b) / 2 };
    const cen = { x: sx / tot, y: sy / tot };
    const near = (A, B, trimA = 0, trimB = 0) => {
      const sel = (i, t) => paths[i].pts.slice(t, paths[i].pts.length - t);
      let m = 1e9;
      for (const a of sel(A, trimA)) for (const b of sel(B, trimB)) { const d = Math.hypot(a.x - b.x, a.y - b.y); if (d < m) m = d; }
      return +m.toFixed(2); };
    return {
      vb: [vb.x, vb.y, vb.width, vb.height], half,
      margens: { esq: +(ink.l - vb.x).toFixed(2), dir: +(vb.x + vb.width - ink.r).toFixed(2),
                 topo: +(ink.t - vb.y).toFixed(2), baixo: +(vb.y + vb.height - ink.b).toFixed(2) },
      descEquil: { x: +(boxC.x - (vb.x + vb.width / 2)).toFixed(2), y: +(boxC.y - (vb.y + vb.height / 2)).toFixed(2) },
      descOptico: { x: +(cen.x - (vb.x + vb.width / 2)).toFixed(2), y: +(cen.y - (vb.y + vb.height / 2)).toFixed(2) },
      claros: { chevronFront: near(2, 1), atrasFront: near(0, 1, paths[0].trim, 0),
                atrasFrontComPontas: near(0, 1) },
      // the mark against the bubble's OWN body edges: an edge is a coordinate that
      // at least 8 samples share (the long sides), which is what the eye centres on —
      // not the ink box of the whole glyph, and not the tail's slants
      marca: (() => {
        const cnt = (pts, key) => { const m = new Map();
          for (const p of pts) { const k = Math.round(p[key] * 4) / 4; m.set(k, (m.get(k) || 0) + 1); }
          return [...m].filter(e => e[1] >= 8).map(e => e[0]).sort((a, b) => a - b); };
        const front = paths[1].pts, mark = paths[2].pts;
        const xs = cnt(front, 'x'), ys = cnt(front, 'y');
        const mk = { l: Math.min(...mark.map(p => p.x)), r: Math.max(...mark.map(p => p.x)),
                     t: Math.min(...mark.map(p => p.y)), b: Math.max(...mark.map(p => p.y)) };
        return { arestasX: [xs[0], xs[xs.length - 1]], arestasY: [ys[0], ys[ys.length - 1]],
                 dx: +(((mk.l + mk.r) / 2) - ((xs[0] + xs[xs.length - 1]) / 2)).toFixed(2),
                 dy: +(((mk.t + mk.b) / 2) - ((ys[0] + ys[ys.length - 1]) / 2)).toFixed(2) };
      })(),
      // the mark is SOLID ink, like the marks the verb rows draw, and its two triangles
      // point the way the menu reads: row 1 is expand (a bubble opens downward → ▾), row 2
      // is collapse (a closed bubble shows a right marker → ▸). Read from the samples: a
      // base is a run of ~5 samples on one coordinate, an apex is a single one.
      paint: (() => {
        const p = svg.querySelectorAll('path')[2], cs = getComputedStyle(p);
        const subs = []; let cur = [];
        const pts = paths[2].pts;
        for (let i = 0; i < pts.length; i++) {
          if (cur.length && Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) > 1.5) { subs.push(cur); cur = []; }
          cur.push(pts[i]);
        }
        if (cur.length) subs.push(cur);
        const ends = (g, key) => { const m = new Map();
          for (const q of g) { const k = Math.round(q[key] * 4) / 4; m.set(k, (m.get(k) || 0) + 1); }
          const ks = [...m.keys()].sort((a, b) => a - b);
          return [m.get(ks[0]), m.get(ks[ks.length - 1])]; };
        const dir = (g) => { const [y0, y1] = ends(g, 'y'), [x0, x1] = ends(g, 'x');
          if (y0 >= 3 && y1 <= 2) return 'down';
          if (x0 >= 3 && x1 <= 2) return 'right';
          if (y1 >= 3 && y0 <= 2) return 'up';
          if (x1 >= 3 && x0 <= 2) return 'left';
          return '?'; };
        return { fill: cs.fill, stroke: cs.stroke, sw: cs.strokeWidth,
                 n: subs.length, dirs: subs.map(dir) };
      })(),
      // THE device-pixel phase rule, as a guard and not as a lecture: with an ODD stroke
      // width (1) a stroke is sharp only if its CENTRE lands at a half-integer — a centre
      // on an integer splits across two device pixels (measured: peak brightness 58% of the
      // ink, which is the reported «desfocado» at 100% on a 1x screen; 1.0 everywhere on the
      // phone). Read from the samples, not from the d string: a run of >=3 samples sharing a
      // coordinate is an axis-aligned edge, and its coordinate must be x.5.
      fase: (() => {
        const want = (n) => Math.abs((Math.abs(n) % 1) - 0.5) < 0.01;
        const bad = [];
        // the phase is (path coordinate − viewBox origin), NOT the path coordinate: the
        // viewBox here starts at x=1.5, so a path x of 3.5 lands at device offset 2.0 and
        // splits across two pixels even though 3.5 «looks» like a half-unit. Measured: the
        // y shift alone took the horizontals to coverage 1.0 and left the verticals at 0.57.
        const ox = vb.x, oy = vb.y;
        for (const i of [0, 1]) {
          const rows = new Map(), cols = new Map();
          for (const p of paths[i].pts) {
            const ky = Math.round((p.y - oy) * 100) / 100, kx = Math.round((p.x - ox) * 100) / 100;
            rows.set(ky, (rows.get(ky) || 0) + 1); cols.set(kx, (cols.get(kx) || 0) + 1);
          }
          for (const [k, n] of rows) if (n >= 3 && !want(k)) bad.push(['h', k, n]);
          for (const [k, n] of cols) if (n >= 3 && !want(k)) bad.push(['v', k, n]);
        }
        return { declared: svg.getAttribute('stroke-width'),
                 // parseFloat, not Number: the computed value is "1px" and Number("1px") is
                 // NaN, which made this very guard red while the artwork was correct
                 computed: parseFloat(getComputedStyle(svg.querySelector('path')).strokeWidth),
                 bad: bad.slice(0, 6), n: bad.length };
      })(),
    };
  })()`);
  console.log(`   glyph: viewBox ${ink.vb.join(' ')} | margens ${JSON.stringify(ink.margens)}`);
  console.log(`        caixa da tinta centrada na caixa do svg por (${ink.descEquil.x}, ${ink.descEquil.y}) | ` +
              `centro optico (comprimento) a (${ink.descOptico.x}, ${ink.descOptico.y}) do centro — para duas ` +
              `retangulos aninhados o centro optico e dominado pela aresta longa de tras, por isso NAO e a mira`);
  console.log(`        claros (tinta a tinta): marca->borda frontal ${ink.claros.chevronFront}u, ` +
              `bolha de tras->frontal ${ink.claros.atrasFront}u nas arestas paralelas ` +
              `(${ink.claros.atrasFrontComPontas}u contando as pontas, que vao PROPOSITO encostadas a borda)`);
  const mg = Object.values(ink.margens);
  check(Math.min(...mg) >= 1.0, "o traco do glyph encosta ou sai da caixa do svg (recortado)");
  check(Math.abs(ink.descEquil.x) <= 0.6 && Math.abs(ink.descEquil.y) <= 0.6,
        "a tinta do glyph nao esta centrada na caixa do svg (desalinhado a olho)");
  check(ink.claros.chevronFront >= 1.0, "a marca encosta na borda da bolha frontal");
  check(ink.claros.atrasFront >= 1.2, "as duas bolhas estao coladas: nao ha daylight entre os dois tracos");
  console.log(`        marca ▾ ▸ dentro do corpo da bolha frontal: arestas ${JSON.stringify(ink.marca.arestasX)} x ` +
              `${JSON.stringify(ink.marca.arestasY)} y, desvio (${ink.marca.dx}, ${ink.marca.dy})`);
  console.log(`        marca: ${ink.paint.n} subcaminhos, dirs ${JSON.stringify(ink.paint.dirs)}, fill ${ink.paint.fill}, stroke ${ink.paint.stroke} (largura ${ink.paint.sw}) — tem de ser TINTA como a das linhas do menu`);
  check(ink.paint.fill !== 'none' && (ink.paint.stroke === 'none' || Number(ink.paint.sw) === 0),
        "a marca do header deixou de ser tinta sólida — um traço fino a 20px é uma nódoa");
  // an svg with no stroke-width attribute renders at the UA default of 1 and NOTHING in the
  // page says so — that is how the header glyph shipped (the notes claimed a 1.7u stroke and
  // a contrast measured on a thicker line). Declaring it is what makes the weight reviewable.
  check(ink.fase.declared !== null && Number(ink.fase.declared) === Number(ink.fase.computed),
        `o svg do glyph nao declara stroke-width (declarado ${ink.fase.declared}, desenhado ${ink.fase.computed}) — fica no valor por omissao e ninguem revê o peso`);
  console.log(`        fase da grelha: stroke-width declarado ${ink.fase.declared} (desenhado ${ink.fase.computed}); arestas com centro inteiro: ${ink.fase.n} ${JSON.stringify(ink.fase.bad)}`);
  check(ink.fase.n === 0,
        `arestas do glyph com centro em coordenada inteira (${JSON.stringify(ink.fase.bad)}) — a DPR 1 dividem-se por dois px de dispositivo e lêem-se desfocadas`);
  // …and the BOX the artwork lives in. Coordinates inside the svg are measured from the
  // element's own origin, so if the header's flex row parks that origin on a fractional
  // device pixel (measured: left 1082.141, top 9.594 at DPR 1) nothing inside can be sharp.
  // snapBulkGlyph() puts it back on the grid with a snapped relative offset; this is what
  // notices when it did not run or did not catch a relayout (a long model name, a language
  // swap, the chip going on).
  const gridOf = () => ev(`(() => { const w = document.querySelector('#bulkBtn svg');
    const b = w.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
    const off = (v) => { const x = v * dpr; return Math.abs(x - Math.round(x)); };
    return { raw: [+b.left.toFixed(4), +b.top.toFixed(4)], dpr,
             dl: +off(b.left).toFixed(3), dt: +off(b.top).toFixed(3),
             written: [w.style.left || '-', w.style.top || '-'] }; })()`);
  const grid = await gridOf();
  // the tolerance is the engine's own placement floor, not a taste call: LayoutNG places
  // things at multiples of 1/32 CSS px, so 1/DPR cannot always be represented exactly
  // (a 1/3 offset at DPR 3 comes out as 11/32) — allow two of those steps, in DEVICE px
  const tol = (dpr) => dpr / 16;
  console.log(`   caixa do glyph: ${JSON.stringify(grid.raw)} @ dpr ${grid.dpr} — fora da grelha em ${grid.dl}/${grid.dt} px de dispositivo (tolerância ${tol(grid.dpr)}); offset escrito ${JSON.stringify(grid.written)}`);
  check(grid.dl <= tol(grid.dpr) && grid.dt <= tol(grid.dpr),
        `a caixa do glyph do header nao esta na grelha do dispositivo (off ${grid.dl}/${grid.dt}, tolerância ${tol(grid.dpr)}) — snapLiveBoxes nao correu ou nao apanhou o relayout`);
  // …and after a relayout that MOVES the box: a long model name in .status pushes the
  // right-hand group left, and the ResizeObserver has to catch that, not just the first
  // paint (that is the case where a snapped offset silently goes stale)
  const keepLbl = await ev(`document.getElementById('statusText').textContent`);
  await ev(`(document.getElementById('statusText').textContent =
    'pi ativo · modelo-muito-comprido-de-um-fornecedor-de-modelos', 1)`);
  await sleep(400);
  const grid2 = await gridOf();
  await ev(`(document.getElementById('statusText').textContent = ${JSON.stringify(keepLbl)}, 1)`);
  console.log(`   caixa depois de .status alargar: ${JSON.stringify(grid2.raw)} — fora da grelha em ${grid2.dl}/${grid2.dt} (offset ${JSON.stringify(grid2.written)})`);
  check(grid2.dl <= tol(grid2.dpr) && grid2.dt <= tol(grid2.dpr),
        `depois de o .status alargar a caixa do glyph ficou fora da grelha do dispositivo (${grid2.dl}/${grid2.dt}) — o offset escrito ficou velho`);
  check(ink.paint.dirs.length === 2 && ink.paint.dirs[0] === 'down' && ink.paint.dirs[1] === 'right',
        `os triângulos não espelham a ordem das linhas do menu (expandir ▾ primeiro, fechar ▸ depois); lido ${JSON.stringify(ink.paint.dirs)}`);
  check(Math.abs(ink.marca.dx) <= 0.3 && Math.abs(ink.marca.dy) <= 0.3,
        "a marca não está centrada no corpo da bolha frontal");
  // THE pixel-grid rule for this glyph (the bug a phone at >100% reported as a faint
  // seam at the top of the bubbles): scale must be exactly 1 — a 21.7u artwork drawn
  // at 20 CSS px put every stroke on a different subpixel phase, so the two parallel
  // lines antialiased unevenly and beat against each other — and every coordinate a
  // multiple of 0.5 (sums of half units stay on the grid, so every stroke centre lands
  // on whole device pixels at DPR 2 and on a single shared phase at any integer DPR).
  const grelha = await ev(`(() => {
    const svg = document.querySelector('#bulkBtn svg'), vb = svg.viewBox.baseVal;
    const box = svg.getBoundingClientRect();
    // NB: this expression is a JS template literal in THIS file, so a single backslash is
    // eaten by the template (\d becomes d) and the match finds nothing — which is how this
    // very check passed vacuously with tokens: 0. Doubled here, so the page sees the regex.
    const nums = [...svg.querySelectorAll('path')].flatMap(p => (p.getAttribute('d').match(/-?\\d*\\.?\\d+/g) || []).map(Number));
    const fora = (a) => a.filter(n => Math.abs(n * 2 - Math.round(n * 2)) > 1e-9);
    return { escala: box.width / vb.width, cssPx: [Math.round(box.width), Math.round(box.height)],
             lado: vb.width, foraDaGrelha: [...fora(nums), ...fora([vb.x, vb.y])], tokens: nums.length };
  })()`);
  console.log(`        grelha de pixeis: escala ${grelha.escala.toFixed(4)} (${grelha.cssPx[0]}x${grelha.cssPx[1]}px css para um lado de ${grelha.lado}u), ` +
              `${grelha.tokens} numeros do d, fora dos meios-pixeis: ${JSON.stringify(grelha.foraDaGrelha)}`);
  check(Math.abs(grelha.escala - 1) <= 0.001, "o glifo nao esta a escala 1 (viewBox != tamanho css) — e e que os tracos caem em fases subpixel diferentes e batem entre si");
  check(grelha.tokens > 0, "a extraccao dos numeros do d nao apanhou nada — a assercao da grelha estava a passar-se a si propria");
  check(grelha.foraDaGrelha.length === 0, "ha coordenadas do glifo fora da grelha de meio pixeel");

  // --- open by a real tap; the four verbs; the count line; inside the window
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 640, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  await tapGlyph();
  const m1 = await menuState();
  const markOf = (r) => r.disc.endsWith('down') ? '▾' : '▸';   // the log's shorthand only:
  console.log(`   toque no glyph: aberto=${m1.show} aria-expanded=${m1.open} linhas=${m1.rows.length} [` +
              m1.rows.map(r => `${markOf(r)} ${r.fam} ${r.txt}`).join(' | ') + ']');   // the page DRAWS them
  console.log(`   caixas: cabeça ${m1.head.h}px (--rowh "${m1.head.rowh}") vs linhas ${m1.rows.map(r => r.h).join('/')}px | ` +
              `texto centrado: cabeça ${m1.head.off}px, linhas ${m1.rows.map(r => r.off).join('/')}px | ` +
              `marca+glifo: ${m1.rows.map(r => `${r.disc.replace('disc ', '')}+${r.fam}`).join(' ')} | ` +
              `⌄/⌃ escrito no texto: ${m1.rows.some(r => /[⌄⌃]/.test(r.full))}`);          // draws them
  console.log(`   contagem: ${m1.info.join(' || ')}`);
  check(m1.show && m1.rows.length === 4 && m1.open === 'true', "o toque nao abriu quatro verbos explicitos");
  const normTxt = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');   // the labels
  const rowsN = m1.rows.map(r => normTxt(r.txt));                              // follow the language
  const fourVerbs = m1.rows.length === 4 &&
    rowsN.some(x => /Expand all tools|Expandir todas as tools/i.test(x)) &&
    rowsN.some(x => /Collapse all tools|Fechar todas as tools/i.test(x)) &&
    rowsN.some(x => /Show all reasoning|Mostrar todo o raciocinio/i.test(x)) &&
    rowsN.some(x => /Hide all reasoning|Esconder todo o raciocinio/i.test(x));
  check(fourVerbs, "as quatro linhas nao sao os quatro verbos esperados");
  // the marks are DRAWN, not typed: each row is [disc] + [family glyph] + [label], the
  // direction and the family glyph both right, and no ⌄/⌃ character survives anywhere
  // in the row (a typed one carries its own side-bearings, weight and baseline — that
  // was the first version, and the user asked for the bubbles' own expand/collapse mark)
  const anatOk = m1.rows.every(r => r.kids[0].startsWith('disc') && r.kids[1] === 'ic' && r.kids[2] === 'lbl')
    && ['disc down', 'disc right', 'disc down', 'disc right'].every((d, i) => m1.rows[i].disc === d)
    && ['🔧', '🔧', '💭', '💭'].every((g, i) => m1.rows[i].fam === g)
    && !m1.rows.some(r => /[⌄⌃]/.test(r.full));
  check(anatOk, `as linhas nao sao [marca de abrir/fechar] + [glifo da familia] + [palavras]: ` +
                m1.rows.map(r => JSON.stringify(r.kids) + ' ' + r.disc + ' ' + r.fam).join(' | ') +
                ` | ⌄/⌃ escrito no texto: ${m1.rows.some(r => /[⌄⌃]/.test(r.full))}`);
  // ONE height token: the head is at least as tall as the tallest row (a caption strip
  // shorter than the rows under it reads as a label that lost its box), the rows agree
  // with each other, and every piece of text sits centred inside its own box
  const tallest = Math.max(...m1.rows.map(r => r.h)), shortest = Math.min(...m1.rows.map(r => r.h));
  check(m1.head.h >= tallest - 0.5, `a cabeça (${m1.head.h}px) é mais baixa que as linhas (${tallest}px) — um rótulo mais baixo que os itens lê-se como um título sem caixa`);
  check(tallest - shortest <= 0.5, `as quatro linhas têm alturas diferentes: ${m1.rows.map(r => r.h).join('/')}`);
  const offs = [...m1.rows.map(r => r.off), m1.head.off];
  check(offs.every(o => o !== null) && offs.every(o => Math.abs(o) <= 1), `o texto não está centrado na sua caixa: ${JSON.stringify(offs)}px (queria ~0)`);
  const spread = m1.rows.map(r => Math.max(...r.cents) - Math.min(...r.cents));
  const worstOff = Math.max(...m1.rows.flatMap(r => r.cents.map(Math.abs)));
  console.log(`   eixo vertical da linha: marca+glifo+palavras afastados no máximo ${spread.map(v => v.toFixed(1)).join('/')}px do centro da linha (pior ${worstOff.toFixed(1)}px)`);
  check(Math.max(...spread) <= 1.5 && worstOff <= 2.5,
        `as três partes da linha não partilham o eixo vertical: afastamentos ${JSON.stringify(m1.rows.map(r => r.cents))}px`);
  // THE mark: it must BE the bubble's marker, not a triangle we drew from memory. The
  // real thing was measured from pixels at DPR 3 on a real bubble: Chrome's summary
  // marker is ~8.67x7.33 CSS px (open/down) and is painted in the SUMMARY'S colour —
  // --muted on a tool card, --text on a reasoning bubble. So the guards are
  // relationships, never literals: the mark's size against those measured numbers, and
  // its colour against the computed colour of the LIVE bubbles in this same page.
  const mark = await ev(`(() => {
    const sumColor = (sel) => { const s = document.querySelector(sel);
      if (!s) return null; const q = s.matches('summary') ? s : s.querySelector('summary');
      return q ? getComputedStyle(q).color : null; };
    const toolC = sumColor('.msg.tool'), thinkC = sumColor('.msg.thinking');
    const rows = [...document.querySelectorAll('#bulkMenu button')].map(b => {
      const svg = b.querySelector('svg.disc'), vb = svg.viewBox.baseVal;
      const [ln, ar] = svg.querySelectorAll('path');
      const lb = ln.getBBox(), ab = ar.getBBox(), sw = parseFloat(ln.getAttribute('stroke-width'));
      const box = svg.getBoundingClientRect();
      const d = ln.getAttribute('d') + ' ' + ar.getAttribute('d');
      const nums = (d.match(/-?\\d*\\.?\\d+/g) || []).map(Number);
      // The mark is a 1px LINE plus an ARROW, on the axis the line sits on: ▾ carries it
      // above (its widest edge is the top), ▸ carries it to the left (the user's '| >').
      // A butt-capped stroke's ink reaches stroke-width/2 past its path box, so:
      //   thickness = (the line's box across the stroke) + sw            → want 1
      //   gap       = the arrow's near edge − the line's far ink edge    → want 1
      //   the line's length == the arrow's widest edge                   → want equal
      // and the whole ink (both parts, stroke included) must sit centred in the box on
      // BOTH axes — the complaint was that the marks rode high in the row.
      // NB: getBBox() returns width/height, NOT the DOMRect alias .h — using .h here made
      // a measure NaN, which travelled through JSON as null and printed as an empty field
      const down = svg.classList.contains('down');
      const thick = +((down ? lb.height : lb.width) + sw).toFixed(2);
      const len = +(down ? lb.width : lb.height).toFixed(2);
      const widest = +(down ? ab.width : ab.height).toFixed(2);
      const gap = +(down ? ab.y - (lb.y + lb.height + sw / 2) : ab.x - (lb.x + sw / 2)).toFixed(2);
      const x0 = Math.min(lb.x - sw / 2, ab.x), x1 = Math.max(lb.x + lb.width + sw / 2, ab.x + ab.width);
      const y0 = Math.min(lb.y - sw / 2, ab.y), y1 = Math.max(lb.y + lb.height + sw / 2, ab.y + ab.height);
      return { cls: svg.getAttribute('class'), escala: box.width / vb.width,
        seta: [ +ab.width.toFixed(2), +ab.height.toFixed(2) ],
        linha: [len, thick], gap, maisLarga: widest,
        cx: +((x0 + x1) / 2 - vb.width / 2).toFixed(2), cy: +((y0 + y1) / 2 - vb.height / 2).toFixed(2),
        cor: getComputedStyle(svg).color, tokens: nums.length,
        fora: nums.filter(n => Math.abs(n * 2 - Math.round(n * 2)) > 1e-9).length };
    });
    return { toolC, thinkC, rows };
  })()`);
  console.log(`   marca: escala ${mark.rows[0].escala.toFixed(4)}, seta ${mark.rows.map(r => r.seta.join('x')).join(' ')}, ` +
              `linha ${mark.rows.map(r => r.linha[0] + 'x' + r.linha[1]).join(' ')} (comprimento x espessura), ` +
              `gap ${mark.rows.map(r => r.gap).join('/')}px, linha vs aresta mais larga da seta ` +
              `${mark.rows.map(r => r.linha[0] + '/' + r.maisLarga).join(' ')}, centro da tinta (${mark.rows.map(r => r.cx + ',' + r.cy).join(' ')}) ` +
              `fora da grelha ${mark.rows.map(r => r.fora).join('/')}, cor ${[...new Set(mark.rows.map(r => r.cor))].join(' / ')} ` +
              `(bolhas: tool ${mark.toolC}, raciocínio ${mark.thinkC})`);
  check(mark.rows.every(r => Math.abs(r.escala - 1) <= 0.001),
        `a marca não está a escala 1 (viewBox ${JSON.stringify(mark.rows.map(r => +r.escala.toFixed(3)))}) — fases subpixel diferentes e a tinta bate`);
  check(mark.rows.every(r => r.tokens > 0 && r.fora === 0),
        `coordenadas da marca fora da grelha de meio pixeel: ${JSON.stringify(mark.rows.map(r => [r.tokens, r.fora]))}`);
  // the shape the user asked for (2025-11-21): a 1px line, 1px of daylight, then the arrow
  check(mark.rows.every(r => Math.abs(r.gap - 1) <= 0.2),
        `entre a linha e a seta não há 1px de intervalo: gap ${mark.rows.map(r => r.gap).join('/')}px`);
  check(mark.rows.every(r => Math.abs(r.linha[1] - 1) <= 0.1),
        `a linha não tem 1px de espessura: ${mark.rows.map(r => r.linha[1]).join('/')}px`);
  check(mark.rows.every(r => Math.abs(r.linha[0] - r.maisLarga) <= 0.2),
        `a linha não tem o comprimento da aresta mais larga da seta: ${mark.rows.map(r => r.linha[0] + ' vs ' + r.maisLarga).join(' | ')}`);
  // smaller than the bubble's own marker (8.67x7.33 open, 7.33x8.33 shut) — asked for
  check(mark.rows.every(r => r.seta.every(v => v >= 5 && v <= 7.6)),
        `a seta não é mais pequena que a marca das bolhas: ${JSON.stringify(mark.rows.map(r => r.seta))} (a marca medida nas bolhas é 8,67x7,33 / 7,33x8,33)`);
  check(mark.rows.every(r => Math.abs(r.cx) <= 0.5 && Math.abs(r.cy) <= 0.5),
        `a tinta da marca não está centrada na caixa: offsets ${mark.rows.map(r => r.cx + ',' + r.cy).join(' ')}px`);
  const colourOk = mark.rows.map((r, i) => r.cor === (i < 2 ? mark.toolC : mark.thinkC));
  check(colourOk.every(Boolean),
        `a cor da marca não é a da bolha correspondente: ${JSON.stringify(mark.rows.map(r => r.cor))} contra tool ${mark.toolC} / raciocínio ${mark.thinkC}`);
  const countsOk = m1.info.length >= 1 && m1.info[0].includes(`${t0.n}`) && m1.info[0].includes(`${t0.n - t0.open}`)
    && m1.info[0].includes(`${r0.n}`) && m1.info[0].includes(`${r0.n - r0.open}`);
  check(countsOk, "a linha de contagem nao corresponde a mistura real do chat");

  // --- and the count line follows the chat while the menu is OPEN: tools appear, cards
  // auto-close, and a number nobody asked for is the same class of lie as a stale label.
  const cntBefore = (await menuState()).info[0];
  await ev(`(() => { const d = document.querySelector('.msg.tool details'); d.open = !d.open; return 1; })()`);
  await sleep(220);
  const cntAfter = (await menuState()).info[0];
  const mixNow = await openOf('.msg.tool');
  const liveOk = cntBefore !== cntAfter && cntAfter.includes(`${mixNow.n}`) && cntAfter.includes(`${mixNow.n - mixNow.open}`);
  console.log(`   contagem ao vivo: ${JSON.stringify(cntBefore)} → ${JSON.stringify(cntAfter)} (real ${mixNow.open}/${mixNow.n} abertas)`);
  check(liveOk, "a linha de contagem não acompanha o chat enquanto o menu está aberto — um número velho fica a dizer o que já não é");
  check(m1.l >= 7 && m1.r <= m1.innerW + 1, "o menu ultrapassa a janela (390px)");

  // --- three doors: Esc, a click outside, and choosing a row
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(220);
  check(!(await ev(`document.getElementById('bulkMenu').classList.contains('show')`)), "o Esc nao fechou o menu");
  await tapGlyph();
  await tapAt({ x: 190, y: 560 });
  check(!(await ev(`document.getElementById('bulkMenu').classList.contains('show')`)), "um toque fora nao fechou o menu");
  await tapGlyph();
  await tapAt({ x: 190, y: 560 });   // outside again, so the next step starts closed
  await tapGlyph();
  // the state BEFORE the row tap: a partial result is either «the verb never ran» (the
  // count is what it already was) or «the verb ran and something shut the cards again» —
  // without this the same 2/6 prints for both, which is how a flaky guard survives review
  const beforeOpen = await openOf('.msg.tool');
  const rowOpen = await tapRow("/Expand all tools|Expandir todas as tools/i");
  console.log(`   toque na linha: ${JSON.stringify(rowOpen && { x: rowOpen.x, y: rowOpen.y, aberto: rowOpen.menuOpen })}`);
  check(rowOpen !== null && !(await ev(`document.getElementById('bulkMenu').classList.contains('show')`)),
        "escolher uma accao nao fechou o menu (ou a linha nao existe)");
  // and the VERB actually ran — a menu that closes proves the tap landed, not that the
  // action happened (the row's ink starts with the mark now, so a tap that hit the
  // decoration instead of the button would look exactly the same from the outside)
  const afterOpen = await openOf('.msg.tool');
  // which ones, and WHERE: a card that is open but off the visible band is the one the
  // auto-close observer is allowed to shut, so a partial result is either a verb that did
  // not claim it or a reader-position accident — the two read identically without this line
  const diag = await ev(`(() => { const cr = chat.getBoundingClientRect();
    return { top: Math.round(chat.scrollTop), max: Math.round(chat.scrollHeight - chat.clientHeight),
      cards: [...chat.querySelectorAll('.msg.tool')].map(e => { const b = e.getBoundingClientRect();
        return { open: e.querySelector('details').open, h: Math.round(b.height),
                 in: b.bottom > cr.top && b.top < cr.bottom }; }) }; })()`);
  console.log(`   «expandir todas as tools» escolhido: ${afterOpen.open}/${afterOpen.n} abertas (antes do toque: ${beforeOpen.open}/${beforeOpen.n}); chat ${diag.top}/${diag.max}; cards ${JSON.stringify(diag.cards)}`);
  check(afterOpen.open === afterOpen.n, `escolher a linha «expandir todas as tools» não abriu todas as cards (${afterOpen.open}/${afterOpen.n})`);

  // --- a tap ON THE MARK (the disclosure triangle is decoration inside the row) must
  // still choose the verb: decoration that swallows a tap is how a quiet feature grows
  // an invisible bug, and the mark is now the first thing in the row.
  await ev(`bulkSet('tool', false)`); await sleep(300);
  const shut0 = await openOf('.msg.tool');
  await tapGlyph();
  const markPt = await ev(`(() => { const b = [...document.querySelectorAll('#bulkMenu button')]
      .find(x => /Expand all tools|Expandir todas as tools/i.test(x.textContent));
    const m = b.querySelector('svg.disc').getBoundingClientRect();
    // same subtraction as tapRow: the ancestor .kmenu may be mid-entrance (see tapRow)
    const ty = new DOMMatrixReadOnly(getComputedStyle(b.closest('.kmenu')).transform).f;
    return { x: Math.round(m.left + m.width / 2), y: Math.round(m.top + m.height / 2 - ty) }; })()`);
  await tapAt(markPt);
  await sleep(520);
  const afterMark = await openOf('.msg.tool');
  console.log(`   toque no centro da marca (x ${markPt.x}, y ${markPt.y}): ${shut0.open}/${shut0.n} -> ` +
              `${afterMark.open}/${afterMark.n} abertas, menu fechado=${!(await ev(`document.getElementById('bulkMenu').classList.contains('show')`))}`);
  check(afterMark.open === afterMark.n, `tocar na marca não escolheu o verbo (${shut0.open} -> ${afterMark.open}/${afterMark.n})`);

  // --- at 320px the menu is still inside the window
  await cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 640, deviceScaleFactor: 2, mobile: true });
  await sleep(260);
  await tapGlyph();
  const m320 = await menuState();
  console.log(`   320px: menu ${m320.l}-${m320.r} numa janela de ${m320.innerW}px`);
  check(m320.show && m320.l >= 7 && m320.r <= m320.innerW + 1, "a 320px o menu sai da janela");

  // --- the two tiers, measured the honest way: Esc FIRST (a press on an OPEN menu is a
  // legitimate close — and a «measurement» taken after a tap that actually closed the
  // menu is a measurement of a HIDDEN box, which is how this step first read green
  // while measuring nothing), then open, then measure.
  const esc = async () => {
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", windowsVirtualKeyCode: 27 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(230);
  };
  const tier = async (label, w, feats) => {
    await esc();
    // Park the mouse first: a metrics override moves the layout UNDER a stationary
    // pointer, and that alone can arm a hover-open (measured: the emulated-touch tier
    // arrived with the menu already open, so its own tap closed it — a tap on an OPEN
    // menu is a legitimate close, and a guard that measures the wrong pre-state proves
    // nothing). Same rule as the nav popup: open it on purpose, never by accident.
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 6, y: 600 });
    await cdp("Emulation.setEmulatedMedia", { features: feats });
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: 640,
      deviceScaleFactor: feats.length ? 3 : 2, mobile: feats.length > 0 });
    await sleep(330);
    await esc();                                   // known pre-state: CLOSED
    await tapGlyph();
    await sleep(300);
    const m = await menuState();
    const tall = Math.max(...m.rows.map(r => r.h));
    console.log(`   tier ${label}: aberto=${m.show} --rowh "${m.head.rowh}", cabeça ${m.head.h}px, ` +
                `linhas ${m.rows.map(r => r.h).join('/')}px, texto centrado ` +
                `${[m.head.off, ...m.rows.map(r => r.off)].join('/')}px`);
    check(m.show, `tier ${label}: o toque não abriu o menu (vinha aberto do passo anterior e o toque fechou-o)`);
    check(m.head.h >= tall - 0.5, `tier ${label}: a cabeça (${m.head.h}px) ficou mais baixa que a linha (${tall}px) — um rótulo mais baixo que os itens lê-se como um título sem caixa`);
    const offs = [m.head.off, ...m.rows.map(r => r.off)];
    check(offs.every(v => v !== null && Math.abs(v) <= 1), `tier ${label}: o texto está fora do centro: ${JSON.stringify(offs)}px`);
    const shortest = Math.min(...m.rows.map(r => r.h));
    check(tall - shortest <= 0.5, `tier ${label}: as linhas têm alturas diferentes: ${m.rows.map(r => r.h).join('/')}`);
    // the touch target: 44px only where the browser really says there is no hover
    if (mm.hoverNone) check(tall >= 43.5 && m.head.h >= 43.5,
          `tier ${label}: o tier de toque não cresceu para 44px (cabeça ${m.head.h}, linhas ${m.rows.map(r => r.h).join('/')})`);
    return m;
  };
  // the mouse tier keeps 40px, the touch tier grows to 44 — ONE token for both boxes in
  // both tiers, which is what makes «head shorter than the row» impossible to re-introduce
  // HARNESS FACT worth knowing before reading the numbers: this headless Chromium
  // reports `(hover: none)` = true and `(pointer: coarse)` = false in EVERY
  // configuration (measured: nothing emulated at 1200px, explicit hover:none, and
  // mobile:true at 390px all identical). So the two tiers cannot be switched apart
  // here, and a hardcoded «40px on the mouse tier» would be a lie about the harness,
  // not a guard. What IS checked: the relationship (head never shorter than a row, all
  // rows equal, text centred) at runtime, and BOTH token values in the shipped CSS.
  const mm = await ev(`({ hoverNone: matchMedia('(hover: none)').matches,
    coarse: matchMedia('(pointer: coarse)').matches })`);
  console.log(`   (media do harness: hover:none=${mm.hoverNone}, pointer:coarse=${mm.coarse} — as tiers não se separam aqui)`);
  const cssTok = readFileSync(path.join(import.meta.dirname, "..", "static", "app.css"), "utf8");
  const baseTok = /#bulkMenu \{[^}]*--rowh: 40px/.test(cssTok);
  const growTok = /@media \(hover: none\) \{[^}]*#bulkMenu \{[^}]*--rowh: 44px/.test(cssTok);
  check(baseTok && growTok, `o token --rowh nao tem os dois valores (base 40px: ${baseTok}, tier de toque 44px: ${growTok})`);
  // both widths, each opened on purpose: the relationship must hold at a wide window
  // and on a phone
  await tier('janela larga', 1200, []);
  await tier('toque emulado', 390, [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]);

  await cdp("Emulation.setEmulatedMedia", { features: [] });
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 640, deviceScaleFactor: 2, mobile: true });
  await sleep(300);

  // --- on a mouse the menu opens on HOVER, and only a hover-opened one closes when the
  // pointer leaves. The gate is the event's pointerType (never a media query), so this
  // whole path is exercisable here without pretending anything about the device.
  await esc();
  const gb = await ev(`(() => { const b = document.getElementById('bulkBtn').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb.x - 60, y: gb.y - 40 });
  await sleep(120);
  check(!(await menuState()).show, "o menu abriu-se antes do rato chegar ao ícone");
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb.x, y: gb.y });
  await sleep(220);
  const hov = await menuState();
  console.log(`   rato sobre o ícone: aberto=${hov.show} (aria-expanded ${hov.open})`);
  check(hov.show && hov.open === 'true', "em desktop o rato por cima do ícone não abre o menu");
  // crossing the 6px gap between the glyph and the menu must not close it (that gap is
  // outside the wrap's box, which is exactly why the leave has a grace at all)
  const rowPt = await ev(`(() => { const b = document.querySelector('#bulkMenu button').getBoundingClientRect();
    return { x: Math.round(b.left + 40), y: Math.round(b.top + b.height / 2) }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: rowPt.x, y: rowPt.y });
  await sleep(400);                       // longer than the 260ms grace, on purpose
  const hov2 = await menuState();
  console.log(`   a atravessar o intervalo de 6px: continua aberto=${hov2.show}`);
  check(hov2.show, "o menu fechou-se enquanto o rato atravessava o intervalo entre o ícone e o menu");
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 500 });
  await sleep(500);
  const hov3 = await menuState();
  console.log(`   o rato saiu: fechou=${!hov3.show}`);
  check(!hov3.show, "o menu aberto por hover não se fechou quando o rato saiu");
  // A PRESS DOES NOT PIN (the shape asked on 2025-11-21): one rule for both doors — the
  // menu closes 150ms after the pointer is outside the button AND outside the popup.
  // Sampled on BOTH sides of the timeout, because a guard that only measures the far end
  // passes for a menu that closes instantly.
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb.x, y: gb.y });
  await sleep(120);
  const hv2 = await menuState();
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 560 });
  await sleep(90);
  const at90 = await menuState();
  await sleep(330);
  const at420 = await menuState();
  console.log(`   timeout de fecho: abre=${hv2.show}; rato fora → 90ms aberto=${at90.show}, 420ms aberto=${at420.show} (queria true,true,false)`);
  check(hv2.show && at90.show && !at420.show, "o fecho por hover não é o pedido: 150ms depois de o rato estar fora do botão E do popup");
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb.x, y: gb.y });
  await sleep(120);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 580 });
  await sleep(90);                          // back inside the timeout: the close is cancelled
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb.x, y: gb.y });
  await sleep(320);
  const back = await menuState();
  console.log(`   o rato volta dentro dos 150ms: continua aberto=${back.show} (queria true)`);
  check(back.show, "o regresso do rato dentro do timeout de 150ms não cancelou o fecho");
  await esc();
  // a TOUCH press opens it and nothing may close it afterwards: touch pointers leave at
  // touchend, and acting on that would kill the tap the user just made
  await tapGlyph();
  const tp1 = await menuState();
  await sleep(600);
  const tp2 = await menuState();
  console.log(`   toque abre e fica: ${tp1.show} → 600ms depois ${tp2.show} (queria true/true)`);
  check(tp1.show && tp2.show, "um toque abriu o menu e ele fechou-se sozinho — os ponteiros de toque saem no touchend e isso não pode fechar nada");
  await esc();                          // start CLOSED: the tap step above left it open, and
                                        // asserting "a finger hover does not open it" against
                                        // an already-open menu passes for the wrong reason
  await ev(`(() => { const b = document.getElementById('bulkBtn');
    b.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch', bubbles: false }));
    b.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'touch', bubbles: false })); return 1; })()`);
  await sleep(220);
  const th = await menuState();
  console.log(`   'hover' de dedo sobre o ícone: aberto=${th.show} (queria false)`);
  check(!th.show, "um hover de dedo abriu o menu — num telemóvel isso é um fantasma");
  // --- hover counts the BUTTON'S OWN BOX and nothing else (asked 2025-11-21). The point 8px
  // under the button is inside the invisible ::before halo the button grows for FINGERS (the
  // kebab's trick), so the hit-test says bulkBtn while the hover door must stay shut: the
  // halo extends the touch target, never the hover area. The mouse is parked FAR away first —
  // otherwise the pointer never entered the region and the check would pass for the wrong
  // reason (it did exactly that with the old enter-based door).
  await esc();
  const gb2 = await ev(`(() => { const b = document.getElementById('bulkBtn').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), yTop: Math.round(b.top + b.height / 2),
             y: Math.round(b.bottom + 8) }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 12, y: 560 });
  await sleep(140);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb2.x, y: gb2.y });   // into the halo
  await sleep(300);
  const justOut = await menuState();
  const onTop = await ev(`(() => { const e = document.elementFromPoint(${gb2.x}, ${gb2.y});
    return e ? (e.id || e.className || e.tagName) : 'null'; })()`);
  console.log(`   a 8px POR BAIXO do botão (halo de dedo; hit-test: ${onTop}): aberto=${justOut.show} (queria false)`);
  check(!justOut.show, "o hover abriu o menu fora da caixa do botão — o halo invisível é para dedos, não para o rato");
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb2.x, y: gb2.yTop });  // the CONTROL: inside the box
  await sleep(200);
  const inBox = await menuState();
  console.log(`   o mesmo rato, agora DENTRO da caixa do botão: aberto=${inBox.show} (queria true)`);
  check(inBox.show, "o rato dentro da caixa do botão não abriu o menu — a porta do hover partiu-se");
  await esc();

  // --- the COMPAT TAIL, measured: after a real touch tap Chromium re-enters the control with
  // mouse pointer events ~500ms later and sends no mousemove at all. So the tail may neither
  // open a closed menu nor close one a finger opened. Both directions, because only one of
  // them is obvious: the door is a MOUSE MOVE, and closing on leave belongs to the pointer
  // that OPENED it (bulkByMouse).
  const fakeTail = (type) => ev(`(() => { const b = document.getElementById('bulkBtn');
    const r = b.getBoundingClientRect();
    b.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { bubbles: false, pointerId: 1,
      pointerType: 'mouse', isPrimary: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    return 1; })()`);
  await tapGlyph();                                   // opened by a FINGER
  await fakeTail('pointerenter'); await fakeTail('pointerover');
  await sleep(200);
  const tailOpen = await menuState();
  console.log(`   cauda (enter/over de rato) sobre um menu aberto por dedo: aberto=${tailOpen.show} (queria true, e sem re-abrir)`);
  check(tailOpen.show, "a cauda de compatibilidade voltou a abrir o menu — o que um dedo fechou reabre-se sozinho");
  await fakeTail('pointerleave');
  await sleep(300);
  const tailLeave = await menuState();
  console.log(`   cauda (leave de rato) depois de um toque: aberto=${tailLeave.show} (queria true — o leave não é do rato que abriu)`);
  check(tailLeave.show, "o pointerleave da cauda fechou um menu que um dedo abriu — «fecha-se sozinho» no telemóvel");
  await esc();
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gb2.x, y: gb2.yTop });  // now the MOUSE owns it
  await sleep(200);
  const byMouse = await menuState();
  await fakeTail('pointerleave');
  await sleep(320);
  const mouseLeave = await menuState();
  console.log(`   aberto pelo rato + leave: ${byMouse.show} → 320ms depois ${mouseLeave.show} (queria true → false)`);
  check(byMouse.show && !mouseLeave.show,
        "um menu aberto pelo rato não fechou quando o rato saiu (ou o estado aberto não pertencia ao rato) — o fecho por hover é o que o utilizador pede no ambiente de trabalho");

  // --- ONE press, one action — even when the browser stacks its COMPAT mouse sequence on
  // top of a touch tap. Dispatched by hand so the guard does not depend on when Chromium
  // feels like sending it (the emulated-touch tier proved it arrives sometimes: the row
  // step downstream then found a CLOSED menu at x=-32, because the tap had opened and
  // immediately re-closed it — on a phone that is the very same «aparece e desaparece»).
  await esc();
  await ev(`(() => {
    const b = document.getElementById('bulkBtn'), r = b.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const opt = (id, type) => ({ bubbles: true, cancelable: true, composed: true, pointerId: id,
      isPrimary: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerType: type });
    b.dispatchEvent(new PointerEvent('pointerdown', opt(7, 'touch')));
    b.dispatchEvent(new PointerEvent('pointerup', opt(7, 'touch')));
    b.dispatchEvent(new PointerEvent('pointerdown', opt(1, 'mouse')));
    b.dispatchEvent(new PointerEvent('pointerup', opt(1, 'mouse')));
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  })()`);
  await sleep(160);
  const cmp = await menuState();
  console.log(`   toque com cauda de compatibilidade (touch + rato + click): aberto=${cmp.show} (queria true — UMA ação, não duas)`);
  check(cmp.show, "a cauda de compatibilidade de um toque serviu a pressão duas vezes: o menu abre e fecha logo — o «aparece e desaparece» no telemóvel");

  // --- the panel is CENTRED on the glyph; when the window edge is in the way its RIGHT
  // edge keeps 8px of daylight instead (and the left edge may not go off the other side).
  // Asked 2025-11-20: left-aligned to an icon that sits near the right edge, a 236px
  // panel had to be clamped back, so it read as aligned to nothing at all. Both regimes
  // are measured — 1200px clamps on the right, 320px would clamp on the left.
  let geomOk = true;    // the aggregate, kept for the summary line
  const geomBad = [];   // ...and one entry per broken condition, so the report names it
  const geomInfo = [];
  const probe = () => ev(`(() => { const m = document.getElementById('bulkMenu'),
      b = document.getElementById('bulkBtn').getBoundingClientRect(),
      wr = document.getElementById('bulkWrap').getBoundingClientRect(),
      mb = m.getBoundingClientRect(), cs = getComputedStyle(m);
    return { l: mb.left, r: mb.right, t: mb.top, w: mb.width, gl: b.left, gr: b.right,
      gc: b.left + b.width / 2, wr: wr.right, op: parseFloat(cs.opacity), vis: cs.visibility,
      show: m.classList.contains('show'),
      inline: m.style.left, inlineT: m.style.top,
      ty: new DOMMatrixReadOnly(cs.transform).f,
      docW: document.documentElement.scrollWidth, winW: window.innerWidth,
      dpr: window.devicePixelRatio };
  })()`);
  // A recorder for what the browser ACTUALLY sends to the control, so the narrow-tier
  // failure below can be read instead of guessed at: a real emulated tap (CDP touch) makes
  // Chromium stack its compat mouse sequence, and the whole hover question turns on whether
  // that tail lands AFTER a close and re-opens the panel.
  await ev(`(() => { window.__tl = []; window.__t0 = performance.now();
    ['pointerenter', 'pointerleave', 'pointerover', 'pointerout', 'pointerdown', 'pointerup',
     'pointermove', 'mouseover', 'mouseenter', 'mouseleave', 'mousemove', 'mousedown', 'mouseup',
     'click'].forEach((t) => document.addEventListener(t, (e) => {
       const tg = e.target;
       window.__tl.push(e.type + '/' + (e.pointerType || '-') + (tg && tg.id ? '#' + tg.id : '') +
                        '@+' + Math.round(performance.now() - window.__t0));
     }, true));
    return 1; })()`);
  const tlMark = (label) => ev(`window.__tl.push(${JSON.stringify('| ' + label)})`);
  // one compact line per tier: what the MOUSE pointer said after the Esc. The full log is
  // available with --tail, because reading it is how a «fecha e abre-se sozinho» report gets
  // settled with a measurement instead of a theory about the OS.
  const tlSummary = async (label) => console.log(`   cauda/rato após o Esc ${label}: ` +
    await ev(`(() => { const a = window.__tl; let i = a.length;
      for (let k = a.length - 1; k >= 0; k--) if (a[k][0] === '|' && a[k].includes('Esc')) { i = k; break; }
      // no regex literal here: inside an ev() template literal a backslash is an ESCAPE, so
      // /\\/mouse/ arrives at the page as //mouse/ (a comment) and the whole expression dies.
      // Plain string methods read better anyway.
      const isIn = (from) => a.slice(from).filter((e) => e.includes('/mouse') && (e.includes('enter') || e.includes('over')));
      const nm = (e) => e.split('@')[0];
      const all = isIn(0), after = isIn(i);
      return 'toda a iteração ' + all.length + ' [' + all.slice(0, 3).map(nm).join(' ') +
             '], depois do Esc ' + after.length + ' [' + after.slice(0, 3).map(nm).join(' ') + ']'; })()`));
  const tlDump = async (label) => (await ev(`window.__tl.join(' ')`)).split('| ')
    .forEach((part) => console.log(`   cauda ${label}: ${part.trim()}`));
  // DPR 1 is the desktop this menu exists for, and the case where a fractional left
  // actually antialiases a hairline — the harness otherwise shoots at 2 and 3.
  for (const [w, dsf] of [[1200, 1], [1200, 2], [390, 3], [320, 2]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: 640, deviceScaleFactor: dsf, mobile: w < 700 });
    await sleep(320);
    await ev(`window.__tl = []`);          // one log per tier, so the markers stay inside it
    await tlMark(`${w}@${dsf}: esc + toque`);
    await esc(); await tapGlyph(); await sleep(280);
    await tlMark(`${w}@${dsf}: aberto pelo toque`);
    const m = await probe();
    const raw = m.gc - m.w / 2;
    const want = Math.max(8, Math.min(raw, m.winW - m.w - 8));
    const fit = Math.abs(want - raw) < 0.5;
    const off = Math.abs(m.l - want), centre = Math.abs((m.l + m.w / 2) - m.gc), edge = m.winW - m.r;
    // on the device grid? (the glyph's rule: a hairline may not straddle two device rows).
    // Measured in CSS units against the nearest device-pixel position, with a tolerance of
    // one LayoutNG step — layout is kept in 1/32-px units (measured: a snapped 9.3333 came
    // out as 9.34375 = 299/32), so 0.03125 CSS px is the floor of what this engine can
    // place, and paint snapping does the rest.
    const Q = 1 / 32;
    const gErr = (v) => Math.abs(v - Math.round(v * m.dpr) / m.dpr);
    const gL = gErr(m.l), gT = gErr(m.t);
    geomInfo.push(`${w}px@${m.dpr}x: painel ${m.l}–${m.r} de ${m.w}px (win ${m.winW}) — ` +
      (fit ? `CENTRADO no ícone (erro ${centre.toFixed(1)}px)` : `preso pela borda: direito a ${edge}px da janela`) +
      ` | fora da grelha do dispositivo: esquerda ${gL.toFixed(4)}px, topo ${gT.toFixed(4)}px (um passo de layout é ${Q}px)`);
    if (off > 1) { geomOk = false; geomBad.push('o painel não está ancorado no ícone (erro ' + off.toFixed(2) + 'px)'); }
    if (fit && centre > 1) { geomOk = false; geomBad.push('descentrado no ícone (' + centre.toFixed(2) + 'px)'); }
    if (!fit && (edge < 7 || m.l < 7)) { geomOk = false; geomBad.push('preso pela borda sem os 8px de daylight'); }  // clamped, but not inside the window
    if (gL > Q || gT > Q) { geomOk = false; geomBad.push('fora da grelha do dispositivo: esquerda ' + gL.toFixed(4) + 'px, topo ' + gT.toFixed(4) + 'px'); }  // off the grid = the seam
    // and closing must NOT re-anchor it for a frame: the offset outlives the fade, and the
    // CSS anchor (right: 0, the only one that cannot overflow while shut) returns when the
    // fade has landed. Sampled MID-fade, with proof the panel is still on screen — note the
    // raw Esc, NOT the esc() helper, which sleeps 230ms: by then the .13s fade is over and
    // the probe would be measuring nothing.
    const opened = m.l, openedT = m.t;   // while open the transform is `none`
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", windowsVirtualKeyCode: 27 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(60);                                   // .13s fade: still on screen
    const mid = await probe();
    if (!(mid.vis === 'visible' && mid.op > 0.02)) {
      geomOk = false;
      geomBad.push('o painel desapareceu antes de o deslocamento ter saído');
      geomInfo.push(`     ${w}px@${m.dpr}x: já não estava no ecrã aos 60ms (op ${mid.op}, ${mid.vis}) — a guarda mediria o nada`);
    }
    // the box to compare is the UNTRANSFORMED one: `.kmenu` also slides 4px up on its
    // way out (transform: translateY(-4px) → none), and that is the designed exit
    // motion, not a re-anchor. Reading the matrix is what tells the two apart.
    const midT = mid.t - mid.ty;
    if (Math.abs(mid.l - opened) > 1 || Math.abs(midT - openedT) > 1) {
      geomOk = false;
      geomBad.push('ao fechar saltou para outra posição');
      geomInfo.push(`     ${w}px@${m.dpr}x: ao fechar saltou para ${mid.l},${midT} (estava ${opened},${openedT}; deslize de saída ${mid.ty.toFixed(2)}px)`);
    }
    if (mid.inline === '' || mid.inlineT === '') {     // the strongest form of the guard:
      geomOk = false;
      geomBad.push('perdeu os deslocamentos durante o fade');                                  // the offsets themselves outlive it
      geomInfo.push(`     ${w}px@${m.dpr}x: ao fechar perdeu os deslocamentos (left '${mid.inline}', top '${mid.inlineT}')`);
    }
    await tlMark(`${w}@${dsf}: Esc premido`);
    await sleep(340);
    await tlMark(`${w}@${dsf}: sonda do fechado`);
    await tlSummary(`${w}@${dsf}`);
    if (TAIL) await tlDump(`${w}@${dsf}`);
    const shut = await probe();
    // a guard that measures an OPEN panel measures nothing: after a touch tap the mouse
    // pointer never leaves (the compat tail enters and stays), so a re-open can hide here
    // and the offsets it strands look like a positioning bug
    if (shut.show || shut.vis !== 'hidden') {
      geomOk = false;
      geomBad.push('ainda aberto/visível ao fechar');
      geomInfo.push(`     ${w}px@${m.dpr}x: ainda aberto/visível ao fechar (show=${shut.show}, vis '${shut.vis}', op ${shut.op}) — a guarda estaria a medir um painel aberto`);
    }
    if (shut.inline !== '' || shut.inlineT !== '' || Math.abs(shut.r - shut.wr) > 1 || shut.docW > shut.winW) {
      geomOk = false;
      geomBad.push('o estado fechado não voltou à âncora CSS (ou criou overflow horizontal)');
      geomInfo.push(`     ${w}px@${m.dpr}x: fechado — inline left '${shut.inline}' top '${shut.inlineT}', direita ${shut.r} vs wrap ${shut.wr}, doc ${shut.docW}/${shut.winW}`);
    }
  }
  geomInfo.forEach((l) => console.log(`   ${l}`));
  // one line per condition: an aggregate message sends you reading every detail line to
  // find out which of five things broke
  const geomMsg = geomBad.join('; ') || "o painel deixou de estar centrado no ícone / preso pela borda com os 8px de daylight, saiu da grelha do dispositivo, ou o estado fechado não voltou à âncora CSS";
  check(geomOk, geomMsg);

  // the fade the JS waits for and the fade the CSS runs are one fact, not two numbers
  const jsTok = readFileSync(path.join(import.meta.dirname, "..", "static", "app.js"), "utf8");
  const fadeCss = /\.kmenu \{[^}]*transition: opacity \.13s/s.test(cssTok);
  const fadeJs = /const BULK_FADE_MS = 130;/.test(jsTok);
  console.log(`   fade           : css .13s=${fadeCss}, BULK_FADE_MS=130 → ${fadeJs} (o deslocamento tem de sobreviver exactamente a este tempo)`);
  check(fadeCss && fadeJs, "o fade do menu (.kmenu, .13s) e o BULK_FADE_MS deixaram de dizer o mesmo — ooffset seria largado a meio do fade, ou tarde de mais");

  // --- an OPEN menu follows a language swap. Its words are baked when it is BUILT and
  // it does not live inside #chat, so relabelChat() cannot reach it: the switch must
  // rebuild it. (The menu's marks are decoration, so they must survive the rebuild.)
  await esc();                       // open it on purpose: never measure a menu the
  await tapGlyph(); await sleep(280);  // previous tap happened to have closed
  const langWas = await ev(`LANG`);
  const beforeLang = (await menuState()).rows.map(r => r.txt).join('|');
  const langNow = await ev(`(() => { const s = document.getElementById('langSel');
    s.value = (LANG === 'pt' ? 'en' : 'pt'); s.onchange(); return LANG; })()`);
  await sleep(400);
  const mLg = await menuState();
  const langOk = mLg.show && mLg.rows.map(r => r.txt).join('|') !== beforeLang
    && /Expandir|Expand/.test(mLg.rows.map(r => r.txt).join('|'))
    && mLg.rows.every(r => r.kids[0].startsWith('disc') && r.kids[1] === 'ic' && r.kids[2] === 'lbl');
  console.log(`   troca de idioma com o menu aberto: ${JSON.stringify(beforeLang.split('|')[0])} -> ` +
              `${JSON.stringify((mLg.rows.map(r => r.txt) || [''])[0])} (lang=${langNow}, voltou a ${langWas})`);
  check(langOk, `o menu aberto não seguiu o idioma (antes ${JSON.stringify(beforeLang)} → depois ${JSON.stringify(mLg.rows.map(r => r.txt))})`);
  // restore the language the scenario started in: a later step must not be read — or
  // judged — in a language nobody chose
  await ev(`(() => { const s = document.getElementById('langSel');
    s.value = ${JSON.stringify(langWas)}; s.onchange(); return LANG; })()`);
  await sleep(300);
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(250);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 640, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  // close it before the next step: a press on an OPEN menu is a legitimate close,
  // and a scenario that leaves the menu open then «taps to open» is testing nothing
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(250);

  // --- expand all tools, then leave the window: they stay open
  const t1 = await openOf('.msg.tool');
  console.log(`   antes: ${t1.open}/${t1.n} abertas`);
  check(t1.open === t0.n, "«expandir todas as tools» nao abriu todas as cards carregadas");
  await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: 200, y: 400, deltaX: 0, deltaY: -4000 });
  await sleep(700);
  const t2 = await openOf('.msg.tool');
  console.log(`   depois de sair do sítio: ${t2.open}/${t2.n} continuam abertas`);
  check(t2.open === t2.n, "o auto-fechar desfez o pedido do leitor: as tools voltaram a fechar-se ao sair da janela");

  // --- collapse all tools at the bottom: the pin survives
  await ev(`stickBottom = true; forceScroll(); 1`);
  await sleep(300);
  await tapGlyph();
  const mBefore = await menuState();
  check(mBefore.show, "o toque no glyph nao abriu o menu antes de «fechar todas» (o menu ficou aberto do passo anterior?)");
  const rowClose = await tapRow("/Collapse all tools|Fechar todas as tools/i");
  check(rowClose !== null, "a linha «fechar todas as tools» nao existe");
  const t3 = await openOf('.msg.tool');
  console.log(`   fechar todas: ${t3.open}/${t3.n} abertas`);
  check(t3.open === 0, "«fechar todas as tools» nao fechou tudo");
  const gap = await ev(`Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight)`);
  console.log(`   coluna ao fundo: a distancia ao fundo e ${gap}px`);
  check(gap <= 2, "uma accao em bloco com o leitor colado ao fundo descolou-o");

  // --- mid-list: the reader is not jumped
  const anch = await ev(`(() => {
    const target = [...chat.children].find(e => e.classList.contains('msg') && e.querySelector('summary'));
    target.scrollIntoView({ block: 'start', behavior: 'instant' });
    stickBottom = false;
    const b = target.getBoundingClientRect(), cr = chat.getBoundingClientRect();
    window.__anch = target;
    return { off: Math.round(b.top - cr.top), label: (target.querySelector('summary') || {}).textContent.trim().slice(0, 24) };
  })()`);
  await tapGlyph();
  await tapRow("/Expand all tools|Expandir todas as tools/i");
  const after = await ev(`(() => { const a = window.__anch; if (!a || !a.isConnected) return { off: -9999 };
    const b = a.getBoundingClientRect(), cr = chat.getBoundingClientRect();
    return { off: Math.round(b.top - cr.top) }; })()`);
  console.log(`   a bolha-âncora («${anch.label}») estava a ${anch.off}px do topo do chat e ficou a ${after.off}px`);
  check(Math.abs(after.off - anch.off) <= 3, "uma accao em bloco saltou o leitor que estava no meio da lista");

  // --- reasoning verbs + the «always show» option line
  await tapGlyph();
  const rowHide = await tapRow("/Hide all reasoning|Esconder todo o raciocinio/i");
  check(rowHide !== null, "o menu nao tem «esconder todo o raciocinio»");
  check(rowHide && rowHide.menuOpen, "o menu nao estava aberto ao tocar «esconder todo o raciocinio»")
  const r1 = await openOf('.msg.thinking');
  console.log(`   esconder raciocinio: ${r1.open}/${r1.n} abertas`);
  check(r1.open === 0, "«esconder todo o raciocinio» nao escondeu as bolhas do ecran");
  await ev(`(() => { const cb = document.getElementById('keepThink'); if (!cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change')); } return 1; })()`);
  await sleep(250);
  await tapGlyph();
  const hint = await ev(`[...document.querySelectorAll('#bulkMenu .kinfo')].map(e => e.textContent.trim()).join(' || ')`);
  console.log(`   com a opcao ligada: ${hint}`);
  check(/sempre visivel|always show reasoning/i.test(hint.normalize("NFD").replace(/[\u0300-\u036f]/g, "")),
        "com «raciocinio sempre visivel» ligado o menu nao avisa que as bolhas novas nascem abertas");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", windowsVirtualKeyCode: 27 });
  await ev(`(() => { const cb = document.getElementById('keepThink'); if (cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change')); } return 1; })()`);
  await sleep(200);

  // --- the cap: a huge session stops and says so
  await ev(`BULK_CAP = 1; chat.querySelectorAll('.msg.tool details').forEach(d => { d.open = false; }); 1`);
  await sleep(250);
  await ev(`bulkSet('tool', true)`);
  await sleep(350);
  const cap = await ev(`(() => {
    const open = [...chat.querySelectorAll('.msg.tool')].filter(e => e.querySelector('details').open).length;
    const line = [...chat.children].filter(e => e.dataset && e.dataset.kind === 'bulk').map(e => e.textContent.trim());
    BULK_CAP = 400;
    return { open, total: chat.querySelectorAll('.msg.tool').length, line };
  })()`);
  console.log(`   com BULK_CAP=1: ${cap.open}/${cap.total} abertas; linha: ${JSON.stringify(cap.line)}`);
  check(cap.open === 1, "o limite nao parou exatamente onde dizia");
  check(cap.line.length === 1 && /limite|limit/i.test(cap.line[0]), "o limite nao deu uma linha a dizer que parou");

  const errs = await ev(`window.__berr`);
  if (errs.length) console.log("   PAGE-ERR:", errs.join(" ; "));
  check(errs.length === 0, "a pagina lançou um erro durante o cenário bulk");
  console.log(`  ${bflag.length === 0
    ? "OK — four explicit verbs under one header glyph (the last control before the status in both chip states, costs the header nothing), the count line matches the real mix, the mark is the bubble's own marker (size and colour), a mouse opens by MOVING and only the mouse may close it, while a tap's compat tail can do neither, the menu is clamped inside the window at 320px, Esc/outside/choosing all close it, a bulk change survives the auto-close observer, pinned stays pinned, mid-list keeps its anchor, the cap stops and says so"
    : "PROBLEM — " + bflag.join(" ; ")}`);
}

if (want("drawer")) {
  // The two mirror swipes of the mobile drawer: a right swipe on #chat opens
  // it, a left swipe (from anywhere) closes it. REAL Input.dispatchTouchEvent
  // only — the ghost ✕ riding the panel and the inline transforms that must
  // die with the snap are exactly what broke before, and a synthetic
  // dispatchEvent never exercises the browser's hit-testing or its click.
  await ev(`window.__errs = []; window.addEventListener('error', e => { window.__errs.push(e.message + ' @ ' + (e.filename || '').split('/').pop() + ':' + e.lineno); });`);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  const geo = await ev(`(() => { const c = chat.getBoundingClientRect();
    return { cx: Math.round(c.x + c.width / 2), cy: Math.round(c.y + c.height / 2),
             w: $('sidebar').offsetWidth, mob: matchMedia('(max-width: 760px)').matches }; })()`);
  console.log(`  geometry       : mobile=${geo.mob}, chat center (${geo.cx},${geo.cy}), drawer width ${geo.w}`);
  const state = () => ev(`(() => { const sb = $('sidebar'), cm = $('closeMenu'), sc = $('scrim');
    return { open: sb.classList.contains('open'), scrim: sc.classList.contains('show'),
      scOp: sc.style.opacity, scTr: sc.style.transition,
      sbT: sb.style.transform, sbTr: sb.style.transition, cmT: cm.style.transform,
      cmTr: cm.style.transition, ghost: cm.classList.contains('ghost') }; })()`);
  const reset = async () => {
    await ev(`(() => { const sb = $('sidebar'), cm = $('closeMenu'), sc = $('scrim');
      sb.classList.remove('open'); sc.classList.remove('show');
      sb.style.transform = sb.style.transition = cm.style.transform = cm.style.transition = '';
      sc.style.opacity = sc.style.transition = '';
      cm.classList.remove('ghost'); closeSidebar(false); return 1; })()`);
    await sleep(260);
  };
  let tid = 0;
  const drag = async (from, to, steps) => {
    const id = ++tid;
    const pts = [];
    for (let i = 1; i <= steps; i++) pts.push({
      x: Math.round(from.x + (to.x - from.x) * i / steps),
      y: Math.round(from.y + (to.y - from.y) * i / steps) });
    await cdp("Input.dispatchTouchEvent", { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y, id }] });
    for (const p of pts) {
      await cdp("Input.dispatchTouchEvent", { type: 'touchMove', touchPoints: [{ x: p.x, y: p.y, id }] });
      await sleep(40);
    }
    const mid = await state();                       // sampled WHILE the finger is down
    await cdp("Input.dispatchTouchEvent", { type: 'touchEnd', touchPoints: [] });
    return mid;
  };
  const tap = async (pt) => {
    const id = ++tid;
    await cdp("Input.dispatchTouchEvent", { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y, id }] });
    await sleep(60);
    await cdp("Input.dispatchTouchEvent", { type: 'touchEnd', touchPoints: [] });
    await sleep(250);
  };
  const clean = (s) => s.sbT === '' && s.sbTr === '' && s.cmT === '' && s.cmTr === ''
    && s.scOp === '' && s.scTr === '' && !s.ghost;
  const txNum = (t) => { const m = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(t || ''); return m ? Number(m[1]) : null; };
  const opNum = (t) => (t === '' || t == null ? null : Number(t));

  // (a) a 10px nudge and a vertical-dominant diagonal must NOT open the drawer,
  //     and must leave no drag residue behind (they never arm the drag at all)
  await reset();
  const sShort = await drag({ x: geo.cx - 5, y: geo.cy }, { x: geo.cx + 6, y: geo.cy }, 2);
  await sleep(320);
  const afterShort = await state();
  const shortOk = !afterShort.open && !afterShort.scrim && clean(afterShort) && sShort.sbT === ''
    && !sShort.scrim;                               // a nudge that never arms darkens NOTHING
  await reset();
  const sDiag = await drag({ x: geo.cx, y: geo.cy - 40 }, { x: geo.cx + 45, y: geo.cy + 40 }, 4);
  await sleep(320);
  const afterDiag = await state();
  const diagOk = !afterDiag.open && !afterDiag.scrim && clean(afterDiag) && sDiag.sbT === '';

  // a 20% pull arms the drag (ghost ✕ glued to the panel, transform tracking)
  // but lands SHORT of 30% → springs back closed, every inline style cleaned
  await reset();
  const w = geo.w;
  const midBack = await drag({ x: geo.cx - 100, y: geo.cy }, { x: geo.cx - 100 + Math.round(w * 0.2), y: geo.cy }, 5);
  const followBack = midBack.ghost === true && midBack.sbT === midBack.cmT
    && midBack.sbTr === 'none' && midBack.cmTr === 'none'
    && txNum(midBack.sbT) !== null && txNum(midBack.sbT) > -w && txNum(midBack.sbT) < 0;
  // the scrim darkens WITH the pull: at 20% of the pull its opacity is ~0.2,
  // it is already shown, and no transition is lagging behind the finger
  const opBack = opNum(midBack.scOp);
  const scrimBack = midBack.scrim === true && midBack.scTr === 'none'
    && opBack !== null && opBack > 0.1 && opBack < 0.35;
  await sleep(350);
  const afterBack = await state();
  const backOk = followBack && scrimBack && !afterBack.open && !afterBack.scrim && clean(afterBack);

  // (a') past 30% it opens; after the snap neither the ghost nor an inline
  // transform may survive (the 220ms cleanup must have run)
  const midOpen = await drag({ x: geo.cx - 120, y: geo.cy }, { x: geo.cx - 120 + Math.round(w * 0.6), y: geo.cy }, 6);
  const followOpen = midOpen.ghost === true && midOpen.sbT === midOpen.cmT && txNum(midOpen.sbT) !== null;
  const opOpen = opNum(midOpen.scOp);                 // 60% pulled → ~0.6 dark already
  const scrimOpen = midOpen.scrim === true && opOpen !== null && opOpen > 0.45 && opOpen < 0.8;
  await sleep(380);
  const afterOpen = await state();
  const openOk = followOpen && scrimOpen && afterOpen.open === true && afterOpen.scrim === true && clean(afterOpen);
  console.log(`  open by swipe  : short ${shortOk ? 'kept shut' : 'OPENED?!'} | diagonal ${diagOk ? 'kept shut' : 'OPENED?!'} | 20% follow ${followBack ? 'ok' : 'BAD'}, scrim op ${opBack} → back ${!afterBack.open && clean(afterBack) ? 'shut+clean' : 'STUCK'} | 60% follow ${followOpen ? 'ok' : 'BAD'}, scrim op ${opOpen} → ${afterOpen.open ? 'open' : 'shut'}, clean ${clean(afterOpen)}`);

  // (b) with the drawer open: a 12px nudge never arms (the drawer stays open,
  //     no drag residue), and a 60% left swipe closes it — the ✕ rides the same
  //     transform (no ghost needed: the CSS sibling rule already shows it)
  const hy = await ev(`(() => { const r = document.querySelector('[data-i18n="active_session"]').getBoundingClientRect(); return Math.round(r.y + Math.min(10, r.height / 2)); })()`);
  await ev(`window.__cs = 0; window.__sh = 0;
    if (!window.__wrap) { window.__wrap = 1;
      const orig = closeSidebar; window.closeSidebar = (...a) => { window.__cs++; return orig(...a); };
      $('scrim').addEventListener('click', () => { window.__sh = (window.__sh || 0) + 1; }); }`);
  const sNudge = await drag({ x: 315, y: hy }, { x: 303, y: hy }, 2);
  await sleep(300);
  const afterNudge = await state();
  const nudgeOk = afterNudge.open && afterNudge.scrim && clean(afterNudge) && sNudge.sbT === '';
  const midClose = await drag({ x: 315, y: hy }, { x: 315 - Math.round(w * 0.6), y: hy }, 6);
  const followClose = midClose.sbT === midClose.cmT && midClose.sbTr === 'none'
    && txNum(midClose.sbT) !== null && midClose.ghost === false;
  // mirrored: pushing the panel closed fades the scrim ALONG with it, and the scrim is
  // not switched off under the slide — it is still shown while the snap runs (mid-probe
  // proves the ride, afterClose proves it is off and clean once the snap landed).
  // WHAT IS ASSERTED IS THE PAIR, NOT AN INSTANT. The old guard read «~0.4 left after a
  // 60% push» as a range, but this sample is taken from NODE between two touchmoves, so
  // which step it lands on is a race: a heavier page (another scenario's live bubbles
  // still in the app) lands one step behind and reads 0.5 — measured, `drawer` after
  // `tables`, red at HEAD and unrelated to any gesture change. One quantity carries this
  // gesture (openPx), so the honest guard is that the two readings of it agree:
  // opacity == (w + translateX) / w, whatever the phase.
  const opClose = opNum(midClose.scOp);
  const pushPx = txNum(midClose.sbT);
  const wantOp = pushPx === null ? null : (w + pushPx) / w;
  const scrimClose = midClose.scrim === true && midClose.scTr === 'none'
    && opClose !== null && wantOp !== null && pushPx <= -w * 0.2
    && Math.abs(opClose - wantOp) <= 0.03;
  await sleep(350);
  const afterClose = await state();
  const closeOk = followClose && scrimClose && afterClose.open === false
    && afterClose.scrim === false && clean(afterClose);
  const csAfterSwipe = await ev(`window.__cs`);        // the swipe itself closed (1)

  // (c) a real drag that springs BACK open (below 30%) still arms dragSuppress:
  //     the tap that follows the finger is the tail of the gesture, not a
  //     click. Tap the exposed strip of scrim ~150ms after the release: it must
  //     really reach the scrim (sh grows) while closeSidebar stays gated
  //     (cs frozen) and the drawer stays open
  await ev(`openSidebar(false); 1`); await sleep(300);
  await drag({ x: 315, y: hy }, { x: 315 - Math.round(w * 0.2), y: hy }, 5);
  await sleep(90);
  await tap({ x: 360, y: geo.cy });
  const afterSupTap = await ev(`({ cs: window.__cs, sh: window.__sh, open: $('sidebar').classList.contains('open') })`);
  const supOk = afterSupTap.sh >= 1 && afterSupTap.cs === csAfterSwipe && afterSupTap.open === true;

  // the same tap once dragSuppress has expired MUST reach the handler —
  // otherwise the check above passes for the wrong reason (no click at all)
  await sleep(500);
  await tap({ x: 360, y: geo.cy });
  const csAfterCtl = await ev(`window.__cs`);
  const ctlOk = csAfterCtl === afterSupTap.cs + 1;

  // (d') a sideways drag that starts INSIDE a table (or a code block) belongs to that
  //     box, not to the drawer — the reader was opening the sidebar while trying to
  //     slide a table across the phone (reported 2026-11-26, with the table scrollers).
  //     The rule is «the box wins WHEN it has somewhere to go», so it is proved by a
  //     CONTRAST: the same finger path, the same fixture, the box's scrollLeft the only
  //     thing that differs — mid-table the panel never moves, at the end of the box the
  //     very same drag is the swipe and the drawer opens. The contrast is also what
  //     proves the touch sequence reaches the app in that spot: a first case that only
  //     passes because the point fell under the fold would be a vacuous guard.
  await reset();
  const tf = await ev(`(() => {
    const NL = String.fromCharCode(10);
    const row = (n, wd) => '| ' + Array.from({ length: n }, (_, i) => wd + ' ' + (i + 1)).join(' | ') + ' |';
    const md = row(6, 'coluna numero') + NL + Array.from({ length: 6 }, () => '|---').join('') + '|' + NL + row(6, 'celula comprida numero');
    const el = addMsgMd('assistant', '', md, null);
    el.classList.add('scprobe');
    chat.scrollTop = chat.scrollHeight;            // the fixture must be ON SCREEN: a touch
    const b = el.querySelector('.mdscroll');       // point under the fold hits nothing
    b.scrollLeft = b.scrollWidth - b.clientWidth;  // at the RIGHT end: a right drag has room
    const r = b.getBoundingClientRect();
    const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
    const hit = document.elementFromPoint(cx, cy);
    window.__sc = [el];
    return { x: cx, y: cy, sl0: Math.round(b.scrollLeft),
             room: Math.round(b.scrollWidth - b.clientWidth),
             hit: hit ? (hit.tagName + '.' + hit.className) : null,
             inChat: !!hit && chat.contains(hit) }; })()`);
  const fixtureOk = tf.room > 200 && !!tf.inChat && tf.sl0 === tf.room;
  const midT = await drag({ x: tf.x - 80, y: tf.y }, { x: tf.x + 80, y: tf.y }, 5);
  await sleep(320);
  const tBox = await ev(`(() => { const b = document.querySelector('.scprobe .mdscroll');
    return { sl: Math.round(b.scrollLeft), open: $('sidebar').classList.contains('open'),
             sc: $('scrim').classList.contains('show') }; })()`);
  // the box really moved under the finger (headless DOES drive a native touch scroll
  // for a nested scroller — measured: 145px of a 160px pull)
  const boxOk = !tBox.open && !tBox.sc && midT.sbT === '' && tf.sl0 - tBox.sl > 40;
  // the same drag with the box at its LEFT end (no room that way) IS the swipe
  await ev(`(() => { document.querySelector('.scprobe .mdscroll').scrollLeft = 0; return 1; })()`);
  const midEnd = await drag({ x: tf.x - 80, y: tf.y }, { x: tf.x + 80, y: tf.y }, 5);
  await sleep(380);
  const tEnd = await ev(`(() => { const b = document.querySelector('.scprobe .mdscroll');
    return { sl: Math.round(b.scrollLeft), open: $('sidebar').classList.contains('open'),
             sc: $('scrim').classList.contains('show') }; })()`);
  const endOk = tEnd.open === true && tEnd.sc === true && midEnd.sbT !== '' && tEnd.sl === 0;
  console.log(`  drag in a table: fixture ${JSON.stringify(tf)} (room ${tf.room}px, the point hits ${JSON.stringify(tf.hit)} inside #chat)`);
  console.log(`                   with room (at ${tf.sl0}): drawer ${tBox.open ? 'OPENED?!' : 'stays shut'}, scrim ${tBox.sc ? 'shown?!' : 'off'}, panel while dragging ${JSON.stringify(midT.sbT)} (want shut/off/"") — the box itself read ${tBox.sl}px (want ≥40px less — the box took the gesture)`);
  console.log(`                   at its end (at 0):     drawer ${tEnd.open ? 'opens (good)' : 'STILL SHUT?!'}, scrim ${tEnd.sc}, panel while dragging ${txNum(midEnd.sbT)}px (want open/shown/a number)`);
  await ev(`(() => { (window.__sc || []).forEach(e => e.remove()); window.__sc = []; return 1; })()`);
  await reset();

  // (d'2) the SAME contrast for a code block (2026-11-26): the rule is «the box under the
  //     finger that has somewhere to go», not «a table», and a code block is what a reader
  //     actually drags. Same finger path, scrollLeft the only difference. It lives HERE,
  //     after the table probe has fully finished, on purpose: a fixture created in the
  //     middle of a position-sensitive probe pushes the first probe's own touch point off
  //     its box (measured: the table's point ended up hitting the new CODE element, and the
  //     table read as an app regression for ten minutes).
  const cbf = await ev(`(() => { const BT = String.fromCharCode(96);
    const src = 'function alinhamento(head, aside) { return aside.scrollLeft += head.getBoundingClientRect().top - aside.getBoundingClientRect().top; } // a cauda so existe para o lado';
    const el = addMsgMd('assistant', '', BT.repeat(3) + String.fromCharCode(10) + src + String.fromCharCode(10) + BT.repeat(3), null);
    el.classList.add('cbprobe2');
    chat.scrollTop = chat.scrollHeight;
    const b = el.querySelector('.prebox > pre');
    b.scrollLeft = b.scrollWidth - b.clientWidth;
    const r = b.getBoundingClientRect();
    const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
    const hit = document.elementFromPoint(cx, cy);
    window.__cbx = [el]; window.__cbp = { x: cx, y: cy };
    return { room: Math.round(b.scrollWidth - b.clientWidth), sl0: Math.round(b.scrollLeft),
             hit: hit ? (hit.tagName + '.' + hit.className) : null, inChat: !!hit && chat.contains(hit) }; })()`);
  // a position probe must ASSERT its own position — the lesson that made this half exist
  const cbFixOk = !!cbf && cbf.room > 200 && cbf.inChat === true && cbf.sl0 === cbf.room;
  const cbPt = await ev(`window.__cbp`);
  const midC = await drag({ x: cbPt.x - 80, y: cbPt.y }, { x: cbPt.x + 80, y: cbPt.y }, 5);
  await sleep(320);
  const cBox = await ev(`(() => { const b = document.querySelector('.cbprobe2 .prebox > pre');
    const w = b.closest('.prebox');
    return { sl: Math.round(b.scrollLeft), open: $('sidebar').classList.contains('open'),
             sc: $('scrim').classList.contains('show'),
             fr: w.style.getPropertyValue('--fader'), fl: w.style.getPropertyValue('--fadel'),
             band: getComputedStyle(w.querySelector('.tfade:not(.l)')).display }; })()`);
  const cbBoxOk = cbFixOk && !cBox.open && !cBox.sc && midC.sbT === '' && cbf.sl0 - cBox.sl > 40;
  await ev(`(() => { document.querySelector('.cbprobe2 .prebox > pre').scrollLeft = 0; return 1; })()`);
  const midCE = await drag({ x: cbPt.x - 80, y: cbPt.y }, { x: cbPt.x + 80, y: cbPt.y }, 5);
  await sleep(380);
  const cEnd = await ev(`(() => { const b = document.querySelector('.cbprobe2 .prebox > pre');
    return { sl: Math.round(b.scrollLeft), open: $('sidebar').classList.contains('open'),
             sc: $('scrim').classList.contains('show') }; })()`);
  const cbEndOk = cEnd.open === true && cEnd.sc === true && midCE.sbT !== '' && cEnd.sl === 0;
  console.log(`  drag num codigo: fixture ${JSON.stringify(cbf)} (ponto ${JSON.stringify(cbPt)}, hit ${cbf && cbf.hit}, dentro de #chat ${cbf && cbf.inChat})`);
  console.log(`                   com quarto: drawer ${cBox.open ? 'ABRIU?!' : 'fica fechado'}, scrim ${cBox.sc ? 'visivel?!' : 'off'}, painel a meio ${JSON.stringify(midC.sbT)} (want fechado/off/"") — a caixa leu ${cBox.sl}px (want ≥40px menos que os ${cbf.sl0} do fim), banda ${cBox.band} --fader ${cBox.fr} --fadel ${cBox.fl}`);
  console.log(`                   na beira (0): drawer ${cEnd.open ? 'abre (bom)' : 'CONTINUA FECHADO?!'}, scrim ${cEnd.sc}, painel a meio ${txNum(midCE.sbT)}px`);
  console.log(`    FLAGS codigo: ${Object.entries({ cbFixOk, cbBoxOk, cbEndOk, cBox, cEnd, midC: midC.sbT, midCE: midCE.sbT }).map(([k, v]) => k + '=' + (typeof v === 'object' ? JSON.stringify(v) : v)).join(' ')}`);
  await ev(`(() => { (window.__cbx || []).forEach(e => e.remove()); window.__cbx = []; window.__cbp = null; return 1; })()`);
  await reset();

  // (d) after the closing snap everything is clean again (no ghost, no inline
  //     transform/transition on the panel or the ✕)
  await sleep(400);
  const fin = await state();
  const cleanOk = fin.open === false && clean(fin);
  console.log(`  close by swipe: nudge ${nudgeOk ? 'kept open' : 'CHANGED?!'} | 60% ✕ follows ${followClose ? 'ok' : 'BAD'}, painel a meio ${pushPx}px de -${w}px → scrim ESPERADO ${wantOp && wantOp.toFixed(3)} e lido ${opClose} (want |dif| <= 0.03; a amostra do meio é uma CORRIDA entre dois touchmoves, por isso o par bate, o instantâneo não) → ${afterClose.open ? 'STILL OPEN' : 'closed'}, scrim off=${afterClose.scrim === false}, clean ${clean(afterClose)}`);
  console.log(`  20% snap-back : stays ${afterSupTap.open ? 'open (good)' : 'CLOSED?!'} — then tap at +150ms: scrim clicks ${afterSupTap.sh}, closeSidebar calls ${afterSupTap.cs} (want ${csAfterSwipe})`);
  console.log(`  control tap   : after the 400ms gate → closeSidebar calls ${csAfterCtl} (want ${afterSupTap.cs + 1}), final state clean=${cleanOk}`);
  const errs = await ev("window.__errs || []");
  console.log(`  page errors   : ${errs.length ? errs.join(' ; ') : 'none'}`);
  await cdp("Emulation.clearDeviceMetricsOverride");
  await reset();
  await sleep(200);
  console.log("  drawer flags : " + Object.entries({ cbFixOk, cbBoxOk, cbEndOk, shortOk, diagOk, backOk, openOk, nudgeOk, closeOk, supOk, ctlOk, boxOk, endOk, cleanOk, errs: errs.length }).map(([k, v]) => k + '=' + v).join(' '));
  console.log(`  ${cbBoxOk && cbEndOk && cbFixOk && shortOk && diagOk && backOk && openOk && nudgeOk && closeOk && supOk && ctlOk && boxOk && endOk && cleanOk && errs.length === 0 ? "OK — both swipes track the finger, snap at 30%, the ✕ rides as a ghost, nothing inline survives, the tap after a drag is suppressed, a table AND a code block keep their own sideways drag" : "PROBLEM — see the flags above"}`);
}

if (want("windows")) {
  // TWO WINDOWS, ONE PI — the README promises that the phone and the PC can hold the same
  // session and that you can take over on the other device without a refresh. Three facts
  // carry that promise and, until this scenario, NONE of them had a guard:
  //   (1) every pi event reaches EVERY window (the EventHub broadcast on the server);
  //   (2) a prompt typed in one window is echoed into the other, with its images, and the
  //       sending window ignores its own echo (the echo is tagged with the window id);
  //   (3) a second window being alive changes nothing about what the first one sees.
  // This scenario talks to the SERVER, never to handlePiEvent: injecting an event inside one
  // page proves nothing about a broadcast it never had to cross. Second sandbox, own port,
  // pi_bin = tools/pi_settle.py — the only stand-in that settles, so a real turn crosses the
  // real bridge (agent_start / agent_settled) while two pages watch it.
  const W2 = PORT + 21;
  const boxw = mkdtempSync("/tmp/webpi_uitest_");
  cpSync(path.join(ROOT, "server.py"), path.join(boxw, "server.py"));
  cpSync(path.join(ROOT, "static"), path.join(boxw, "static"), { recursive: true });
  mkdirSync(path.join(boxw, "sessions")); mkdirSync(path.join(boxw, "proj"));
  writeFileSync(path.join(boxw, "config.json"), JSON.stringify({
    host: "127.0.0.1", port: W2, sessions_dir: path.join(boxw, "sessions"),
    push: { enabled: false, vapid_key: path.join(boxw, "vapid.pem") },
    pi_bin: path.join(ROOT, "tools", "pi_settle.py") }));
  const srvW = spawn("python3", [path.join(boxw, "server.py")], { cwd: boxw, stdio: "ignore" });
  process.on("exit", () => { try { srvW.kill(); } catch {} });
  let upW = false;
  for (let i = 0; i < 40; i++) { await sleep(250);
    const r = await fetch(`http://127.0.0.1:${W2}/api/status`).catch(() => null);
    if (r?.ok) { upW = true; break; } }
  // a second CDP target = a second window. The harness drives the first page through `ev`;
  // this opens more pages of its own (own WebSocket, own evaluate), because the claim is
  // about what another WINDOW receives.
  const openWindow = async (url) => {
    let t = null;
    for (let i = 0; i < 30 && !t; i++) {
      try { t = await (await fetch(`http://127.0.0.1:${PORT + 1}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json(); } catch {}
      if (!t) await sleep(200);
    }
    if (!t || !t.webSocketDebuggerUrl) return null;
    const w = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { w.onopen = res; w.onerror = rej; });
    let wid = 0; const pend = new Map();
    w.onmessage = (m) => { const o = JSON.parse(m.data); if (o.id && pend.has(o.id)) { pend.get(o.id)(o); pend.delete(o.id); } };
    const e2 = async (expr) => {
      // unwrap exactly like the harness's own `ev`: a CDP response nests the evaluate result
      // one level deeper than the method's output name (r.result.result), and reading the
      // wrong level returns undefined for EVERY probe — a scenario that silently measures
      // nothing, which is the failure mode AGENTS warns about
      const o = await new Promise((res) => { const i = ++wid; pend.set(i, res);
        w.send(JSON.stringify({ id: i, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true, awaitPromise: true } })); });
      if (o.error) return { __err: 'CDP: ' + o.error.message };
      const r = o.result ?? o;
      if (r.exceptionDetails) return { __err: (r.exceptionDetails.exception?.description || "").slice(0, 160) };
      return r.result?.value; };
    return { id: t.id, e: e2, close: () => { try { w.close(); } catch {}
      fetch(`http://127.0.0.1:${PORT + 1}/json/close/${t.id}`).catch(() => {}) } };
  };
  const A = upW ? await openWindow(`http://127.0.0.1:${W2}/`) : null;
  await sleep(1200);
  const B = upW ? await openWindow(`http://127.0.0.1:${W2}/`) : null;
  await sleep(1500);
  const MARK = "ECOMARK " + Date.now(), MARK2 = "ECOSTEER " + Date.now();
  const seen = (win, text) => win.e(`(() => { const m = [...document.querySelectorAll('#chat .msg.user')]
      .filter(e => (e.querySelector('.md')?.textContent || '').includes(${JSON.stringify(text)}));
    // the LABEL is read as the key the app stamped (putLbl → data-lbl), not as its text:
    // «user · steer» begins with «user» in English, so a text compare cannot tell them apart,
    // and a key compare also holds when the sandbox speaks the other language
    return { n: m.length, who: m.map(e => e.querySelector('.who')?.textContent || ''),
             lbl: m.map(e => e.querySelector('.who')?.dataset?.lbl || ''),
             imgs: m.map(e => e.querySelectorAll('img.att').length),
             streaming: (typeof streaming !== 'undefined' && streaming) } })()`);
  let sawBusyB = false, turnB = [], turnA = [], wordsB = [];
  if (A && B) {
    // Count the events each WINDOW was handed, rather than watching the busy line: pi_settle
    // emits agent_start and agent_settled back to back, so a 250ms poll can NEVER catch
    // streaming===true — the transient state is outside the measurement window, and a probe
    // that cannot see its own precondition reads as «the app lost it». The counter is the
    // honest instrument: it records what the link delivered to this page.
    const TAP = `(() => { if (window.__tap) return 1; window.__tap = [];
      const real = handlePiEvent;
      window.handlePiEvent = (e) => { __tap.push(e.type + (e.event ? ':' + e.event : '')); return real(e); };
      return 1; })()`;
    await A.e(TAP); await B.e(TAP);
    // window A opens the session (one bridge, ONE pi process — B must follow it, not start
    // its own)
    await A.e(`document.getElementById('pathInput').value=${JSON.stringify(path.join(boxw, "proj"))};
               document.getElementById('goBtn').click(); 1`);
    await sleep(700);
    await A.e(`document.getElementById('newSessBtn').click(); 1`);
    await sleep(900);
    // A types, through the real composer door, with a staged image — the object the 📎 path
    // fills is the object the prompt carries, so seeding it is the app's own state, not a
    // invented payload (1x1 px PNG, the smallest thing that is a real image)
    await A.e(`attachImgs.push({data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
               mimeType:'image/png', name:'p.png'}); renderChips();
               document.getElementById('input').value=${JSON.stringify(MARK)}; send('prompt'); 1`);
    for (let i = 0; i < 24 && !sawBusyB; i++) {            // B never typed anything, yet the
      await sleep(250);                                    // turn must reach it: the busy line
      if (await B.e(`streaming`)) sawBusyB = true; }       // is the visible proof
    await sleep(1200);
    // and a STEER: same echo door, different words in the header
    await A.e(`postCommand({type:'steer', message:${JSON.stringify(MARK2)}, _client: CLIENT_ID}); 1`);
    await sleep(1500);
    turnB = (await B.e(`__tap || []`)) || [];
    turnA = (await A.e(`__tap || []`)) || [];
    wordsB = await B.e(`[T('who_user'), T('who_user_steer')]`);   // read BEFORE the window is
  } else { await sleep(500); }                                    // closed: a closed page
                                                                 // answers nothing
  const a1 = A && await seen(A, MARK), b1 = B && await seen(B, MARK);
  const a2 = A && await seen(A, MARK2), b2 = B && await seen(B, MARK2);
  const settledB = B && await B.e(`streaming`);
  if (A) A.close(); if (B) B.close();
  srvW.kill(); if (!KEEP) { try { rmSync(boxw, { recursive: true, force: true }); } catch {} }
  const words = wordsB || [];
  const okUp = !!(A && B);
  const echoB = b1?.n === 1;                                   // it arrived in the other window
  const imgB = (b1?.imgs || []).length === 1 && b1.imgs[0] >= 1; // the image rode the echo
  const ownA = a1?.n === 1;                                   // and A did NOT get a second copy
  // compare against the page's OWN words (T), never a literal: it holds in either language,
  // and for the steer it proves the echo picked the steer key, not just similar text. The
  // header's textContent also carries the ⋯ (it lives inside the header), hence startsWith.
  const whoOk = (b1?.lbl || [])[0] === 'who_user' && (a1?.lbl || [])[0] === 'who_user';
  const steerOk = b2?.n === 1 && a2?.n === 0 && (b2?.lbl || [])[0] === 'who_user_steer';
  const streamOk = turnB.includes("agent_start") && turnB.includes("agent_settled")
                   && turnA.includes("agent_start") && settledB === false;
  console.log("two windows, one pi (server broadcast, not page injection)");
  console.log(`  windows up            : ${okUp} (want true) · sandbox ${W2} up=${upW}`);
  console.log(`  in the OTHER window B : ${JSON.stringify(b1)} (want n=1, one img.att)`);
  console.log(`  in the sending  A     : ${JSON.stringify(a1)} (want n=1 — its own echo ignored)`);
  console.log(`  header words agree    : A=${JSON.stringify(a1?.who)} B=${JSON.stringify(b1?.who)}`);
  console.log(`  a steer echoed to B   : ${JSON.stringify(b2)} · not re-added in A: ${JSON.stringify(a2)} (want n=1 / n=0)`);
  console.log(`  pi's turn, as delivered: B got ${JSON.stringify(turnB.filter(t => /agent_/.test(t)))} (want agent_start+agent_settled) · A got ${JSON.stringify(turnA.filter(t => /agent_/.test(t)))} · B idle at the end: ${settledB === false}`);
  console.log(`  (the busy line was caught by the poll: ${sawBusyB} — informational only, pi_settle settles before a 250ms poll can see it)`);
  console.log(`  the page's own words   : who_user=${JSON.stringify(words[0])} who_user_steer=${JSON.stringify(words[1])}`);
  console.log(`  label keys stamped     : own A=${JSON.stringify(a1?.lbl)} echo B=${JSON.stringify(b1?.lbl)} steer B=${JSON.stringify(b2?.lbl)} (want who_user / who_user / who_user_steer)`);
  // the flags, always printed — green runs included, so a red run has something to be
  // compared against (a verdict of seven conjunctions with no flags is a PROBLEM nobody can
  // act on: the same lesson the `net` scenario learned the hard way)
  console.log(`  flags up/echo/img/own/who/steer/stream: ${[okUp, echoB, imgB, ownA, whoOk, steerOk, streamOk].join('/')}`);
  console.log(`  ${okUp && echoB && imgB && ownA && whoOk && steerOk && streamOk ? "OK — a prompt typed in one window lands in the other with its images and the same header words, the sender never gets a second copy, a steer keeps its own words, and pi's stream reaches every window (take over on the other device without a refresh)" : "PROBLEM — echo missing/doubled, images lost, header words disagree, or a window is not seeing the turn"}`);
}

if (want("favs")) {
  // The reader's own folders. What the feature lives on is a PAIR, and both halves are
  // asserted: the list is the SERVER's (config.json inside the sandbox, re-adopted after
  // a real page reload — so nothing in localStorage is carrying it), and the page is
  // only ever what the last answer said. Plus the doors: the star of the folder you are
  // IN, a favourite row that navigates AND lines the panel up, an ✕ that removes the
  // star and never the folder, a caption that does not exist when there is nothing to
  // show, a folder that outlived its own star, and a path that survives a language
  // swap because it is not chrome we draw.
  const FD = path.join(box, 'favproj');
  const A = path.join(FD, 'alfa'), B = path.join(FD, 'bravo'), GONE = path.join(FD, 'sumiu');
  for (const d of [A, B, GONE]) mkdirSync(d, { recursive: true });
  // A gets 20 children, not 6: the alignment guard below asserts the «does not fit» half
  // of the pair (2026-11-27), and at 390x700 the crossing point is ~16 rows (row ≈36px,
  // section without rows ≈160px). The «fits, so the scroll stays put» half is measured by
  // `side` in both tiers; here it would only re-run the same probe on another fixture.
  for (let i = 0; i < 20; i++) mkdirSync(path.join(A, 'sub_' + i), { recursive: true });
  const cfgNow = () => { try { return JSON.parse(readFileSync(path.join(box, 'config.json'), 'utf8')); }
                         catch (e) { return { favs: 'NO CONFIG IN THE SANDBOX' }; } };

  const favState = `(async () => {
    const head = document.getElementById('favsHead'), list = document.getElementById('favList');
    const rows = [...list.querySelectorAll('.entry.fav')];
    const btn = document.getElementById('favBtn'), prow = document.getElementById('curRow');
    const as = document.getElementById('sidebar'), ar = as.getBoundingClientRect();
    const hr = document.getElementById('dirsHead').getBoundingClientRect();
    const pr = prow.getBoundingClientRect(), inp = document.getElementById('pathBtn').getBoundingClientRect();
    const bb = btn.getBoundingClientRect();
    const sys = [...chat.querySelectorAll('.msg.system')];
    return { pressed: btn.getAttribute('aria-pressed'), btnLbl: btn.getAttribute('aria-label'),
             lblIsOurs: btn.getAttribute('aria-label') === T('fav_add')
                     || btn.getAttribute('aria-label') === T('fav_remove'),
             rows: rows.length, paths: rows.map((r) => r.dataset.path),
             cur: rows.map((r) => r.getAttribute('aria-current')),
             xLbl: rows.map((r) => { const b = r.querySelector('.favx'); return b && b.getAttribute('aria-label'); }),
             count: document.getElementById('favCount').textContent,
             headHidden: head.hidden, listHidden: list.hidden,
             favsHead: head.querySelector('[data-i18n]').textContent, wantFavs: T('favs'),
             nowHead: document.getElementById('dirNowHead').textContent, wantNow: T('dir_now'),
             wantX: T('fav_remove'),
             wantAdd: T('fav_add'), wantRem: T('fav_remove'), wantTap: T('path_tap'),
             pathTxt: document.getElementById('pathTxt').textContent,
             dirRows: document.querySelectorAll('#dirList .entry').length,
             // every folder row carries its own star, and the row height must not grow: three
             // kinds of row (the current-folder line, a folder row, a favourite row) paint at
             // ONE height, each star sits in its own band and never under the name
             rowStars: [...document.querySelectorAll('#dirList .entry')].map((r) => {
               const b = r.querySelector('.rowstar'); if (!b) return { star: false };
               const br = b.getBoundingClientRect(), nr = r.querySelector('.nm').getBoundingClientRect();
               const sv = (b.querySelector('svg') || b).getBoundingClientRect();
               return { star: true, pressed: b.getAttribute('aria-pressed'), p: r.dataset.path,
                        lbl: b.getAttribute('aria-label'), inRow: r.contains(b),
                        h: Math.round(r.getBoundingClientRect().height),
                        // o par: a CAIXA do botão (que tem 6px de padding transparente) e a
                        // TINTA (o svg). O que não pode sobrepor-se ao nome é a tinta; a caixa
                        // encosta-se ao limite da coluna de texto, que é de propósito.
                        clear: Math.round(br.left - nr.right), ink: Math.round(sv.left - nr.right),
                        name: nr.right };
             }),
             curH: Math.round(pr.height), dirH: (() => { const f = document.querySelector('#dirList .entry');
               return f ? Math.round(f.getBoundingClientRect().height) : null; })(),
             favH: (() => { const f = document.querySelector('#favList .entry.fav');
               return f ? Math.round(f.getBoundingClientRect().height) : null; })(),
             hand: getComputedStyle(document.getElementById('pathBtn')).cursor,
             tip: document.getElementById('pathBtn').title,
             align: Math.round(hr.top - ar.top), st: Math.round(as.scrollTop),
             // the app's own decision input, measured the way the app measures it: the
             // PAINTED box of the directories section vs the panel's window (never rows ×
             // row-height — at the wide tier #dirList is capped at 26vh and owns a bar)
             secH: (() => { const s = document.getElementById('dirsHead').closest('section');
               return s ? Math.round(s.getBoundingClientRect().height) : null; })(),
             vh: as.clientHeight,
             fits: (() => { const s = document.getElementById('dirsHead').closest('section');
               return s ? s.getBoundingClientRect().height <= as.clientHeight : null; })(),
             // the NEW anchor: the «Diretório atual» caption, and what has to fit is the
             // caption plus the list under it, both as PAINTED boxes (a capped #dirList
             // paints its visible height, not its scrollHeight)
             capNow: Math.round(document.getElementById('dirNowHead').getBoundingClientRect().top - ar.top),
             cat: Math.round(document.getElementById('dirList').getBoundingClientRect().bottom
                             - document.getElementById('dirNowHead').getBoundingClientRect().top),
             catFits: (document.getElementById('dirList').getBoundingClientRect().bottom
                       - document.getElementById('dirNowHead').getBoundingClientRect().top) <= as.clientHeight,
             clearRow: (() => { const cm = document.getElementById('closeMenu'),
                                  f = document.getElementById('curRow');
               if (!cm || !f || getComputedStyle(cm).display === 'none') return true;
               return f.getBoundingClientRect().top >= cm.getBoundingClientRect().bottom; })(),
             clearX: (() => { const cm = document.getElementById('closeMenu'), pr = document.getElementById('curRow');
               if (!cm || !pr || getComputedStyle(cm).display === 'none') return true;
               return pr.getBoundingClientRect().top >= cm.getBoundingClientRect().bottom; })(),
             max: Math.round(as.scrollHeight - as.clientHeight),
             rowH: Math.round(pr.height), inpH: Math.round(inp.height), btnW: Math.round(bb.width),
             btnInside: bb.left >= pr.left - 1 && bb.right <= pr.right + 1
                     && bb.top >= pr.top - 1 && bb.bottom <= pr.bottom + 1,
             padRight: getComputedStyle(prow).paddingRight,
             rowR: Math.round(prow.getBoundingClientRect().right),
             secR: Math.round(prow.parentElement.getBoundingClientRect().right),
             docX: Math.round(document.documentElement.scrollWidth - window.innerWidth),
             lastNotice: sys.length ? sys[sys.length - 1].textContent.trim().slice(-String(T('srv_nonexistent')).length) : null,
             wantGone: T('srv_nonexistent') };
          })()`;
  // «cada directório favorito fica na mesma linha da estrela» — a pergunta do utilizador,
  // medida: o marcador, o caminho e o ✕ têm de partilhar a MESMA linha (o caminho cortado
  // com elipse), e a linha não pode ter mais de uma altura de texto. O `.nm` herda
  // `display: block` de `.entry .nm` (das linhas de sessão), que é exatamente o que faria
  // o caminho CAIR para a linha de baixo — por isso esta bandeira existe.
  const lineGeo = `(() => { const r = document.querySelector('#favList .entry.fav');
    if (!r) return null;
    const st = r.querySelector('.favstar'), nm = r.querySelector('.nm'), x = r.querySelector('.favx');
    const R = (e) => { const b = e.getBoundingClientRect();
      return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top),
               b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
    const a = R(st), b = R(nm), c = R(x);
    return { rowDisplay: getComputedStyle(r).display, nmDisplay: getComputedStyle(nm).display,
             rowH: Math.round(r.getBoundingClientRect().height), star: a, nm: b, x: c,
             sameLine: b.t >= a.t - 6 && b.b <= a.b + 6 && a.r <= b.l,
             starCY: Math.round((a.t + a.b) / 2), nmCY: Math.round((b.t + b.b) / 2),
             xCY: Math.round((c.t + c.b) / 2), nmChars: nm.textContent.length,
             nmCut: nm.scrollWidth > nm.clientWidth };
  })()`;
  const readGeo = () => ev(lineGeo, true);
  const read = () => ev(favState, true);
  const goTo = async (p) => {
    await ev(`(async () => { const f = document.getElementById('pathInput');
      f.value = ${JSON.stringify(p)}; document.getElementById('goBtn').click();
      await new Promise((r) => setTimeout(r, 900)); return 1; })()`);
    await sleep(250);
  };
  // the panel is lined up BY THE HARNESS, not by revealDirPanel(): the rule under test is
  // «align only when the section is taller than the window», so a helper that brought the
  // row into view with revealDirPanel would silently depend on the rule it is about to tap
  // — with a short folder (an empty favourite) it would no-op, the row would sit under the
  // drawer's ✕ or off-screen, and the tap would fail on an app that behaved (measured the
  // first run after the rule changed: 11 of 12 flags false, all from one tap at y=43, which
  // is inside the ✕'s circle). Same two moves the app performs, and the SAME clearance: the
  // head to the edge, then push DOWN until the control starts below the ✕'s bottom.
  const parkFor = async (sel) => ev(`(() => { const as = document.getElementById('sidebar'),
      h = document.getElementById('dirNowHead'), x = document.getElementById('closeMenu');
    as.scrollTop += h.getBoundingClientRect().top - as.getBoundingClientRect().top;
    const want = () => { const e = document.querySelector(${JSON.stringify(sel)});
      if (!e) return { missing: true };
      const b = e.getBoundingClientRect(), ar = as.getBoundingClientRect();
      const xr = (x && getComputedStyle(x).display !== 'none') ? x.getBoundingClientRect() : null;
      const limit = Math.max(ar.top, xr ? xr.bottom + 6 : -1e9);
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), vh: as.clientHeight,
               need: b.top < limit ? Math.round(limit - b.top) + 1 : 0 }; };
    let w = want(), tries = 0;
    while (w && !w.missing && w.need > 0 && tries < 6) {
      as.scrollTop = Math.max(0, as.scrollTop - w.need); w = want(); tries++;
    }
    return w; })()`, true);
  // a tap at the element's OWN centre, established after the panel is lined up (a point
  // measured while the section is scrolled away lands on some other row — the trap the
  // sidebar scenario documents)
  const tapEl = async (sel) => {
    const pk = await parkFor(sel); if (pk) console.log('    (park ' + sel + ' = ' + JSON.stringify(pk) + ')');
    await sleep(200);
    const pt = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)});
      if (!e) return { err: 'no such element' };
      const b = e.getBoundingClientRect();
      if (b.top < 4 || b.bottom > window.innerHeight - 4) return { err: 'offscreen ' + Math.round(b.top) + '/' + Math.round(b.bottom) };
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`, true);
    if (!pt || pt.x === undefined) return pt || { err: 'no point' };
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, id: 31 }] });
    await sleep(70);
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(500);
    return pt;
  };
  const tapRow = async (p, alignFirst) => {   // the row's TEXT column, never its right end
    if (alignFirst !== false) {
      await parkFor(`#favList .entry.fav[data-path=${JSON.stringify(p)}]`); await sleep(200);
    }
    const pre2 = await ev(`(() => { const a = document.getElementById('sidebar');
        const hr = document.getElementById('dirsHead').getBoundingClientRect(), ar = a.getBoundingClientRect();
        return { st: Math.round(a.scrollTop), align: Math.round(hr.top - ar.top) }; })()`);
    console.log('    (tapRow: o painel mesmo antes do toque=' + JSON.stringify(pre2) + ')');
    const pt = await ev(`(() => { const r = [...document.querySelectorAll('#favList .entry.fav')]
        .find((e) => e.dataset.path === ${JSON.stringify(p)});
      if (!r) return { err: 'no such favourite row' };
      const b = r.getBoundingClientRect();
      if (b.top < 4 || b.bottom > window.innerHeight - 4) return { err: 'offscreen' };
      return { x: Math.round(b.left + 30), y: Math.round(b.top + b.height / 2) }; })()`, true);
    if (!pt || pt.x === undefined) return pt || { err: 'no point' };
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, id: 33 }] });
    await sleep(70);
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(700);
    const post2 = await ev(`(() => { const a = document.getElementById('sidebar');
        const hr = document.getElementById('dirsHead').getBoundingClientRect(), ar = a.getBoundingClientRect();
        return { st: Math.round(a.scrollTop), align: Math.round(hr.top - ar.top) }; })()`);
    console.log('    (tapRow: logo a seguir ao toque=' + JSON.stringify(post2) + ')');
    return pt;
  };

  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  await ev(`openSidebar(false); 1`); await sleep(300);
  await goTo(A);
  const s0 = await read();
  const tStar = await tapEl('#favBtn');
  const s1 = await read();
  const cfg1 = cfgNow();
  // the narrow tier: a path this long must be cut with an ellipsis, never grow the page
  await cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  const sNarrow = await read();
  // both geographies back to back, while the list still HAS a row: measuring the narrow
  // tier later used to find no row at all (the ✕ steps before it had already emptied the
  // list), and a `null` in a flag reads like an app bug instead of a probe out of order
  const geoPhone = await readGeo();
  await cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  const geoNarrow = await readGeo();
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  // o outro nível: a regra não é de nível, por isso «uma linha nos dois níveis» precisa de
  // uma medição na janela larga também (ali a barra lateral vem expandida de fábrica)
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const geoWide = await readGeo();
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  // the reload: the server still knows it, the page knew nothing
  await ev(`location.reload(); 1`);
  const back = await pageReady("favs");
  let bootWait = 0, bootDir = null;
  while (bootWait < 10) { bootDir = await ev(`document.getElementById('pathTxt').textContent`);
    if (bootDir === A) break; await sleep(300); bootWait++; }
  await ev(`openSidebar(false); 1`); await sleep(400);
  const s2 = await read();
  const cfg2 = cfgNow();
  // the boot browse may have landed on the RUNNING bridge's folder (that is the app's
  // rule: the running pi wins over storage), so the star's own state is read after
  // going back into the favourite — the point is that the page re-derives it from the
  // server's answer, with nothing of its own kept across the reload
  await goTo(A);
  const s2b = await read();
  await goTo(B);
  const tStar2 = await tapEl('#favBtn');
  const s3 = await read();
  // ── uma estrela em CADA fileira de pasta (o pedido de 2026-11-27: «em todas, como dizes» —
  // vazia para pôr, cheia para tirar). O que isto tem de provar são três coisas separadas:
  // que a estrela LÁ ESTÁ em todas as fileiras (não só nas favoritas), que um toque real nela
  // escreve no servidor SEM navegar para a pasta, e que a segunda estrela a tira.
  await goTo(A);
  const rs0 = await read();
  const sub7 = path.join(A, 'sub_7');
  const starPt = await ev(`(() => { const r = [...document.querySelectorAll('#dirList .entry')]
      .find((e) => (e.dataset.path || '').endsWith('/sub_7'));
    if (!r) return null; const b = r.querySelector('.rowstar'); if (!b) return null;
    const q = b.getBoundingClientRect();
    return { x: Math.round(q.left + q.width / 2), y: Math.round(q.top + q.height / 2),
             p: r.dataset.path }; })()`);
  // o ponto é relido ANTES de cada toque: a primeira estrela acrescenta uma linha à lista de
  // favoritas, que fica ACIMA da lista de pastas e por isso empurra toda a lista para baixo —
  // apontar para o mesmo sítio duas vezes ia estrelar a sub_6 (medido: a segunda estrela caiu
  // 34px mais abaixo e o config.json acabou com uma estrela que ninguém pediu)
  const aimStar = async () => { const q = await ev(`(() => { const r = [...document.querySelectorAll('#dirList .entry')]
      .find((e) => (e.dataset.path || '') === ${JSON.stringify(sub7)});
    if (!r) return null; const b = r.querySelector('.rowstar'); if (!b) return null;
    // a fileira pode estar encostada à borda de baixo da janela (y=699 numa janela de 700: um
    // toque ali não é um toque na estrela); centrar a linha é o que o leitor faria
    r.scrollIntoView({ block: 'center' });
    const q2 = b.getBoundingClientRect();
    // o elemento por cima no centro da estrela é o PRÓPRIO svg do botão (o que tem classList
    // é o botão, não o desenho): a sonda é um closest('.rowstar'), não uma classe no topo
    const top = document.elementsFromPoint(q2.left + q2.width / 2, q2.top + q2.height / 2)[0];
    return { x: Math.round(q2.left + q2.width / 2), y: Math.round(q2.top + q2.height / 2),
             onTop: !!top && !!(top.closest && top.closest('.rowstar')),
             topIs: top ? (top.tagName.toLowerCase() + (top.id ? '#' + top.id : '')) : 'nada' }; })()`);
    if (q && q.onTop === false) console.log('    (o ponto da estrela não tem a estrela por cima: ' + q.topIs + ')');
    return q || starPt; };
  if (starPt) {
    let q = await aimStar(); await sleep(200);
    console.log('    (1.º toque na estrela em ' + JSON.stringify([q.x, q.y]) + ' por cima: ' + JSON.stringify(q.onTop) + ')');
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: q.x, y: q.y, id: 41 }] });
    await sleep(70);
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(800);
  }
  const rs1 = await read();
  const cfgR1 = cfgNow();
  if (starPt) {
    let q2 = await aimStar(); await sleep(200);
    console.log('    (2.º toque na estrela em ' + JSON.stringify([q2.x, q2.y]) + ' por cima: ' + JSON.stringify(q2.onTop) + ')');
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: q2.x, y: q2.y, id: 42 }] });
    await sleep(70);
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(800);
  }
  const rs2 = await read();
  const cfgR2 = cfgNow();
  // the alignment guard must START from a panel that is NOT aligned, or a navigation
  // that never lines it up still reads as aligned (measured: with the panel already
  // aligned by the previous navigation, MUT U-B — browse() without fromUser — left every
  // flag green). Establish the misalignment, assert it, then navigate.
  const pre = await ev(`(() => { const as = document.getElementById('sidebar');
    as.scrollTop = 0;
    const ar = as.getBoundingClientRect(), hr = document.getElementById('dirsHead').getBoundingClientRect();
    return { st: Math.round(as.scrollTop), align: Math.round(hr.top - ar.top),
             max: Math.round(as.scrollHeight - as.clientHeight) }; })()`);
  await sleep(250);
  const tRowA = await tapRow(A, false);   // from the MISALIGNED panel above, no repair
  const s4 = await read();
  await ev(`revealDirPanel(); 1`); await sleep(250);   // só para a fotografia: alinha se a
  const s4b = await read();                            // secção não couber (pode não alinhar)
  await shot("favs-drawer", '#sidebar');   // para o olho: a estrela da linha do directório,
                                           // e duas linhas de favorita com a actual realçada
                                           // e duas linhas de favorita com a actual realçada
  const tXB = await tapEl(`#favList .entry.fav[data-path=${JSON.stringify(B)}] .favx`);
  const s5 = await read();
  const bAlive = existsSync(B);
  await goTo(GONE);
  const tStar3 = await tapEl('#favBtn');
  const sG = await read();
  rmSync(GONE, { recursive: true, force: true });
  const tRowG = await tapRow(GONE);
  const s6 = await read();
  const tXGone = await tapEl(`#favList .entry.fav[data-path=${JSON.stringify(GONE)}] .favx`);
  const s7 = await read();
  // a language swap: the CAPTIONS and the control names follow it, the PATH does not
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'pt'; s.onchange(); return s.value; })()`);
  await sleep(400);
  const sPt = await read();
  await ev(`(() => { const s = document.getElementById('langSel'); s.value = 'en'; s.onchange(); return s.value; })()`);
  await sleep(300);
  const tXA = await tapEl(`#favList .entry.fav[data-path=${JSON.stringify(A)}] .favx`);
  const s8 = await read();
  const cfgEnd = cfgNow();
  await ev(`openSidebar(false) === undefined; 1`); await sleep(250);

  const starOk = s0 && s1 && s0.rows === 0 && s0.headHidden && s1.pressed === 'true'
    && s1.rows === 1 && s1.paths[0] === A && s1.count === ' (1)' && !s1.headHidden
    && s1.cur[0] === 'true' && s1.lblIsOurs && JSON.stringify(cfg1.favs) === JSON.stringify([A]);
  const persistOk = back && s2.rows === 1 && s2.paths[0] === A
    && JSON.stringify(cfg2.favs) === JSON.stringify([A]);
  const restarOk = s2b.pressed === 'true' && s2b.cur[0] === 'true';   // re-derived, not cached
  const sortOk = s3.rows === 2 && s3.paths.join('|') === [A, B].sort((x, y) =>
                   String(x).toLowerCase() < String(y).toLowerCase() ? -1 : 1).join('|');
  const navOk = s4.pathTxt === A && s4.dirRows >= 7 && s4.cur.includes('true');
  // s4, NOT s4b: the read right after the tap is the app's own doing; s4b was aligned by
  // the harness, so reading the verdict there measured my own act (found by MUT U-B:
  // with the row's click stripped of `true`, the guard stayed green on s4b)
  // o par declarado pela aplicação: cabeçalho colado no topo (ou abaixo, para a linha sair
  // de baixo do ✕) + a linha desimpedida do ✕. Sem a segunda metade o toque na estrela
  // passava a ser um toque no ✕ — e as bandeiras todas desta cena caíam, como caíram.
  const alignOk = ((s4.capNow >= -2 && s4.capNow <= 70 && s4.clearRow)
                   || (s4.st >= s4.max && s4.clearRow))
    && s4.catFits === false;   // the app's own decision input at that instant: the list under
                               // the caption did NOT fit, so lining up was the required half
  const preMisaligned = Math.abs(pre.align) > 70 || pre.st >= pre.max;  // the step's OWN precondition
  const unstarOk = s5.rows === 1 && s5.paths[0] === A && bAlive && s5.pathTxt === A;
  const goneOk = sG.rows === 2 && s6.rows === 2 && s6.lastNotice === s6.wantGone && s7.rows === 1;
  // sem cessão para o ✕, a linha do directório actual é um botão (a mão, não o caret; o tooltip diz o caminho e o verbo) que abre o próprio editor — a estrela sai enquanto se escreve, a linha não cresce, e Esc / um toque fora / navegar fecham-na; a linha enche a caixa de conteúdo do section nos dois
  // níveis (o fim da linha = direita do section − 12px do seu padding), e nada na página
  // cresce para o lado com isso
  const fillRow = s1.padRight === '0px' && sNarrow.padRight === '0px'
    && s1.rowR === s1.secR - 12 && sNarrow.rowR === sNarrow.secR - 12;
  const geomOk = s1.rowH === s1.inpH && s1.btnW >= 30 && s1.btnInside
    && sNarrow.docX <= 0 && fillRow;
  const langOk = sPt.favsHead === sPt.wantFavs && sPt.nowHead === sPt.wantNow
    && sPt.xLbl.every((l) => l === sPt.wantX) && sPt.paths[0] === A && sPt.lblIsOurs;
  const oneLine = (g) => !!g && g.sameLine && Math.abs(g.starCY - g.nmCY) <= 3
    && Math.abs(g.starCY - g.xCY) <= 4 && g.rowH <= 40 && g.nmChars > 3;
  const sameLineOk = oneLine(geoPhone) && oneLine(geoNarrow) && oneLine(geoWide);
  const emptyOk = s8.rows === 0 && s8.headHidden && s8.listHidden && s8.count === ''
    && JSON.stringify(cfgEnd.favs) === '[]';
  // ── a estrela de CADA fileira de pasta: está em todas, o nome nunca passa por baixo dela,
  // as três espécies de linha pintam à MESMA altura (o pedido: «sem aumentar muito ao tamanho
  // da linha»), e um toque real nela escreve no servidor sem abrir a pasta.
  const rsAll = (rs0.rowStars || []);
  const starsPainted = rsAll.length >= 7 && rsAll.every((r) => r.star && r.inRow && r.ink >= 0);
  const starsLbl = rsAll.every((r) => r.lbl === rs0.wantAdd || r.lbl === rs0.wantRem);
  const starsUnpressed = rsAll.every((r) => r.pressed === 'false');
  // as três espécies de linha, medidas na MESMA fotografia, com as três a existirem (em s1
  // ainda não havia nenhuma favorita, logo não havia terceira linha a medir)
  const sameRowH = rs0.curH != null && rs0.dirH != null && rs0.favH != null
    && Math.abs(rs0.curH - rs0.dirH) <= 3 && Math.abs(rs0.favH - rs0.dirH) <= 3;
  const handOk = s1.hand === 'pointer' && String(s1.tip || '').includes(A) && s1.tip.includes(s1.wantTap);
  const rowStarsOk = starsPainted && starsLbl && starsUnpressed && sameRowH && handOk;
  const addCfg = starPt && (cfgR1.favs || []).includes(starPt.p);
  const starRow = (rs1.rowStars || []).find((r) => starPt && r.p === starPt.p);
  const noNav = rs1.pathTxt === A && rs1.dirRows === rs0.dirRows;
  const pressOn = !!starRow && starRow.pressed === 'true';
  const untarCfg = starPt && !(cfgR2.favs || []).includes(starPt.p);
  const starRow2 = (rs2.rowStars || []).find((r) => starPt && r.p === starPt.p);
  const starTapOk = !!(addCfg && noNav && pressOn && untarCfg && starRow2
                       && starRow2.pressed === 'false' && rs2.pathTxt === A);
  if (!starPt) console.log('  (a estrela duma fileira não foi encontrada: sem sub_7 no painel — a fixture mudou?)');
  console.log("as pastas do leitor (favoritas): o par servidor / página, e as portas todas");
  console.log(`  ao entrar na pasta:      ${JSON.stringify(s0)} (want rows=0, headHidden=true)`);
  console.log(`  estrelar a pasta actual: ${JSON.stringify(tStar)} → ${JSON.stringify({ pressed: s1.pressed, rows: s1.rows, paths: s1.paths, count: s1.count, cur: s1.cur, head: s1.headHidden })}`);
  console.log(`  config.json no sandbox : ${JSON.stringify(cfg1.favs)} (want só ${A})`);
  console.log(`  320px de largura:      ${JSON.stringify({ docX: sNarrow.docX, pad: sNarrow.padRight, rowR: sNarrow.rowR, secR: sNarrow.secR })} (want docX<=0, pad 0px, fim da linha = secR−12)`);
  console.log(`  390px de largura:      ${JSON.stringify({ pad: s1.padRight, rowR: s1.rowR, secR: s1.secR })} (want o mesmo par)`);
  console.log(`  recarregar a página:   pronta=${back} · ${JSON.stringify({ rows: s2.rows, paths: s2.paths, configNoDisco: cfg2.favs, ondeOarranqueParou: bootDir, esperou: bootWait })} (want a mesma lista; a estrela lida de novo: ${JSON.stringify({ pressed: s2b.pressed, cur: s2b.cur })})`);
  console.log(`  duas favoritas:        ${JSON.stringify(s3.paths)}\n    ordem da pagina=${JSON.stringify(s3.paths.join('|'))} ordem do servidor=${JSON.stringify([A, B].sort((x, y) => String(x).toLowerCase() < String(y).toLowerCase() ? -1 : 1).join('|'))} (want a lista vem do servidor, nao da pagina)`);
  console.log(`    recarregar esperou ${bootWait} x 300ms pelo browse de arranque; taps: estrela1=${JSON.stringify(tStar)} estrela2=${JSON.stringify(tStar2)} xB=${JSON.stringify(tXB)} linhaA=${JSON.stringify(tRowA)} linhaGone=${JSON.stringify(tRowG)} xGone=${JSON.stringify(tXGone)} xA=${JSON.stringify(tXA)}`);
  console.log(`  tocar numa favorita:   ${JSON.stringify({ pathTxt: s4.pathTxt, dirRows: s4.dirRows, cur: s4.cur })} (want navegar e a linha marcada)`);
  console.log(`  o painel alinhado:     antes ${JSON.stringify(pre)} → depois do toque (o que a página fez sozinha) ${JSON.stringify({ capNow: s4.capNow, cat: s4.cat, catFits: s4.catFits, st: s4.st, max: s4.max })}; alinhado à mão: ${JSON.stringify({ capNow: s4b.capNow, st: s4b.st, max: s4b.max })} (want a legenda colada no topo e a PRIMEIRA FILEIRA desimpedida do ✕: ${s4.clearRow}/${s4b.clearRow}; a linha do caminho já não é o que fica na borda — com a âncora na legenda ela sobe para cima do topo: ${s4.clearX}/${s4b.clearX})`);
  console.log(`  ✕ duma favorita:       ${JSON.stringify({ rows: s5.rows, paths: s5.paths, pathTxt: s5.pathTxt })} · a pasta continua em disco: ${bAlive} (want a estrela fora, a pasta intacta, sem navegar)`);
  console.log(`  favorita que sumiu:    ${JSON.stringify({ depoisDeEstrelar: sG.rows, linha: s6.lastNotice, queria: s6.wantGone, linhaAinda: s6.rows })}`);
  console.log(`  geometria:             linha ${s1.rowH}px vs campo ${s1.inpH}px · botão ${s1.btnW}px dentro ${s1.btnInside} · padding ${s1.padRight}`);
  console.log(`  alturas das tres linhas: directório actual ${rs0.curH}px · pasta ${rs0.dirH}px · favorita ${rs0.favH}px (want as três iguais ±3px) · cursor ${s1.hand} · tooltip ${JSON.stringify(s1.tip)} (queria o caminho + «${s1.wantTap}»)`);
  console.log(`  estrela em cada fileira: ${rsAll.length} fileiras, ${rsAll.filter((r) => r.star).length} com estrela, todas dentro da linha e sem nome por baixo: ${starsPainted} · rótulos nossos: ${starsLbl} · todas por estrelar antes do toque: ${starsUnpressed}`);
  console.log(`  tocar na estrela duma fileira: ${JSON.stringify({ ponto: starPt && [starPt.x, starPt.y], pasta: starPt && starPt.p, configDepois: cfgR1.favs, navegou: !noNav, estrelaCheia: pressOn && starRow && starRow.pressed })} · segunda estrela: ${JSON.stringify({ config: cfgR2.favs, estado: starRow2 && starRow2.pressed })} (want entrou e saiu no config.json, a pasta nunca mudou)`);
  console.log(`  troca de idioma:       «${sPt.favsHead}»/«${sPt.wantFavs}» · «${sPt.nowHead}»/«${sPt.wantNow}» · ✕=${JSON.stringify(sPt.xLbl)} · caminho=${JSON.stringify(sPt.paths[0])}`);
  console.log(`  uma linha de favorita (gaveta 390): ${JSON.stringify(geoPhone)}`);
  console.log(`  uma linha de favorita (320px):      ${JSON.stringify(geoNarrow)}  (want sameLine=true, centros alinhados, rowH <= 40)`);
  console.log(`  uma linha de favorita (largo 1200):  ${JSON.stringify(geoWide)}`);
  console.log(`  depois do ✕ do sumiu:  ${JSON.stringify({ rows: s7.rows, paths: s7.paths })}`);
  console.log(`  última fora:           ${JSON.stringify({ rows: s8.rows, head: s8.headHidden, lista: s8.listHidden, count: s8.count })} · config no fim=${JSON.stringify(cfgEnd.favs)}`);
  console.log(`  O.K. de todas as bandeiras? ${[starOk, persistOk, restarOk, sortOk, navOk, alignOk, sameLineOk, unstarOk, goneOk, geomOk, langOk, emptyOk, rowStarsOk, starTapOk].every(Boolean) ? 'sim' : 'NAO'} — flags: ${Object.entries({ starOk, persistOk, restarOk, sortOk, navOk, alignOk, sameLineOk, unstarOk, goneOk, geomOk, langOk, emptyOk, rowStarsOk, starTapOk }).map(([k, v]) => k + '=' + v).join(' ')}`);
  console.log(`  flags estrelar/persistir/estrelaOrdem/navegar/alinhar(ponto de partida ${preMisaligned ? 'certo' : 'HARNESS'})/mesmaLinha/larguraTotal/desestrelar/sumiu/geometria/idioma/vazio/estrelaEmCadaFileira/toqueNaEstrela: ${[starOk, persistOk, restarOk, sortOk, navOk, alignOk, sameLineOk, fillRow, unstarOk, goneOk, geomOk, langOk, emptyOk, rowStarsOk, starTapOk].join('/')}`);
  console.log(`  ${starOk && persistOk && restarOk && sortOk && navOk && alignOk && sameLineOk && fillRow && unstarOk && goneOk && geomOk && langOk && emptyOk && rowStarsOk && starTapOk ? "OK — a lista é do servidor (config.json, e sobrevive a um recarregar real), a estrela é da pasta onde se está e é re-derivada depois de recarregar, CADA fileira de pasta traz a sua estrela (vazia para pôr, cheia para tirar, um toque real nela escreve no servidor sem abrir a pasta), as três espécies de linha pintam à mesma altura, cada favorita é UMA linha (marcador + caminho cortado + ✕, centrados) nos três níveis, a linha do directório enche a largura toda do painel sem cessão alguma para o ✕ da gaveta, uma favorita navega e alinha o painel, o ✕ tira a estrela e nunca a pasta, uma pasta que sumiu diz-se na língua da página, e sem favoritos não há legenda nenhuma" : "PROBLEM — alguma das bandeiras acima (ver a lista)"} `);
}

if (want("push")) {
  // Push is a server decision, never a page one: the row only exists when
  // /api/status says state 'on'; the sender must be able to sign VAPID; the
  // bridge must fire on a SETTLED turn (not on a replay); and a browser with no
  // push service must fail out loud, not with a silent unticked box.
  // Second sandbox on its own port: push enabled, pi = tools/pi_settle.py (the
  // only stand-in that settles, pi_idle never answers a prompt).
  const P2 = PORT + 20;
  const box2 = mkdtempSync("/tmp/webpi_uitest_");
  cpSync(path.join(ROOT, "server.py"), path.join(box2, "server.py"));
  cpSync(path.join(ROOT, "static"), path.join(box2, "static"), { recursive: true });
  mkdirSync(path.join(box2, "sessions")); mkdirSync(path.join(box2, "proj"));
  const mk = spawnSync("python3", [path.join(ROOT, "tools", "make_vapid.py"),
                                   "--out", path.join(box2, "vapid.pem")], { encoding: "utf8" });
  writeFileSync(path.join(box2, "config.json"), JSON.stringify({
    host: "127.0.0.1", port: P2, sessions_dir: path.join(box2, "sessions"),
    pi_bin: path.join(ROOT, "tools", "pi_settle.py"),
    push: { enabled: true, vapid_key: path.join(box2, "vapid.pem"),
            subject: "mailto:test@webpi.local", ttl: 30 } }));
  const srv2 = spawn("python3", [path.join(box2, "server.py")], { cwd: box2, stdio: "ignore" });
  process.on("exit", () => { try { srv2.kill(); } catch {} });
  let st2 = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const r = await fetch(`http://127.0.0.1:${P2}/api/status`).catch(() => null);
    if (r?.ok) { st2 = await r.json(); break; }
  }
  const main = await (await fetch(`http://127.0.0.1:${PORT}/api/status`)).json();
  const row0 = await ev(`document.getElementById('pushRow').hidden`);
  console.log("push · the server decides whether the row exists");
  console.log(`  sandbox config sem push : state=${main.push?.state} · row hidden=${row0} (want off/true)`);

  const sub = (port, ep, lang) => fetch(`http://127.0.0.1:${port}/api/subscribe`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: ep, lang }) });
  const UNREACH = "https://push.invalid.example/x";
  const GONE = "https://fcm.googleapis.com/fcm/send/FAKE-TOKEN-0000";
  const g1 = await sub(P2, "http://push.example/x");
  const g2 = await sub(P2, "https://127.0.0.1:8730/api/status");
  const g3 = await sub(P2, UNREACH, "pt");
  const st3 = await (await fetch(`http://127.0.0.1:${P2}/api/status`)).json();
  console.log(`  second sandbox          : state=${st2?.push?.state} key=${(st2?.push?.publicKey || "").length} chars endpoints=${st3.push.endpoints} (want on/87/1)`);
  console.log(`  guards                  : http→${g1.status} localhost→${g2.status} válido→${g3.status} (want 400/400/200)`);

  const ask = async (id) => {
    await fetch(`http://127.0.0.1:${P2}/api/command`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "prompt", id, message: "oi" }) });
    let out = null;
    for (let i = 0; i < 40 && !/agent_settled/.test(out || ""); i++) {
      await sleep(500);
      out = (await (await fetch(`http://127.0.0.1:${P2}/api/status`)).json()).push.last;
    }
    return out;
  };
  await fetch(`http://127.0.0.1:${P2}/api/launch`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: path.join(box2, "proj") }) });
  await sleep(400);
  // (a) a turn settles and the send cannot get through → the endpoint is KEPT: a
  // power cut or a DNS hiccup must not silently unsubscribe the phone
  const last1 = await ask(9);
  const st4 = await (await fetch(`http://127.0.0.1:${P2}/api/status`)).json();
  // (b) the push service says Gone (404/410) → prune, or every later turn would
  // keep poking a browser that no longer exists
  await sub(P2, GONE);
  const before2 = (await (await fetch(`http://127.0.0.1:${P2}/api/status`)).json()).push.endpoints;
  const last2 = await ask(10);
  const st5 = await (await fetch(`http://127.0.0.1:${P2}/api/status`)).json();
  // only the address the push service said is Gone may disappear — the
  // unreachable one must survive the same round
  const gonePruned = /HTTP 41[04]/.test(last2 || "") ? st5.push.endpoints === before2 - 1 : null;
  await fetch(`http://127.0.0.1:${P2}/api/unsubscribe`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: UNREACH }) });
  const st6 = await (await fetch(`http://127.0.0.1:${P2}/api/status`)).json();
  const ack = await fetch(`http://127.0.0.1:${PORT}/api/push_ack`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ at: "x" }) });
  // The banner is per DEVICE and the page that knows the language is the one that
  // is frozen (that is why a push is needed at all) — so the language must be
  // asked for BY ENDPOINT. P2 has never had a beat: if the language comes back,
  // it came from the subscription, not from "whoever beat last".
  const ackLang = (port, body) => fetch(`http://127.0.0.1:${port}/api/push_ack`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const PHONE = "https://push.example/langprobe-phone";
  await sub(P2, PHONE, "pt");
  const byEp = await (await ackLang(P2, { at: "probe", e: PHONE })).json();
  const noEp = await (await ackLang(P2, { at: "probe" })).json();
  // and a language may not outlive the endpoint it belongs to (the same prune that
  // drops the address must drop its language, or the map grows forever)
  const pruned = await (await ackLang(P2, { at: "probe", e: UNREACH })).json();
  // the page's own door, driven by the real client: pushPost carries LANG, and
  // the server answers that endpoint with the language of that page
  const probeEp = "https://push.example/langprobe";
  const pageLang = await ev(`LANG`);
  await ev(`pushPost('/api/subscribe', {endpoint: ${JSON.stringify(probeEp)}})`);
  const byPage = await (await ackLang(PORT, { at: "probe", e: probeEp })).json();
  await ev(`pushPost('/api/unsubscribe', {endpoint: ${JSON.stringify(probeEp)}})`);
  const langOk = byEp.lang === "pt" && (noEp.lang || null) === null
                 && (pruned.lang || null) === null && byPage.lang === pageLang && !byPage.error;
  console.log("push · o disparo vem do pi, não da página");
  console.log(`  turn → tentativa       : ${JSON.stringify(last1)} (queria agent_settled + uma falha de rede, não silêncio)`);
  console.log(`  falha transitória      : endpoints=${st4.push.endpoints} (want 1: mantém-se subscrito)`);
  console.log(`  push service diz Gone  : ${JSON.stringify(last2)} → endpoints ${before2}→${st5.push.endpoints} (want -1: só o Gone é podado)${gonePruned === null ? " · sem resposta do serviço, caminho não exercido" : ""}`);
  console.log(`  anular manual          : endpoints=${st6.push.endpoints} (want 0)`);
  console.log(`  ack do worker (rota)  : ${ack.status} (want 200)`);
  console.log("push · a linguagem do banner é a do DISPOSITIVO, não a da última janela");
  console.log(`  por endpoint          : ${JSON.stringify(byEp)} (queria lang "pt": vem da subscrição, P2 nunca teve um beat)`);
  console.log(`  endpoint podado       : ${JSON.stringify(pruned)} (queria lang ausente: a língua morre com o endereço)`);
  console.log(`  sem endpoint          : ${JSON.stringify(noEp)} (queria lang ausente: não há janela viva adivinhar por ela)`);
  console.log(`  pela página real      : LANG=${JSON.stringify(pageLang)} → ${JSON.stringify(byPage)} (pushPost leva a língua)`);
  console.log(`  ${langOk ? "OK — cada dispositivo recebe o banner na sua língua" : "PROBLEM — a língua do push não é a do endpoint"}`);

  // …and the copy the WORKER keeps for itself. It has to exist: the ack REPLY is
  // what carries the language, and that reply cannot arrive in the one case a push
  // exists for — measured on the phone 2025-11-21: «pi has finished answering»,
  // English, on a Portuguese install, with the tunnel down. The page hands the pair
  // over while it has the link; a push with no server to ask reads its own copy.
  const LSTORE = "https://push.example/webpi-langstore";
  const lprobe = (ep) => ev(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return new Promise((res) => { const ch = new MessageChannel();
        ch.port1.onmessage = (e) => res(e.data);
        reg.active.postMessage({ q: 'langprobe', e: ${JSON.stringify(ep)} }, [ch.port2]);
        setTimeout(() => res('no reply'), 1500); });
    })()`);
  await ev(`pushPost('/api/subscribe', {endpoint: ${JSON.stringify(LSTORE)}})`);
  await sleep(400);                 // the worker writes its pair on a waitUntil
  const lpPage = await lprobe(LSTORE);
  await ev(`pushPost('/api/unsubscribe', {endpoint: ${JSON.stringify(LSTORE)}})`);
  await sleep(400);
  const lpGone = await lprobe(LSTORE);
  // and a pair must die with the address it belongs to here too (a browser hands
  // out new endpoints over time, so a store that only grows is a slow lie)
  const lpPrune = await ev(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      const ask = (m) => new Promise((res) => { const ch = new MessageChannel();
        ch.port1.onmessage = (e) => res(e.data);
        reg.active.postMessage(m, [ch.port2]); setTimeout(() => res('no reply'), 1500); });
      await ask({ setLang: { e: 'https://push.example/webpi-A', lang: 'pt' } });
      await ask({ setLang: { e: 'https://push.example/webpi-B', lang: 'en' } });
      return await ask({ q: 'langprobe', e: 'https://push.example/webpi-B' });
    })()`);
  const lp1 = (lpPage && lpPage.langProbe) || {}, lp2 = (lpGone && lpGone.langProbe) || {},
        lp3 = (lpPrune && lpPrune.langProbe) || {};
  const langLocalOk = lp1.got === pageLang && lp2.got === null
    && lp3.got === 'en' && Object.keys(lp3.pairs || {}).length === 1
    && Object.keys(lp3.pairs || {})[0] === 'https://push.example/webpi-B';
  console.log("push · o worker guarda a língua para quando não há servidor a quem perguntar");
  console.log(`  pela página         : ${JSON.stringify(lp1.got)} (queria ${JSON.stringify(pageLang)}: pushPost avisa o worker)`);
  console.log(`  após anular         : ${JSON.stringify(lp2.got)} (queria null: o par morre com o endereço)`);
  console.log(`  o par novo poda o velho: ${JSON.stringify({ got: lp3.got, keys: Object.keys(lp3.pairs || {}) })} (queria got "en" e só B)`);
  console.log(`  ${langLocalOk ? "OK — sem servidor, o banner fala ainda a língua do dispositivo" : "PROBLEM — o worker não tem (ou não limpa) a língua local"}`);

  // …and the INLINE bytes the worker hands the banner when our server cannot be
  // reached (the browser fetches a notification's images itself — measured on the
  // phone: tunnel up the π shows, tunnel down it does not, and the worker's cache
  // is never consulted). Checked against the file on disk, because the chunked
  // base64 encoder is exactly where a payload corrupts silently.
  const imgProbe = (p) => ev(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return new Promise((res) => { const ch = new MessageChannel();
        ch.port1.onmessage = (e) => res(e.data);
        reg.active.postMessage({ q: 'imgprobe', p: ${JSON.stringify(p)} }, [ch.port2]);
        setTimeout(() => res('no reply'), 2000); });
    })()`);
  const realBytes = (p) => readFileSync(path.join(ROOT, p.replace(/^\//, ""))).length;
  const ip1 = ((await imgProbe("/static/icon-192.png")) || {}).imgProbe || {};
  const ip2 = ((await imgProbe("/static/badge-96.png")) || {}).imgProbe || {};
  const inlineOk = ip1.present && ip2.present
    && ip1.head.slice(0, 22) === "data:image/png;base64," && ip2.head.slice(0, 22) === "data:image/png;base64,"
    && ip1.bytes === realBytes("/static/icon-192.png")
    && ip2.bytes === realBytes("/static/badge-96.png");
  console.log("push · sem servidor, as imagens vão dentro do banner");
  console.log(`  icon-192 inline    : ${JSON.stringify({ head: ip1.head, chars: ip1.chars, bytes: ip1.bytes })} (queria o prefixo data: e ${realBytes("/static/icon-192.png")} bytes descodificados)`);
  console.log(`  badge-96 inline    : ${JSON.stringify({ head: ip2.head, chars: ip2.chars, bytes: ip2.bytes })} (queria o prefixo data: e ${realBytes("/static/badge-96.png")} bytes descodificados)`);
  console.log(`  ${inlineOk ? "OK — os bytes do worker chegam intactos (base64 por blocos)" : "PROBLEM — o worker não constrói as imagens inline (ou corrompe-as)"}`);

  if (!(await pageReady("push"))) console.log("  PROBLEM — a página não voltou");
  const shown = await ev(`pushAdopt({state:'on', publicKey:'${st2.push.publicKey}'})`);
  await ev(`const b=document.getElementById('pushChk'); b.checked=true; b.dispatchEvent(new Event('change')); 1`);
  await sleep(11000);                        // the browser never answers a subscribe it has no service for
  const ticked = await ev(`document.getElementById('pushChk').checked`);
  const warn = await ev(`(function(){const w=[...document.querySelectorAll('#chat .warn')];return (w.pop()||{}).textContent||''})()`);
  const hiddenAgain = await ev(`!pushAdopt({state:'off'})`);
  // an offline boot hides the row because the ONE request that decides it failed;
  // a later resync must bring it back. The offline shell made that boot reachable,
  // and a vanished checkbox then reads as a removed feature.
  await ev(`document.getElementById('pushRow').hidden = true; PUSH_KEY = null; 1`);
  const rowBack = await ev(`pushAdopt({state:'on', publicKey:'${st2.push.publicKey}'})`);
  console.log("push · o browser manda, mas quem decide é o servidor");
  console.log(`  row com state on      : visível=${shown} · outra vez com off=${hiddenAgain} · de volta após um boot offline=${rowBack} (want true/true/true)`);
  console.log(`  subscribe sem serviço : tick=${ticked} aviso=${JSON.stringify((warn || "").slice(0, 60))} (want false + uma linha a dizê-lo)`);
  const okPush = main.push?.state === "off" && row0 === true && st2?.push?.state === "on"
    && (st2.push.publicKey || "").length > 60 && g1.status === 400 && g2.status === 400
    && g3.status === 200 && st3.push.endpoints === 1 && /agent_settled/.test(last1 || "")
    && st4.push.endpoints === 1 && gonePruned !== false && st6.push.endpoints === 0
    && ack.status === 200 && mk.status === 0 && shown === true && ticked === false
    && /Push failed|Push não|push/.test(warn || "") && hiddenAgain === true && rowBack === true
    && langLocalOk && inlineOk;
  console.log(`  ${okPush ? "OK — o canal, as guardas e o disparo estão ligados; um browser sem push diz-lo" : "PROBLEM — alguma parte do caminho de push não respondeu"}`);
  if (mk.status !== 0) console.log("  make_vapid saiu mal:", (mk.stderr || "").slice(0, 200));
  try { rmSync(box2, { recursive: true, force: true }); } catch {}
  srv2.kill();
}

if (want("real")) {
  // the caption over the command box must survive the shapes real sessions hold:
  // quotes, heredocs, unicode, pipes, and a timeout that is only sometimes there
  const rl = `(async () => {
    const msgs = window.__FIX;
    chat.innerHTML = ''; HIST_CARDS.clear(); HIST_ORPHANS.clear();
    let calls = 0, withT = 0;
    for (const m of msgs) {
      for (const p of m.content) { calls++; if ((p.arguments || {}).timeout != null) withT++; }
      renderMessage(m);
    }
    await new Promise(r => setTimeout(r, 400));
    // history cards are lazy: while closed they show the summary only, so the
    // caption of the command box does not exist yet. Materializing is what a
    // first open does — and the caption must then carry the timeout exactly where
    // the file has one.
    const lazyCaps = [...document.querySelectorAll('.msg.tool .insep')].filter(e => e.textContent).length;
    [...document.querySelectorAll('.msg.tool')].forEach(materialize);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const caps = [...document.querySelectorAll('.msg.tool .insep')].map(e => e.textContent);
    return { calls, withT, cards: document.querySelectorAll('.msg.tool').length, caps: caps.length,
      lazyCaps,
      shown: caps.filter(t => /timeout em|timeout of/.test(t)).length,
      withColon: caps.filter(t => /:$/.test(t)).length,
      samples: caps.filter(t => /timeout/.test(t)).slice(0, 3) }; })()`;
  // the 'net' scenario arms a deliberate reload (sessionReady) that can land
  // minutes later: never evaluate against a page that is not there
  if (!(await pageReady("real"))) { console.log("  PROBLEM — the page never came back"); }
  await ev(`window.__FIX = ${JSON.stringify(FIX)};`);
  const q = await ev(rl) || {};
  const ok = q.calls === q.cards && q.cards > 30 && q.withT > 5 && q.shown === q.withT && q.withColon === q.caps
    && q.lazyCaps === 0;   // closed history cards paint no caption: the body is not there
  console.log("real session shapes (fixture: your own sessions)");
  console.log(`  ${q.calls} real bash calls → ${q.cards} cards; with a timeout in the file: ${q.withT}; captions showing it: ${q.shown} (want equal)`);
  console.log(`  lazy first: painted captions while closed: ${q.lazyCaps} (want 0); every caption ends with ':' : ${q.withColon}/${q.caps}; samples: ${JSON.stringify(q.samples)}`);
  console.log(`  ${ok ? "OK — the timeout appears exactly where the model set one" : "PROBLEM — caption count disagrees with the data"}`);
}

ws.close(); chrome.kill(); server.kill(); await sleep(600);   // let chromium close its profile first
// The verification budget in AGENTS.md is only real if a run says what it cost: a 38 s
// geometry probe paid for a one-word change should be visible on the page, not invisible.
{
  const ran = ALL_SCENARIOS.filter((n) => want(n));
  console.log(`\nharness ran ${ran.length} scenario(s) [${ran.join(" ")}] in ${((Date.now() - T0) / 1000).toFixed(0)}s`
    + `\n  tiers: core ~93s · one area 6–38s · all ~310s (measured 2026-12-31) — pick the cheapest the diff fits (AGENTS.md).`);
}
console.log(KEEP ? "  sandbox kept for eyeballing: " + box : "  sandbox removed (pass --keep to keep it)");
if (!KEEP) { try { rmSync(box, { recursive: true, force: true }); } catch (e) { console.log("  (sandbox left behind:", e.code + ")"); } }
