// webpi's service worker does three jobs: it is the only legal door to a
// notification (on Chrome/Android `new Notification()` from a page is an illegal
// constructor), it receives web push, and it keeps a copy of the page's own
// *shell* so that opening the installed app with the tunnel down shows the app —
// with its own «sem ligação» state — instead of the browser's error page.
//
// It caches the shell — plus the two images a banner asks for — and NOTHING
// else, and always **network first**. Static files are served with
// `Cache-Control: no-store` precisely because the file names are never
// cache-busted, so an online load must always bring the new app.js; the cache is
// only what answers when the network fails.

// the shell, exactly as index.html asks for it, plus the banner's two images
// (see NOTE_ICONS). Deliberately NOT cached: the rest of the icons and the
// manifest (~108 KB of PNGs, and offline a missing favicon changes nothing the
// user can see) and anything under /api/ (see the fetch listener).
const SHELL = 'webpi-shell-v6';   // v6 = highlight.js joined the offline shell;
// v5 = marked went 12.0.2 -> 18.3.0 and the file is
// now the published UMD name (marked.umd.js): the old cache would keep serving a
// URL that no longer exists. Bumping this IS the retirement door (the activate
// sweep below deletes every key that is not the current one).   // v4 = the banner images joined the cache: a device
// still on v3 holds no copy of icon-192.png, so its push keeps arriving wearing
// Chrome's generic bell. Bumping this retires the old copy (the activate sweep
// below drops every other key) and re-warms the new list at install.
                                   // v2 shipped before the jump list became a modal:
// an installed app opened with the tunnel down would have served a document with
// no #navBack (the list would then sit in the composer's corner forever — the JS
// still works, the CSS anchor is the whole design). v1 predates #navFab.
// The activate sweep below drops any key that is not the current one, so bumping
// this IS the way to retire an old shell.
const ASSETS = ['/', '/static/app.css', '/static/app.js',
                '/static/vendor/marked.umd.js', '/static/vendor/purify.min.js',
                '/static/vendor/diff.min.js', '/static/vendor/highlight.min.js'];

// The two images showNotification points `icon:`/`badge:` at, cached WITH the
// shell: a push is the one part of the alert that works with the tunnel down, so
// a banner that arrives with no icon draws the OS bell and reads as «some other
// app», which is exactly what it was reported for. That this is the right door
// was measured, not assumed (a throwaway CDP probe over a sandbox whose worker
// acks every same-origin GET its fetch listener sees): a showNotification makes
// BOTH of these requests arrive **in this fetch handler**, so when the network
// fails the cache is the only thing that can answer them. 16 KB, for the one
// signal that says «this is webpi».
const NOTE_ICONS = ['/static/icon-192.png', '/static/badge-96.png'];
const CACHEABLE = ASSETS.concat(NOTE_ICONS);

self.addEventListener('install', ev => {
  ev.waitUntil((async () => {
    try {                                   // warm the shell once: an install
      const c = await caches.open(SHELL);   // done offline must not be a dead end
      await c.addAll(CACHEABLE);
    } catch (e) {}                          // no server right now: fine, try later
  })());
  self.skipWaiting();
});
self.addEventListener('activate', ev => ev.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
  return self.clients.claim();
})()));

// Everything under /api/ is never touched: the SSE stream, the beats, the
// commands, the REST. An intercepted EventSource is a killed EventSource, and no
// answer of pi's is ever copied into the cache — offline the app keeps whatever
// is already on screen, or says there is nothing to show.
self.addEventListener('fetch', ev => {
  const req = ev.request;
  if (req.method !== 'GET') return;                       // POSTs: never ours to touch
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // not ours at all
  if (url.pathname.startsWith('/api/')) return;           // the app IS the data
  ev.respondWith(
    fetch(req).then(res => {                              // network FIRST
      // only the shell and the banner images are written back: refreshing
      // anything else would let ordinary use grow the cache without bound (the
      // other icons alone are ~108 KB) and none of it is needed to answer a
      // navigation offline or to draw a banner
      if (res && res.ok && res.type === 'basic' && CACHEABLE.indexOf(url.pathname) !== -1) {
        const copy = res.clone();                         // ordinary use keeps the shell
        caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {}); // warm for the next offline trip
      }
      return res;
    }).catch(() => caches.match(req).then(hit => hit
      // a navigation is the one request worth answering without a server, and a
      // banner image is the other one (it is the alert's own face); for anything
      // we never cached (the favicon, the maskable PNG, the manifest) a miss stays
      // a miss — serving HTML where a PNG was asked for is how a quiet feature
      // grows a weird bug
      || (req.mode === 'navigate' ? caches.match('/') : Response.error()))));
});

