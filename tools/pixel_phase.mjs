// tools/pixel_phase.mjs — is this glyph's ink on the device-pixel grid?
//
// Answers a question geometry cannot: two neighbouring strokes whose spacing is a
// FRACTION of a device pixel antialias in different phases, and the eye reads a faint
// seam between them. That is exactly what the header's bubble glyph shipped with: a
// 21.7-unit viewBox drawn at 20 CSS px (scale 0.9217), measured here as spacings of
// 6.15 / 18.43 device px at DPR 2 and 9.18 / 27.46 at DPR 3 — fractional parts up to
// 0.46, reported by the user at >100% zoom as «vê-se subtilmente as letras por trás».
// Re-derived on a scale of 1 with every coordinate a multiple of 0.5, the same probe
// reads 6 / 20 and 9 / 30 — whole numbers, one shared phase, no seam.
//
// What it does: renders the page, screenshots the target element with screenshot
// scale 1 (one image pixel = one device pixel), decodes the PNG (stdlib zlib, no
// dependencies — the project has none), and computes the INTENSITY-WEIGHTED CENTROID
// of the top two horizontal edges, antialiasing halo included. Consecutive edges'
// spacing in device pixels must be a whole number.
//
//   node tools/pixel_phase.mjs ['#bulkBtn svg'] [dprs…]
//
// The permanent guard is the `bulk` scenario (it asserts scale == 1 and every path
// coordinate a multiple of 0.5, both verified to turn it red); this tool is what
// measures the pixel reality behind that rule.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = "/home/zepedro/Projectos/webpi";
const SEL = process.argv[2] || "#bulkBtn svg";
const DPRS = (process.argv[3] || "2,3").split(",").map(Number);
const PORT = Number(process.argv[4] || 8990);   // the suite runs on 8901; keep clear of it
// the viewport the glyph is measured in: the phone tier and the desktop header are
// DIFFERENT artwork states (the rail FAB vs the chip), and a control that is
// display:none in this viewport measures 0x0. Default keeps the old 390 phone box.
const VP = (process.argv[5] || "390x800").split("x").map(Number);
// args in the wrong order used to end in `new WebSocket(undefined)` — a stack trace
// where a message belongs (the viewport is the FIFTH arg, after the port)
if (!Number.isInteger(PORT) || VP.length !== 2 || !VP.every((n) => Number.isInteger(n) && n > 0)) {
  console.error(`uso: node tools/pixel_phase.mjs [selector] [dprs] [porta] [LARGAxALTURA]`
    + `  (ex.: '#navBtn svg' 1,1.5 8991 1200x800)`);
  process.exit(1);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable",
  path.join(os.homedir(), ".cache/ms-playwright/chromium-1148/chrome-linux/chrome")];
const browser = BROWSERS.find(b => (b.startsWith("/") ? true : spawnSync("which", [b]).status === 0));
const box = mkdtempSync("/tmp/webpi_pix_");
cpSync(path.join(ROOT, "server.py"), path.join(box, "server.py"));
cpSync(path.join(ROOT, "static"), path.join(box, "static"), { recursive: true });
mkdirSync(path.join(box, "sessions"));
writeFileSync(path.join(box, "config.json"), JSON.stringify({
  host: "127.0.0.1", port: PORT, sessions_dir: path.join(box, "sessions"),
  push: { enabled: false, vapid_key: path.join(box, "vapid.pem") },
  pi_bin: path.join(ROOT, "tools", "pi_idle.py") }));
const server = spawn("python3", [path.join(box, "server.py")], { cwd: box, stdio: "ignore" });
process.on("exit", () => { try { server.kill(); } catch {} });
for (let i = 0; i < 40; i++) { await sleep(250);
  if ((await fetch(`http://127.0.0.1:${PORT}/api/status`).catch(() => null))?.ok) break; }
const chrome = spawn(browser, ["--headless=new", "--no-sandbox", "--disable-gpu",
  `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${box}/prof`, "--window-size=520,700",
  "--noerrdialogs", "--no-first-run"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} });
let target;
for (let i = 0; i < 60 && !target; i++) { await sleep(300);
  try { target = await (await fetch(`http://127.0.0.1:${PORT + 1}/json/new?about:blank`, { method: "PUT" })).json(); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map();
ws.onmessage = (m) => { const o = JSON.parse(m.data); if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); } };
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, (o) => res(o.result ?? o)); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => { const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) console.log("PAGE-ERR", (r.exceptionDetails.exception?.description || "").slice(0, 200));
  return r.result?.value; };
