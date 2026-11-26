// realhistory.mjs — drive the REAL client with a REAL session's history.
//
// Why this exists: every other probe feeds the client a fixture. A fixture is written
// from what we believe markdown produces, and on 2026-11-26 that belief was wrong in a
// way no fixture would have found: a fenced block indented two spaces under a list item
// hands the <pre> to the <li>, wrapPres called `el.insertBefore(w, p)` (insertBefore
// wants a DIRECT child of the node it is called on), and the throw ran out through
// renderMessage into the redraw loop — the chat stopped at message 208 of 358 and the
// other 150 turns simply never painted. The user saw «esta sessão está avariada no
// webpi, não mostra tudo e acaba a meio; no pi funciona».
//
// So this feeds the page the answer a real bridge really gave, bytes and all. It reads a
// running server with READ-ONLY commands (GET /api/events + one `get_messages` — nothing
// is ever written to pi), copies it into a throwaway sandbox (static/ + server.py +
// pi_idle), and reports what the client paints.
//
//   node tools/realhistory.mjs [port]        (default 8730, the port in config.json)
//   --keep   leave the sandbox on disk for eyeballing
//
// What to read in the output:
//   bubbles      — the chat's own children after the redraw. Fewer than `messages` means
//                  the loop died part-way: that is the bug, whatever it says in the console.
//   exceptions   — the page's uncaught errors and unhandled rejections, with the file:line
//                  of the frame that threw. One line is worth more than a hundred counts.
//   painted tail — whether the LAST message of the history is on screen. When a throw
//                  eats a redraw, this is the first flag to go false.
//
// 2026-11-26, the session that started all this (358 messages, 1.44 MB):
//   before the fix: bubbles 214, exceptions 1 (NotFoundError in wrapPres), tail false
//   after  the fix: bubbles 369, exceptions 0, tail true
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import os from "node:os";

const argv = process.argv.slice(2);
const PORT = Number(argv.find((a) => !a.startsWith("--")) || 8730);
const KEEP = argv.includes("--keep");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.join(import.meta.dirname, "..");

// ---- 1. ask a running server for one session's history (read-only) -------- //
const sse = spawn("curl", ["-sN", "--max-time", "14", `http://127.0.0.1:${PORT}/api/events`]);
let chunk = "";
sse.stdout.on("data", (b) => { chunk += b.toString(); });
await sleep(1200);
const sent = await fetch(`http://127.0.0.1:${PORT}/api/command`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "get_messages" }),
}).then((r) => r.json()).catch((e) => ({ error: String(e) }));
if (!sent?.ok) { console.error(`the server refused the read-only get_messages: ${JSON.stringify(sent)}`); process.exit(1); }
for (let i = 0; i < 24 && !chunk.includes('"command": "get_messages"'); i++) await sleep(500);
sse.kill();
const line = chunk.split("\n").find((l) => l.startsWith('data: {"type": "response"'));
if (!line) { console.error("no get_messages answer arrived over SSE"); process.exit(1); }
const MSGS = JSON.parse(line.slice(6)).data.messages;
console.log(`a resposta get_messages do servidor: ${MSGS.length} mensagens, `
  + `${(line.length / 1048576).toFixed(2)} MB de JSON numa linha só`);

// ---- 2. a sandbox with the current static/, and that history as its bridge - //
const box = mkdtempSync("/tmp/webpi_realhist_");
cpSync(path.join(ROOT, "server.py"), path.join(box, "server.py"));
cpSync(path.join(ROOT, "static"), path.join(box, "static"), { recursive: true });
mkdirSync(path.join(box, "sessions")); mkdirSync(path.join(box, "proj"));
const SB = PORT + 100;
writeFileSync(path.join(box, "config.json"), JSON.stringify({
  host: "127.0.0.1", port: SB, sessions_dir: path.join(box, "sessions"),
  push: { enabled: false, vapid_key: path.join(box, "vapid.pem") },
  pi_bin: path.join(ROOT, "tools", "pi_idle.py") }));
if ((await fetch(`http://127.0.0.1:${SB}/api/status`).catch(() => null))?.ok) {
  console.error(`port ${SB} is busy — pass another port, or: kill $(pgrep -f 'webpi_realhist_[A-Z]')`);
  process.exit(1);
}
const server = spawn("python3", [path.join(box, "server.py")], { cwd: box, stdio: "ignore" });
let up = false;
for (let i = 0; i < 40; i++) { await sleep(250);
  if ((await fetch(`http://127.0.0.1:${SB}/api/status`).catch(() => null))?.ok) { up = true; break; } }