// the page asks us to sweep the shelf: if the app is visible again, any pending
// notification has already been «answered» by the app itself. The second
// message is the dedup marker: the page is about to ring (or just rang) for
// THIS device itself, so the push riding the same settle must not add a second
// banner — the measured symptom was two rows in one second, «O pi acabou de
// responder» + «Resposta terminada», one per channel
let localAlertAt = 0;

// The banner language, kept LOCALLY by the worker. It has to be local because a
// service worker has no `localStorage` (measured on Android Chrome: `typeof
// localStorage === 'undefined'`), so this is a three-line IndexedDB: the pair
// arrives from the page (`setLang`), and a push with no server to ask reads its
// own copy. Without it the language cannot survive the exact situation the push
// exists for — the reply that carries it is the push_ack, and that reply needs
// the link that is down (measured on the phone 2025-11-21: a Portuguese device
// answering «pi has finished answering», English on a pt install).
const LANG_DB = 'webpi-lang', LANG_STORE = 'pair';
function idbOpen() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open(LANG_DB, 1);
    rq.onupgradeneeded = () => {
      if (!rq.result.objectStoreNames.contains(LANG_STORE)) rq.result.createObjectStore(LANG_STORE);
    };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
async function idbTx(mode, fn) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction(LANG_STORE, mode);
    const rq = fn(tx.objectStore(LANG_STORE));
    tx.oncomplete = () => { db.close(); res(rq); };
    tx.onerror = tx.onabort = () => { db.close(); rej(tx.error); };
  });
}
const langGet = async (e) => (await idbTx('readonly', s => s.get(e))).result || null;
const langKeys = async () => (await idbTx('readonly', s => s.getAllKeys())).result || [];
async function langPut(e, lang) {
  if (!e || !lang) return;
  const rq = await idbTx('readwrite', s => { s.put(lang, e); return s.getAllKeys(); });
  // one device is one registration is ONE subscription, so the pair the page just
  // named is the only one this device can have: everything else is an address that
  // already died (a browser hands out new endpoints over time)
  for (const k of rq.result) if (k !== e) await idbTx('readwrite', s => s.delete(k));
}
const langDel = (e) => (e ? idbTx('readwrite', s => s.delete(e)) : Promise.resolve());

self.addEventListener('message', ev => {
  if (ev.data === 'close-notes') {
    ev.waitUntil(self.registration.getNotifications().then(ns => ns.forEach(n => n.close())));
  } else if (ev.data === 'local-alert') {
    localAlertAt = Date.now();
  } else if (ev.data && ev.data.setLang) {
    ev.waitUntil(langPut(ev.data.setLang.e, ev.data.setLang.lang).catch(() => {}));
  } else if (ev.data && ev.data.dropLang) {
    ev.waitUntil(langDel(ev.data.dropLang.e).catch(() => {}));
  } else if (ev.data && ev.data.q === 'langprobe' && ev.source) {
    // the harness reads the store back through here, so «did the pair land, and
    // did the dead one go away?» is asserted instead of assumed
    const src = ev.source, ep = ev.data.e;
    // a MessageChannel port was transferred for this question, so the answer goes
    // back on the port (a `src.postMessage` would land in the page's own message
    // listener instead, and the asker would sit there waiting for nothing)
    const port = ev.ports && ev.ports[0];
    const say = (m) => { if (port) port.postMessage(m); else src.postMessage(m); };
    ev.waitUntil((async () => {
      const pairs = {};
      for (const k of await langKeys()) pairs[k] = await langGet(k);
      say({ langProbe: { asked: ep, got: await langGet(ep), pairs } });
    })().catch(() => say({ langProbe: { asked: ep, got: null, pairs: {}, err: 'idb failed' } })));
  } else if (ev.data && ev.data.q === 'imgprobe') {
    // the harness asks for the inline bytes and checks them against the file on
    // disk: the chunked encoder is exactly where a base64 silently corrupts
    const port = ev.ports && ev.ports[0], src = ev.source, p = ev.data.p;
    const say = (m) => { if (port) port.postMessage(m); else if (src) src.postMessage(m); };
    ev.waitUntil((async () => {
      const d = await imgData(p);
      say({ imgProbe: { p: p, present: !!d, chars: d ? d.length : 0,
                        head: d ? d.slice(0, 24) : '', bytes: d ? atob(d.split(',')[1]).length : 0 } });
    })());
  } else if (ev.data === 'what-rev' && ev.source) {
    // «which worker does this device run, and is its cache warm?» — answerable
    // only from a page that HAS a link, because a push's own ack needs that same
    // link and therefore cannot arrive in the one case the push exists for
    // (measured 2025-11-21: a bell arrived, `push sent (201)` was logged, and no
    // ack followed — the revision was unknowable). The page posts the answer to
    // /api/push_ack, so webpi.log carries it once per load and once per swap.
    const src = ev.source;
    ev.waitUntil((async () => {
      let cached = 0;
      try {
        const keys = await (await caches.open(SHELL)).keys();
        const have = new Set(keys.map(r => new URL(r.url).pathname));
        cached = CACHEABLE.filter(p => have.has(p)).length;
      } catch (e) {}                      // an unreadable cache reports 0, not a lie
      src.postMessage({ webpiRev: { rev: SW_REV, shell: SHELL, cached: cached,
                                    total: CACHEABLE.length } });
    })());
  }
});