await cdp("Page.enable");

// minimal PNG reader (RGBA8, non-interlaced) — no dependencies
function readPng(buf) {
  let p = 8, w = 0, h = 0, bitDepth = 0, color = 0, interlace = 0, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString("ascii", p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; color = data[9]; interlace = data[12]; }
    else if (type === "IDAT") idat.push(data);
    p += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`png ${bitDepth}/${interlace} unsupported`);
  const ch = color === 6 ? 4 : color === 2 ? 3 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch, out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride), q = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[q++], line = raw.subarray(q, q + stride); q += stride;
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0, d = line[x];
      let v;
      if (ft === 0) v = d;
      else if (ft === 1) v = d + a;
      else if (ft === 2) v = d + b;
      else if (ft === 3) v = d + ((a + b) >> 1);
      else { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v = d + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      cur[x] = v & 255;
    }
    cur.copy(out, y * stride); prev = cur;
  }
  return { w, h, ch, px: out };
}

for (const dpr of DPRS) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: VP[0], height: VP[1], deviceScaleFactor: dpr, mobile: VP[0] <= 760 });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await sleep(2200);
  // the app's own device-grid snap is triggered by relayouts (resize / status changes);
  // a page that has just loaded and never been resized may still hold offsets computed
  // before the last layout. Ask the app the way a relayout would (no-op if it has none).
  // two rounds: the app's snap aims at the layout of the moment it runs, and the header can
  // still be settling (the model name lands late, the status text arrives over SSE). A real
  // browser re-fires resize; here the page sits still, so aim, let it settle, aim again.
  for (let i = 0; i < 3; i++) {
    await ev(`try { if (typeof snapLiveBoxes === 'function') snapLiveBoxes(); } catch (e) {}`);
    await sleep(200);
  }
  console.log('   estado do snap na página:', JSON.stringify(await ev(`(() => {
    const s = document.querySelector('#bulkBtn svg');
    if (!s) return 'sem #bulkBtn svg';
    const b = s.getBoundingClientRect();
    return { dpr: window.devicePixelRatio, rect: [+b.left.toFixed(4), +b.top.toFixed(4)],
             inline: [s.style.left || '-', s.style.top || '-'],
             cssPos: getComputedStyle(s).position,
             ultimoSnap: s.__snapLast || null };
  })()`)));
  let g = await ev(`(() => { const e = document.querySelector(${JSON.stringify(SEL)});
    if (!e) return null;
    const b = e.getBoundingClientRect();
    // raw (unrounded) too: a fractional element origin (a flex header row hands out
    // fractional boxes) means NO coordinate inside the artwork can land on the device grid
    return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height),
             raw: [+b.left.toFixed(3), +b.top.toFixed(3), +b.width.toFixed(3), +b.height.toFixed(3)] }; })()`);
  if (!g) { console.log(`--- DPR ${dpr}: alvo ${SEL} nao existe na pagina`); continue; }
  if (!g.w || !g.h) {
    // a gated control (the rail FAB, the header chip) is display:none until its gate
    // opens; opening it via its own `on` class is the honest way to measure it
    await ev(`(() => { const e = document.querySelector(${JSON.stringify(SEL)});
      const t = e.closest('.fab, #navBtn, button') || e; t.classList.add('on');
      return 1; })()`);
    await sleep(250);
    g = await ev(`(() => { const e = document.querySelector(${JSON.stringify(SEL)}); const b = e.getBoundingClientRect();
      return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height),
               raw: [+b.left.toFixed(3), +b.top.toFixed(3), +b.width.toFixed(3), +b.height.toFixed(3)] }; })()`);
    console.log(`--- DPR ${dpr}: alvo estava escondido; aberto pela sua propria classe .on -> ${g.w}x${g.h}px css`);
    if (!g.w || !g.h) { console.log(`        NADA MEDIDO: continua sem area pintada`); continue; }
  }
  let shot = await cdp("Page.captureScreenshot", { format: "png",
    clip: { x: g.x, y: g.y, width: g.w, height: g.h, scale: 1 } });   // 1 image px = 1 device px
  if (!shot.data) { console.log('   (clip falhou: ' + JSON.stringify(shot.error || shot).slice(0, 160) + ' — captura do viewport inteiro e recorte aqui)');
    shot = await cdp("Page.captureScreenshot", { format: "png" }); }
  writeFileSync(`/tmp/glyph_full_dpr${dpr}.png`, Buffer.from(shot.data, "base64"));
  const full = readPng(Buffer.from(shot.data, "base64"));
  // crop around the glyph (the capture of the whole viewport is already in device px)
  // the clip capture already comes back in device pixels, so only a full-viewport
  // capture needs cropping (cropping an already-cropped image reads empty pixels)
  const needCrop = full.w > Math.round(g.w * dpr) + 2;
  const ox = needCrop ? Math.round(g.x * dpr) : 0;
  const oy = needCrop ? Math.round(g.y * dpr) : 0;
  const cw = Math.min(full.w - ox, Math.round(g.w * dpr));
  const chh = Math.min(full.h - oy, Math.round(g.h * dpr));
  let img = full;
  if (needCrop) {
    const cut = { w: cw, h: chh, ch: full.ch, px: Buffer.alloc(cw * chh * full.ch) };
    for (let y = 0; y < chh; y++) full.px.subarray((oy + y) * full.w * full.ch + ox * full.ch,
      (oy + y) * full.w * full.ch + (ox + cw) * full.ch).copy(cut.px, y * cw * full.ch);
    img = cut;
  }
  let maxL = 0, maxAt = null;
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const o = (y * img.w + x) * img.ch;
    const L = (img.px[o] * 299 + img.px[o + 1] * 587 + img.px[o + 2] * 114) / 1000; if (L > maxL) { maxL = L; maxAt = [x, y]; } }
  console.log(`--- DPR ${dpr}: alvo ${g.w}x${g.h}px css @ ${JSON.stringify(g.raw)}, screenshot full ${full.w}x${full.h}, recorte ${img.w}x${img.h} (offset ${ox},${oy}) | brilho max ${Math.round(maxL)} em ${JSON.stringify(maxAt)}`);
  // The quantity that actually reports the reported bug is the SUBPIXEL PHASE of each
  // edge: the intensity-weighted centroid of the edge (antialiasing halo included),
  // measured in DEVICE pixels. Two edges whose spacing is a whole number of device
  // pixels antialias identically; a fractional spacing (a scale like 21.7u drawn at
  // 20 CSS px gives 3.4u x 0.9217 x dpr = fractional) puts them in different phases,
  // and the pair reads as a faint seam — «ve-se subtilmente as letras por tras».
  // Only the two TOP edges (the back bubble's top edge and the front bubble's top
  // border) — the seam the user saw. Group consecutive bright rows into one edge (a
  // plateau must not count twice), take the intensity-weighted centroid of each edge
  // with its antialiasing halo, and look at the SPACING in device pixels: a whole
  // number means both edges share one pixel phase (identical antialiasing); a
  // fraction means they beat, which is the faint seam.
  const base = 26;
  const lums = (x) => { const c = [];
    for (let y = 0; y < img.h; y++) { const o = (y * img.w + x) * img.ch;
      c.push((img.px[o] * 299 + img.px[o + 1] * 587 + img.px[o + 2] * 114) / 1000); }
    return c; };
  // the same for the VERTICAL edges (a horizontal scan across the bubbles): the phase
  // rule is per-axis, and this glyph's x phase comes from (path x − viewBox x), which is
  // a different number from path x (viewBox starts at 1.5 here) — so the verticals can be
  // sharp while the horizontals are soft, or the other way round, and only pixels say which
  const lumr = (y) => { const c = [];
    for (let x = 0; x < img.w; x++) { const o = (y * img.w + x) * img.ch;
      c.push((img.px[o] * 299 + img.px[o + 1] * 587 + img.px[o + 2] * 114) / 1000); }
    return c; };
  const vert = [];
  for (const ly of [8, 11]) {
    const y = Math.round(ly * dpr);
    if (y < 2 || y >= img.h - 2) continue;
    const row = lumr(y);
    const gs = [];
    for (let x = 0; x < row.length; x++) if (row[x] > base + 40) {
      const last = gs[gs.length - 1];
      if (last && x === last.b + 1) last.b = x; else gs.push({ a: x, b: x });
    }
    for (const g of gs) { let peak = 0, span = 0;
      for (let k = g.a; k <= g.b; k++) { if (row[k] > peak) peak = row[k]; span++; }
      vert.push({ ly, x: g.a, cov: +(peak / maxL).toFixed(2), span });
    }
  }
  const medidas = [];
  for (const lx of [7, 13, 16]) {
    const x = Math.round(lx * dpr);
    if (x < 2 || x >= img.w - 2) continue;
    const col = lums(x);
    const groups = [];
    // base+40, not 100: at DPR 1 a 1px stroke centred on a pixel boundary splits into
    // two rows of ~half ink each (≈99 here) and a threshold of 100 would report the
    // softest possible line as «nothing measured» — the exact case being investigated
    for (let y = 0; y < col.length; y++) if (col[y] > base + 40) {
      const last = groups[groups.length - 1];
      if (last && y === last.b + 1) last.b = y; else groups.push({ a: y, b: y });
    }
    if (groups.length < 2) continue;
    const centroid = (g) => { const lo = Math.max(0, g.a - 2), hi = Math.min(col.length - 1, g.b + 2);
      let num = 0, den = 0;
      for (let k = lo; k <= hi; k++) { const w = Math.max(0, col[k] - base); num += w * k; den += w; }
      return den > 0 ? num / den : (g.a + g.b) / 2; };
    const e1 = centroid(groups[0]), e2 = centroid(groups[1]);
    const gap = e2 - e1;
    // how much of the ink's own brightness a device pixel of this edge actually
    // reaches: 1.00 = the line has a fully lit core (a solid hairline on the grid);
    // ~0.5 = the stroke is split across two device pixels, no pixel fully covered —
    // which is what the eye reads as «desfocado» (and dim) on a 1x display at 100%
    const edge = (g) => { let peak = 0, span = 0;
      for (let k = g.a; k <= g.b; k++) { if (col[k] > peak) peak = col[k]; if (col[k] > base + 40) span++; }
      return { peak: Math.round(peak), cov: +(peak / maxL).toFixed(2), span }; };
    const E1 = edge(groups[0]), E2 = edge(groups[1]);
    medidas.push({ lx, gap: +gap.toFixed(3), frac: +Math.abs(gap - Math.round(gap)).toFixed(3),
                   e1: E1, e2: E2 });
  }
  if (!medidas.length) {
    // never print a verdict over nothing measured: an element that is display:none
    // (a gated control with nothing to gate on) measures 0x0 and would otherwise be
    // reported as «no seam», which is a lie, not a result
    console.log(`        NADA MEDIDO: o alvo nao tem areas pintadas (0x0?) — nenhum par de arestas encontrado`);
    continue;
  }
  const pior = Math.max(...medidas.map(m => m.frac));
  const covs = medidas.flatMap(m => [m.e1.cov, m.e2.cov]);
  const piorCov = Math.min(...covs);
  if (vert.length) console.log(`        arestas verticais (varrimento horizontal): ` + vert.map(v => `linha ${v.ly}: x=${v.x} pico ${(v.cov * maxL).toFixed(0)}/${maxL.toFixed(0)} em ${v.span}px (cobertura ${v.cov})`).join(' | ') + `  | pior ${Math.min(...vert.map(v => v.cov))}`);
  console.log(`        as duas arestas do topo: ` + medidas.map(m => `col ${m.lx}: afastamento ${m.gap}px de dispositivo (parte fraccionada ${m.frac}), arestas pico ${m.e1.peak}/${maxL} em ${m.e1.span}px e ${m.e2.peak}/${maxL} em ${m.e2.span}px (cobertura ${m.e1.cov}/${m.e2.cov})`).join(' | '));
  console.log(`        ${pior <= 0.15 ? 'NAO ha costura: as duas arestas caem na mesma fase da grelha (afastamento inteiro em px de dispositivo)'
                                      : `FASES DIFERENTES (pior ${pior}): e a costura subtil que se ve acima das bolhas`}`);
  console.log(`        ${piorCov >= 0.85 ? 'cada aresta tem um px totalmente aceso (linha nitida)' 
                                      : `ARESTA SEM NUCLEO TOTALMENTE ACESO (pior cobertura ${piorCov}): o traco esta dividido por dois px de dispositivo — a olho, desfocado e mais escuro do que a cor pedida`}`);
  }
ws.close(); chrome.kill(); server.kill(); await sleep(600);
try { rmSync(box, { recursive: true, force: true }); } catch {}