if (!up) { server.kill(); rmSync(box, { recursive: true, force: true });
  console.error(`the sandbox server never came up on ${SB}`); process.exit(1); }

const BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable",
  path.join(os.homedir(), ".cache/ms-playwright/chromium-1148/chrome-linux/chrome")];
const browser = BROWSERS.find((b) => (b.startsWith("/") ? true : spawnSync("which", [b]).status === 0));
if (!browser) { console.error("no headless chromium (same requirement as tools/uitest.mjs)"); process.exit(1); }
const chrome = spawn(browser, ["--headless=new", "--no-sandbox", "--disable-gpu",
  `--remote-debugging-port=${SB + 1}`, `--user-data-dir=${box}/prof`, "--window-size=900,700", "about:blank"],
  { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} });
let target;
for (let i = 0; i < 60 && !target; i++) { await sleep(300);
  try { target = await (await fetch(`http://127.0.0.1:${SB + 1}/json/new?about:blank`, { method: "PUT" })).json(); } catch {} }
if (!target) { console.error("chromium gave no CDP target"); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map(); const thrown = [];
ws.onmessage = (m) => {
  const o = JSON.parse(m.data);
  if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); return; }
  if (o.method === "Runtime.exceptionThrown") {
    const d = o.params.exceptionDetails;
    thrown.push({ text: d.text, msg: d.exception?.description,
      at: (d.stackTrace?.callFrames || []).slice(0, 4)
        .map((f) => `${f.functionName}@${(f.url || "").split("/").pop()}:${f.lineNumber + 1}`).join(" < ") });
  }
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id;
  pending.set(i, (o) => res(o.result ?? o)); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) console.error("EVAL-ERR", (r.exceptionDetails.exception?.description || "").slice(0, 300));
  return r.result?.value; };

await cdp("Runtime.enable");
await cdp("Page.enable");
await cdp("Page.navigate", { url: `http://127.0.0.1:${SB}/index.html` });
await sleep(3500);
await cdp("Runtime.evaluate", { expression: `window.__msgs = ${JSON.stringify(MSGS)};`, returnByValue: true });
const out = await ev(`(async () => {
  const A = { get_messages: () => ({ messages: window.__msgs }),
    get_state: () => ({ model: { id: 'real', input: [] }, thinkingLevel: 'off',
                         isStreaming: false, isCompacting: false }),
    get_available_thinking_levels: () => ({ levels: ['off'] }),
    get_available_models: () => ({ models: [] }),
    get_commands: () => ({ commands: [] }),
    get_session_stats: () => ({ tokens: {}, contextUsage: {} }),
    get_entries: () => ({ entries: [], leafId: null }) };
  const real = window.postCommand;
  window.postCommand = (cmd, cb) => A[cmd.type]
    ? cb({ type: 'response', success: true, data: A[cmd.type]() }) : real(cmd, cb);
  chat.innerHTML = '';
  fullResync();
  await new Promise(r => setTimeout(r, 9000));
  const kids = [...chat.children];
  const last = window.__msgs[window.__msgs.length - 1];
  const lastText = last && Array.isArray(last.content)
    ? (last.content.map((p) => p.text || p.thinking || '').join(' ').slice(0, 60)) : '';
  return {
    bubbles: kids.filter((e) => e.classList.contains('msg')).length,
    kids: kids.length,
    preboxes: chat.querySelectorAll('.prebox').length,
    nestedPre: chat.querySelectorAll('.md li .prebox, .md blockquote .prebox').length,
    tables: chat.querySelectorAll('.mdscroll').length,
    nestedTbl: chat.querySelectorAll('.md li .mdscroll, .md blockquote .mdscroll').length,
    lastBubble: (kids[kids.length - 1]?.textContent || '').slice(0, 70),
    tailAsked: lastText,
  };
})()`);
console.log(`bolhas pintadas ${out.bubbles} (filhos de #chat ${out.kids}) · preboxes ${out.preboxes} (aninhados ${out.nestedPre}) · tabelas com scroller ${out.tables} (aninhadas ${out.nestedTbl})`);
console.log(`a última bolha: ${JSON.stringify(out.lastBubble)}`);
console.log(`a última mensagem pedida: ${JSON.stringify(out.tailAsked)}`);
console.log(`exceçoes da página: ${thrown.length}`);
for (const t of thrown.slice(0, 8)) console.log(`  ${t.text}: ${String(t.msg).slice(0, 200)}\n    ${t.at}`);
if (!KEEP) rmSync(box, { recursive: true, force: true }); else console.log(`sandbox: ${box}`);
process.exit(thrown.length ? 1 : 0);