// Bump on any change to the push path. The value rides every push_ack line in
// webpi.log, so «which worker does this device actually run?» is answerable from
// the server with no UI at all — an old worker is the first suspect when a push
// is sent and nothing appears.
const SW_REV = 'offline-9';   // offline-9: when our server is unreachable the banner's
// images go inline (a data: URI from the worker's own cache) instead of being
// fetched by the browser, which is the one thing that cannot answer offline.
// offline-8: the banner language now survives an offline
// push (the worker reads its own local pair). offline-7: the banner images entered
// the cache, so an
// old worker (which would still answer an offline icon request with
// Response.error) is now a visible difference, not a cosmetic one.

// --- web push (opt-in: the server only announces it when its config.json asks) ---
// Payload-less is a decision, not a shortcut: a body would need RFC 8291
// (ECDH P-256 + HKDF + AES-128-GCM) and therefore a crypto package, while the one
// thing worth saying — «the answer is in» — is a string the worker can supply
// itself. The sender must use Urgency: high: with "normal" the push service
// defers the message into the Doze maintenance window and it never arrives while
// the phone sleeps (measured: same code, one round notified, the next nothing).
const TXT = {
  pt: { done: 'O pi acabou de responder',
        expired: 'A subscrição de push expirou: volta a ligá-la nas opções do webpi' },
  en: { done: 'pi has finished answering',
        expired: 'The push subscription expired: turn it back on in the webpi options' },
};
// A service worker has NO localStorage (measured on Android Chrome: typeof
// localStorage === 'undefined'), which is why the language rides the beat into
// the server and comes back in the push_ack reply. Reading localStorage here
// used to throw and took the whole push listener down with it: no banner AND no
// ack, indistinguishable from «the push never arrived».
// The language is asked for BY ENDPOINT, not globally: the banner is per device
// and the window that could tell us its language is the one that is frozen (the
// only reason a push is needed at all), so a global «last window that beat» is
// normally the laptop's — measured symptom: a Portuguese phone answering «pi has
// finished answering». The page stores its language with its endpoint (it
// re-posts it on every load and on every language switch) and the worker names
// its own subscription here, which it can read without any page alive.
const tx = (lang) => TXT[lang] || TXT.en;

// one request that both proves the worker woke (the server logs it with its own
// clock and the language it handed back) and carries back the language of THIS
// subscription
async function ack(note, endpoint) {
  try {
    const r = await fetch('/api/push_ack', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
      // `e` is our own endpoint: it is what lets the server answer with the
      // language of THIS device instead of the last window that happened to beat
      body: JSON.stringify({ at: `${note} rev=${SW_REV} @${new Date().toISOString()}`,
                             e: endpoint || null }),
    });
    return await r.json();          // {ok, lang} — lang is THIS endpoint's, stored at subscribe time
  } catch (e) {
    return null;                    // server unreachable: the banner still shows, in English
  }
}

// the endpoint of this installation, without asking the page (it may be frozen,
// discarded or not even open). Null if the push service revoked the subscription.
async function myEndpoint() {
  try { const s = await self.registration.pushManager.getSubscription(); return s && s.endpoint; }
  catch (e) { return null; }
}

// A notification's images are fetched by the BROWSER, not by this worker (read on
// the phone 2025-11-21: with the tunnel up the π shows, with it down it does not,
// and neither this worker's cache nor its fetch handler is ever consulted — that
// was measured twice, once with the cache proven warm at 8/8). So the URL is the
// right answer while the network is there, and the only thing left when it is not
// is to hand the bytes inline. `imgFor` picks between them with a reachability
// probe, so the working online case is never traded for the offline experiment:
// server answers → the URL (exactly what ships today); server silent → a data:
// URI built from this worker's own cached copy (worst case Android refuses it and
// we are back to the bell we already have, never worse).
async function imgData(path) {
  try {
    const hit = await caches.match(path);
    if (!hit) return null;
    const buf = await hit.arrayBuffer();
    const mime = hit.headers.get('Content-Type') || 'image/png';
    // chunked: String.fromCharCode(...big) blows the argument limit, and a
    // per-byte loop is 19 000 round trips for nothing
    let bin = '';
    const u8 = new Uint8Array(buf), CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) bin += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return 'data:' + mime + ';base64,' + btoa(bin);
  } catch (e) { return null; }
}
async function imgFor(path) {
  try {
    const r = await fetch(path, { cache: 'no-store' });   // bypasses every cache on purpose
    if (r && r.ok) return { u: path, via: 'url' };
  } catch (e) {}
  const d = await imgData(path);
  return d ? { u: d, via: 'data' } : { u: path, via: 'none' };
}

async function showTurn(bodyText) {
  // cancel-then-show: a showNotification whose tag is ALREADY in the shade is
  // an in-place update, and Android never pops an update (sound + icon + the
  // refreshed row only). With the shared tag, every turn after the first one
  // still in the shade would be silently posted — measured: full alert off,
  // everything else fine. Clearing the old one makes each turn a real new
  // post, which is what pops.
  const stale = await self.registration.getNotifications({ tag: 'webpi-answer' });
  stale.forEach(n => n.cancel());
  const ic = await imgFor('/static/icon-192.png'), bd = await imgFor('/static/badge-96.png');
  await self.registration.showNotification('webpi', {
    body: bodyText, tag: 'webpi-answer', renotify: true,
    icon: ic.u, badge: bd.u,
    vibrate: [200, 100, 200], timestamp: Date.now(), data: { url: '/' },
  });
  return { ic: ic.via, bd: bd.via };          // what the ack then says it used
}

self.addEventListener('push', (ev) => {
  ev.waitUntil((async () => {
    const ep = await myEndpoint();
    // the ack goes FIRST: it is the instrument that proves the worker woke, and
    // it must survive anything the banner does afterwards
    const in_ = await ack('push in', ep);
    // the server first: it stores the language of THIS endpoint at subscribe time.
    // With no server to ask — which is the ordinary case for a push — fall back to
    // the copy the worker was handed while the page had a link, and SAY which one
    // it used, so an English banner on a Portuguese install is a log reading
    let lang = in_ && in_.lang, from = 'server';
    if (!lang) { lang = await langGet(ep); if (lang) from = 'local'; }
    // the page already rang for this very settle on this device (its notifyNow
    // is the same agent_settled, ~1s ahead of the push): stay silent, but say
    // so in the ack — «skipped» with a fresh bell behind it is the difference
    // between working dedup and a push that vanished. A frozen page never
    // marks the marker, so the case the push exists for is untouched.
    const since = Date.now() - localAlertAt;
    if (since < 5000) {
      await ack(`banner skipped: page bell rang ${since}ms ago`, ep);
      return;
    }
    try {
      const route = await showTurn(ev.data ? ev.data.text() : tx(lang).done);
      // the language the banner ACTUALLY used, and which images it ACTUALLY got,
      // in the server's own log: «the text is in the wrong language» and «the icon
      // is missing» both become readings instead of guesses. `url` = our server was
      // reachable, `data` = bytes from the worker's own cache, `none` = neither.
      await ack(`banner shown lang=${lang || 'en?'} ${from === 'local' ? '(local copy) ' : ''}`
                + `(asked the server: ${in_ ? 'yes' : 'no'}) icon=${route.ic} badge=${route.bd}`, ep);
    } catch (e) {
      await ack('banner FAILED: ' + (e && e.message ? e.message : e), ep);
    }
  })());
});

// the push service can expire or revoke a subscription and the worker cannot fix
// it alone (re-subscribing needs a user gesture), so the honest move is to say so
// in a banner the user can act on — and the language is cheap here: the ack that
// proves the worker woke carries the language of the endpoint we are losing
// (the browser's NEW endpoint is not ours yet, so the old one is the only owner
// of a language, and a worker with no server to ask falls back to English)
self.addEventListener('pushsubscriptionchange', (ev) => {
  ev.waitUntil((async () => {
    const d = ev.data || {};
    const ep = (d.oldSubscription && d.oldSubscription.endpoint)
            || (d.newSubscription && d.newSubscription.endpoint) || null;
    const in_ = await ack('pushsubscriptionchange', ep);
    const lang = (in_ && in_.lang) || (await langGet(ep));
    const ic = await imgFor('/static/icon-192.png'), bd = await imgFor('/static/badge-96.png');
    await self.registration.showNotification('webpi', {
      body: tx(lang).expired, tag: 'webpi-push-expired',
      icon: ic.u, badge: bd.u, data: { url: '/' },
    });
  })());
});

// click on the banner: focus an open app window if there is one, else open it
self.addEventListener('notificationclick', ev => {
  ev.notification.close();
  ev.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) if ('focus' in c) return c.focus();
      return self.clients.openWindow('/');
    })
  );
});
