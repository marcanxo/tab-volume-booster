// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 marcanxo
//
// background.js - service worker / orchestrator.
//
// Per tab it decides between two boost paths and routes gain to the right one:
//   element mode  → in-page content script hook (fullscreen PRESERVED)
//   capture mode  → offscreen tabCapture engine  (universal; fullscreen disabled while boosting)
//
// The choice comes from a non-destructive probe (content.js assess()). We only engage
// the in-page hook on elements that pass the pre-check, so we never silence a tab.
//
// Per-tab state lives in chrome.storage.session: clears on browser close, wiped on tab close.
// Levels the user saved for a site live in chrome.storage.local: this device, until forgotten.

// The rule that names the element a tab's level belongs on, shared with every frame (select.js).
importScripts("select.js");
const select = globalThis.vbSelect;

const TABGAIN = (id) => `tabgain:${id}`;   // number
const TABMODE = (id) => `tabmode:${id}`;   // { mode:'element'|'capture'|'paused', frameId?, conflict? }
const TABFS  = (id) => `tabfs:${id}`;      // bool: user prefers fullscreen over capture for this tab
const TABHOST = (id) => `tabhost:${id}`;   // the saved site the tab is on (kept only while it is on one)
const TABSEED = (id) => `tabseed:${id}`;   // true while the tab's level came from a saved site level, untouched since
const TABHEARD = (id) => `tabheard:${id}`; // { at, doc }: when a probe last found a heard clip no hook can take, and in which top document
const TABNOGRANT = (id) => `tabnogrant:${id}`; // true: a restore pass found no capture grant, until the popup opens
const ACTIVE_KEY = "active";               // array of tabIds with a live CAPTURE graph
const LIMITER_KEY = "useLimiter";          // storage.local, global pref
const SITE = (host) => `site:${host}`;     // storage.local: the level saved for that site (number, never unity)
const INSTALLED_KEY = "installedAt";       // storage.local: when this copy was installed or updated (ms)

// auto-restore-after-reload tuning. status:'complete' fires before YouTube attaches its
// <video>/blob, so we re-probe a few times instead of falling back to capture on the first miss.
const RESTORE_ATTEMPTS = 8;
const RESTORE_DELAY_MS = 400;

// "Off" = exactly unity (1.0×): no gain processing, so we release (and capture mode hands fullscreen
// back). Any other level - boosting (>1) OR attenuating (<1, e.g. ducking a backing track under a
// guitar) - engages the graph. TABGAIN is only ever stored at a non-unity level.
const isUnity = (g) => Math.abs(g - 1) < 1e-6;
const isActiveGain = (g) => typeof g === "number" && !isUnity(g);

const sget = async (k) => (await chrome.storage.session.get(k))[k];
const sset = (k, v) => chrome.storage.session.set({ [k]: v });
const sdel = (k) => chrome.storage.session.remove(k);
const lget = async (k) => (await chrome.storage.local.get(k))[k];
const lset = (k, v) => chrome.storage.local.set({ [k]: v });
const ldel = (k) => chrome.storage.local.remove(k);
// storage.local holds the list of sites a level was saved for, and Chrome exposes that area to
// content scripts by default. Ours never read it, so it is closed to them: out of reach of a page
// that has broken into its renderer. (storage.session is trusted-contexts-only by default.) This
// runs at every worker start. The worker is up before it injects any content script.
try {
  if (chrome.storage.local.setAccessLevel)
    chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
} catch (_) { /* a Chrome without setAccessLevel keeps its default */ }

// ---- when this copy of the extension arrived ----
// A tab that was open across an update (or a reload of the unpacked extension) still carries the
// previous copy's one-shot hook on its player. Knowing when this copy was installed lets a frame
// tell such a leftover from a foreign hook (content.js engage: 'stale-hook'). Install and update
// only: a browser update restarts every tab, so no document can hold a leftover then.
let installedAtCache = null;
function installedAt() {
  if (!installedAtCache) {
    installedAtCache = lget(INSTALLED_KEY).then((v) => (typeof v === "number" ? v : 0), () => 0);
  }
  return installedAtCache;
}
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install" && details.reason !== "update") return;
  const now = Date.now();
  installedAtCache = Promise.resolve(now);
  lset(INSTALLED_KEY, now).catch(() => {});
});

// ---- capture-mode bookkeeping ----
// All mutations of the shared active list go through one chain: mark/unmark are read-modify-writes
// on a single storage key and get called from serialized AND unserialized paths (trackEnded,
// captureFailed, tab close) - interleaving them could resurrect or lose entries.
let activeChain = Promise.resolve();
function withActiveLock(fn) {
  const p = activeChain.then(fn, fn);
  activeChain = p.then(() => {}, () => {});
  return p;
}
async function getActive() { const l = await sget(ACTIVE_KEY); return Array.isArray(l) ? l : []; }
const setActive = (l) => sset(ACTIVE_KEY, l);
const markActive = (id) => withActiveLock(async () => {
  const l = await getActive();
  if (!l.includes(id)) { l.push(id); await setActive(l); }
});
const unmarkActive = (id) => withActiveLock(async () => {
  await setActive((await getActive()).filter((x) => x !== id));
});

// ---- offscreen document (capture engine host) ----
let offscreenSetup = null;
async function offscreenExists() {
  if (chrome.offscreen.hasDocument) return chrome.offscreen.hasDocument();
  const c = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return c.length > 0;
}
async function ensureOffscreen() {
  if (await offscreenExists()) return false;
  if (offscreenSetup) { await offscreenSetup; return false; }
  offscreenSetup = chrome.offscreen
    .createDocument({ url: "offscreen.html", reasons: ["USER_MEDIA"], justification: "Apply gain to captured tab audio." })
    .finally(() => { offscreenSetup = null; });
  await offscreenSetup;
  return true;
}
// .catch: when no offscreen doc exists yet (e.g. a 'stop' for a never-captured tab, or on tab close),
// this message has no receiver and rejects with "Receiving end does not exist" - harmless, so swallow it.
const toOffscreen = (m) => chrome.runtime.sendMessage({ target: "offscreen", ...m }).catch(() => {});

// ---- content script ----
// The script goes to one document at a time, once that document has loaded (no injectImmediately:
// it must not run in a document that is still loading). Chrome holds such a call open until its
// document gets there, so nothing waits for one without a limit. Measured on Chrome 152, 156 and
// 157 with local pages (2026-11-22), the same on all three:
// A function injected into all frames with injectImmediately answers for every frame, whatever
// state its document is in: in 5 to 8 ms the first time on a page of four or five frames, in
// 24 ms on one of twenty, and in about 2 ms from then on. One frame whose thread is busy holds
// the whole answer back for as long as it is busy.
// An injection aimed at a document that has loaded (target.documentIds) settles in 1 to 5 ms,
// also while other frames of the page wait or are busy. Aimed at a document that is still loading
// it settles once that document has loaded, the top document included.
// Aimed at the empty about:blank document a frame starts with it stays open while the frame's own
// document is still to come: an iframe with loading="lazy" below the viewport, a frame whose
// server has not answered, a frame at javascript:false. It settles when the frame gets its
// document, is written into or is removed, or when the tab closes. When the frame gets its
// document, the call resolves and names the document it was sent to, and the new document comes
// without the script: nothing the first document held goes over to it.
// A document id that is gone rejects the whole call, and no other document named in that call
// gets the script. One document that waits keeps the call open for all that are named with it,
// so its settling says nothing about them. So every document has a call of its own.
// A frame the page adds after its load changes nothing in the tab's load state (no
// tabs.onUpdated event), and neither does a lazy iframe that loads. A frame that navigates
// itself brings the events of a page load.
//
// ensureContentScript therefore reads every frame first (frameFacts) and sends the script by
// what it finds.
// A document that has the script gets nothing: a page whose frames all have it costs the read.
// A lazy iframe that has not loaded gets nothing. Its parent document hears it load (content.js)
// and asks for a pass, which finds the new document.
// A sub-frame document that has loaded gets the script, and the call waits for it at most
// INJECT_GRACE_MS.
// A sub-frame document that is still loading, or an empty about:blank one, gets it as well, and
// nothing waits for that: such a call can stay open for as long as the page lives.
// The top frame is where the page itself lives, and a top document that is not ready is no
// reason to decide early. Its injection is one per tab, awaited up to INJECT_TOP_DEADLINE_MS
// from its start, and a call that finds it open past that has its answer at once.
// The read itself is awaited for INJECT_GRACE_MS, one per tab. A call that goes on without it
// answers from the top frame alone, and the read sends the script when it comes in.
// Where the script may have reached a document that no probe has asked, the injection starts one
// restore pass as it settles (a no-op in a tab without a level): one that settles after the
// grace, one into a document that was still loading, one that a late read sent, and the
// top-frame injection once a caller has given up on it. So does a read a user action went on
// without. A pass that went on without it does not: a pass probes again by itself, and a page
// with a frame that is often busy would keep passes running one after the other.
// An injection into an empty about:blank document that settles with a result within the grace
// starts no pass by that rule, and its script runs nowhere: the frame has its own document by
// then, which came without one. Where the page added the frame, nothing else reports that
// document, and the pass that sent the call may have ended at its first probe. So the frames are
// read once more as such a call settles, and the script goes out as from a late read: the
// document that came gets a call of its own, and that call starts the pass. A read started this
// way starts no further one, and a call that was rejected reads nothing, so a frame that leaves
// its empty document costs one read.
// What stays in the worker's memory: per tab the open read, the open top-frame injection and one
// record per document with an open injection. Each leaves when its call settles, so the records
// are bounded by the documents of the pages Chrome holds for the tab, the one shown and those in
// the back/forward cache, and a document is never sent a second call while its first is open.
const INJECT_FILES = ["select.js", "content.js"];
const INJECT_GRACE_MS = 250;
const INJECT_TOP_DEADLINE_MS = 10000;
const openReads = new Map();         // tabId -> the open read of the tab's frames: { p, at, done, res, left, asked }
const openDocInjections = new Map(); // tabId -> Map(documentId -> its open injection: { p, at, done, res, kick })
const openTopInjection = new Map();  // tabId -> the open injection into the top frame: { p, at, done, res, left }
// Runs in every frame at once, also in a document that is still loading. It reads three facts
// and changes nothing: the state of the document, whether the content script is in, and whether
// the document is an about:blank one without content. wait is "lazy" for the first document of
// an iframe with loading="lazy" whose own document is still to come, "empty" for any other
// about:blank document with an empty body, "" otherwise. A document a script has filled is not
// empty, whatever its address says (ad players live in such frames). An iframe whose src is
// about:blank has no document to come, lazy or not (measured: Chrome does not hold it back), and
// neither has one at a javascript: address.
function frameFacts() {
  let wait = "";
  try {
    if (location.href === "about:blank" && !(document.body && document.body.firstElementChild)) {
      wait = "empty";
      const el = window.frameElement;
      const src = el ? (el.getAttribute("src") || "").trim() : "";
      if (el && el.loading === "lazy" && (el.hasAttribute("srcdoc") || (src && !/^(about|javascript):/i.test(src)))) wait = "lazy";
    }
  } catch (_) {}
  return { state: document.readyState, has: !!window.__VB_INIT__, wait };
}
// The id of the top document in a list of frames, or null.
function topDocumentOf(results) {
  const top = Array.isArray(results) ? results.find((r) => r && r.frameId === 0) : null;
  return top && typeof top.documentId === "string" ? top.documentId : null;
}
// Resolves once p has settled, or after ms. The outcome is read from the call's record.
const settledWithin = (p, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, Math.max(0, ms));
  p.then(() => { clearTimeout(timer); resolve(); });
});
// The tab's open read of its frames, or a new one. res: the frames that answered with their
// facts, or null where the page cannot be read (chrome://, the PDF viewer and the store reject).
function readFrames(tabId) {
  const open = openReads.get(tabId);
  if (open) return open;
  const rd = { at: performance.now(), done: false, res: null, left: false, asked: false };
  rd.p = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: frameFacts })
    .then((r) => r, () => null)
    .then((r) => {
      rd.done = true;
      rd.res = Array.isArray(r)
        ? r.filter((f) => f && Number.isInteger(f.frameId) && typeof f.documentId === "string" && f.result && typeof f.result.state === "string")
        : null;
      if (openReads.get(tabId) === rd) openReads.delete(tabId);
      // Every caller has gone on without this read: the script goes out from here, and an
      // injection into a document with content starts a pass when it settles.
      if (!rd.left || !rd.res) return;
      injectDocuments(tabId, rd.res, true);
      if (rd.asked) kickRestore(tabId, true);
    });
  openReads.set(tabId, rd);
  return rd;
}
// One injection for one document. kick: its settling starts a pass whenever it comes, as for a
// document that was still loading and for one a late read sends. Any other starts one only when
// it settles after the grace. empty: the document is an empty about:blank one, and a call that
// settles within the grace reads the frames once more for the document that took its place.
function injectDocument(tabId, documentId, kick, empty) {
  const rec = { at: performance.now(), done: false, res: null, kick };
  rec.p = chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, files: INJECT_FILES })
    .then((r) => r, () => null)
    .then((r) => {
      rec.done = true;
      rec.res = r;
      const docs = openDocInjections.get(tabId);
      if (docs && docs.get(documentId) === rec) docs.delete(documentId);
      if (docs && !docs.size) openDocInjections.delete(tabId);
      // A call rejected at once has reached nothing, its document is gone: no pass for that,
      // and a document that rejected every time would keep passes running.
      if (performance.now() - rec.at >= INJECT_GRACE_MS || (r && rec.kick)) kickRestore(tabId, true);
      else if (r && empty) {
        // The frame has left its empty document, and the one it has by this time runs no script.
        // The read sends it one as a late read does, and that call starts the pass.
        const rd = readFrames(tabId);
        rd.p.then(() => { if (rd.res) injectDocuments(tabId, rd.res, true); });
      }
    });
  if (!openDocInjections.has(tabId)) openDocInjections.set(tabId, new Map());
  openDocInjections.get(tabId).set(documentId, rec);
  return rec;
}
// Sends the script to the sub-frame documents of a read that lack it, each once: a document
// with an open injection is not sent another. Returns the injections worth a short wait, those
// into documents that have loaded. late: the read came in after its callers had gone on, or an
// injection into an empty document started it as it settled. A late read starts no further
// read, so one read follows a frame that leaves its empty document and none follows that one.
function injectDocuments(tabId, frames, late) {
  const waits = [];
  for (const f of frames) {
    const s = f.result;
    if (f.frameId === 0 || s.has || s.wait === "lazy") continue;
    const loaded = s.state !== "loading" && s.wait !== "empty";
    const docs = openDocInjections.get(tabId);
    const rec = (docs && docs.get(f.documentId)) || injectDocument(tabId, f.documentId, s.state === "loading" || (late && loaded), s.wait === "empty" && !late);
    if (loaded) waits.push(rec);
  }
  return waits;
}
// The tab's open injection into its top frame, or a new one. One that is open waits for a top
// document that is not ready, and a second call would wait for the same moment. left: a caller
// gave up on it at the deadline.
function injectTopFrame(tabId) {
  const open = openTopInjection.get(tabId);
  if (open) return open;
  const top = { at: performance.now(), done: false, res: null, left: false };
  top.p = chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: INJECT_FILES })
    .then((r) => r, () => null)
    .then((r) => {
      top.done = true;
      top.res = r;
      if (openTopInjection.get(tabId) === top) openTopInjection.delete(tabId);
      if (top.left) kickRestore(tabId, true);
    });
  openTopInjection.set(tabId, top);
  return top;
}
// Resolves with the frames that have the script, each with its frameId and documentId, the top
// frame among them, or with null where the page cannot be injected or its top document is not
// ready within the deadline. inPass: a restore pass asks.
async function ensureContentScript(tabId, inPass) {
  let topRes = null;
  for (let turn = 0; ; turn++) {
    const rd = readFrames(tabId);
    await settledWithin(rd.p, rd.at + INJECT_GRACE_MS - performance.now());
    if (!rd.done) {
      rd.left = true;
      if (!inPass) rd.asked = true;
    } else if (!rd.res) return null;
    const frames = rd.done ? rd.res : [];
    const waits = injectDocuments(tabId, frames, false);
    const top = frames.find((f) => f.frameId === 0);
    if (turn === 0 && !(top && top.result.has)) {
      const t = injectTopFrame(tabId);
      const from = performance.now();
      await settledWithin(t.p, t.at + INJECT_TOP_DEADLINE_MS - from);
      if (!t.done) t.left = true;
      if (!t.res) return null;
      topRes = t.res;
      // After a long wait, or without a read, the frames are read once more: documents have
      // loaded meanwhile, and the answer names what has the script by then.
      if (!rd.done || performance.now() - from >= INJECT_GRACE_MS) continue;
    }
    for (const rec of waits) await settledWithin(rec.p, rec.at + INJECT_GRACE_MS - performance.now());
    const have = new Map();
    for (const f of frames) if (f.result.has) have.set(f.frameId, f.documentId);
    for (const rec of waits) for (const r of (rec.done && rec.res) || []) have.set(r.frameId, r.documentId);
    // The top-frame injection's answer counts for the document it reached. A read that shows
    // another top document is newer: the tab has moved on, and that document has no script yet.
    for (const r of topRes || []) if (!top || top.documentId === r.documentId) have.set(r.frameId, r.documentId);
    return [...have].map(([frameId, documentId]) => ({ frameId, documentId }));
  }
}
const toFrame = (tabId, frameId, m) =>
  chrome.tabs.sendMessage(tabId, m, frameId != null ? { frameId } : undefined).catch(() => null);
// An engage that never answers must not hang the worker: the frame runs its commands through one
// chain, so a wedged engage there stalls every later command too, and the awaiting worker op with
// it (content.js bounds its own waits; this is the belt). Past the deadline the frame is told to
// stand down - the stop queues BEHIND the late engage in the frame's chain, so even a hook that
// lands afterwards is unwound - and the engage counts as a refusal, never as a delivery failure.
const ENGAGE_DEADLINE_MS = 10000;
const ARM_DEADLINE_MS = 1000; // arm proves an AudioContext at most once per document, about 300 ms
async function engageFrame(tabId, frameId, m) {
  m = { ...m, since: await installedAt() }; // lets the frame recognize a predecessor's leftover hook
  let timer;
  const res = await Promise.race([
    toFrame(tabId, frameId, m),
    new Promise((r) => { timer = setTimeout(() => r({ ok: false, reason: "engage-timeout" }), ENGAGE_DEADLINE_MS); }),
  ]);
  clearTimeout(timer);
  if (res && res.reason === "engage-timeout") toFrame(tabId, null, { cmd: "stop" });
  return res;
}

// ---- probe: broadcast to frames, aggregate candidate reports, pick the best ----
const probeWaiters = new Map(); // probeId -> { tabId, byFrame, timer }, keyed per-probe so two
let probeSeq = 0;               //   concurrent probes for one tab (restore loop vs popup) can't clobber
const restoring = new Map();    // tabId -> true|priorMode while an auto-restore loop is in flight
const pendingRekick = new Set(); // tabIds whose element was swapped mid-restore → re-run once after

// ---- per-tab op queue: user actions (setGain / setFsPriority) run strictly in arrival order.
// Without this, a quick slider wiggle (2.0× → 1.0×) runs two setGain calls CONCURRENTLY in the
// worker, and the release can finish before the engage lands - leaving a live boost the popup
// says is off. Serializing per tab makes the last user action always win.
const opChain = new Map(); // tabId -> tail promise
function serialized(tabId, fn) {
  const tail = (opChain.get(tabId) || Promise.resolve()).catch(() => {}).then(fn);
  opChain.set(tabId, tail);
  tail.catch(() => {}).finally(() => { if (opChain.get(tabId) === tail) opChain.delete(tabId); });
  return tail;
}
// A frame's candidate report comes out of the page's renderer, which a page that has broken into
// it could write itself. So it is rebuilt field by field before any rule reads it: at most
// CAND_MAX entries, every flag a boolean, every number finite (sizes never negative), a reason
// content.js can give (anything else becomes "unknown"), safe only together with a safe reason,
// and the frame set to the one that sent it.
const CAND_MAX = 32;
const SAFE_REASONS = new Set(["mse-handle", "blob", "same-origin", "cors-enabled"]);
const UNSAFE_REASONS = new Set(["drm", "no-src", "bad-url", "cross-origin-no-cors", "cross-origin-redirect"]);
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const extent = (v) => Math.max(0, finite(v));
function candidatesFrom(raw, frameId) {
  if (!Array.isArray(raw)) return null;
  return raw.slice(0, CAND_MAX).map((c) => {
    const k = c && typeof c === "object" ? c : {};
    const reason = SAFE_REASONS.has(k.reason) || UNSAFE_REASONS.has(k.reason) ? k.reason : "unknown";
    const r = k.rect && typeof k.rect === "object" ? k.rect : {};
    return {
      safe: !!k.safe && SAFE_REASONS.has(reason), reason,
      playing: !!k.playing, ended: !!k.ended, audible: !!k.audible,
      held: !!k.held, heard: !!k.heard, played: !!k.played, video: !!k.video,
      area: extent(k.area),
      rect: { x: finite(r.x), y: finite(r.y), w: extent(r.w), h: extent(r.h) },
      frame: frameId,
    };
  });
}
// What a probe found beyond the mode itself (heardUnhookable, the top document) steers only the
// call that asked. The mode record keeps the mode.
const modeRecord = ({ heardUnhookable, doc, ...rec }) => rec;
// The moment a probe found a heard clip no hook can take, noted for the top document it found it
// in (see keepsCapture). A tab that has closed meanwhile gets no note.
async function noteHeard(tabId, doc) {
  try {
    await chrome.tabs.get(tabId);
    await sset(TABHEARD(tabId), { at: Date.now(), doc });
  } catch (_) {}
}
async function predictMode(tabId, inPass) {
  const doc = topDocumentOf(await ensureContentScript(tabId, inPass));
  return new Promise((resolve) => {
    const id = ++probeSeq;
    // byFrame: the latest report of each frame. A frame reports at once and, where a full walk of
    // its page is in flight, once more when that walk is complete (content.js): the second report
    // replaces the first, so nothing is counted twice.
    const st = { tabId, byFrame: new Map() };
    const settle = async () => {
      clearTimeout(st.timer);
      clearTimeout(st.grace);
      probeWaiters.delete(id); // delete OUR entry only, never a concurrent probe's
      // The rule every frame applies to its own elements (select.js), over all frames' reports.
      // certain: only capture can reach what plays, so waiting for a hookable element (the
      // restore loop's patience) cannot pay off. heardUnhookable: a clip no hook can take, for a
      // reason that can pass, sounded lately and stands apart from every hookable player of its
      // frame. Such a clip in a feed can sound again (see the sticky capture in restoreAfterLoad).
      // An ad laid over the content player or a hidden ad container does not count.
      const cands = [...st.byFrame.values()].flat();
      const c = select.choose(cands);
      const heardUnhookable = cands.some((k) =>
        !k.safe && k.heard && select.passing(k.reason) && select.standsApart(k, cands));
      if (heardUnhookable && doc) await noteHeard(tabId, doc);
      resolve(c.pick ? { mode: "element", frameId: c.pick.frame, heardUnhookable, doc }
                     : { mode: "capture", certain: c.certain, heardUnhookable, doc });
    };
    probeWaiters.set(id, st);
    st.timer = setTimeout(settle, 350); // ceiling for pages whose frames answer slowly or not at all
    // Early-resolve, deliberately narrow: ONLY an audibly-playing safe element in the TOP frame may
    // settle the window early (after a 50ms grace for stragglers). Anything less - muted previews,
    // ad iframes, any sub-frame - waits the full 350ms exactly as before, because settling early on
    // a fast small frame would EXCLUDE a slower main-player frame from the choice entirely, and an
    // engage that then SUCCEEDS on the wrong frame is sticky (mode + frameId persist). A top-frame
    // audible playing element losing to a bigger audible iframe answering later is the one case this
    // trades away - two simultaneously audible players is pathological, and the old multi-frame area
    // bias is an accepted residual anyway. This keeps the fast path for the cases that matter
    // (YouTube, X: player in the top frame) at zero behavior change for iframe-player sites.
    st.onCand = (frameId, cands) => {
      if (st.grace || frameId !== 0 || !cands.some((c) => c.playing && c.safe && c.audible)) return;
      st.grace = setTimeout(settle, 50);
    };
    chrome.tabs.sendMessage(tabId, { cmd: "probe" }).catch(() => {}); // broadcasts to all frames
  });
}

const getMode = async (tabId) => (await sget(TABMODE(tabId))) || null;
const setMode = (tabId, info) => sset(TABMODE(tabId), info);
const clearMode = (tabId) => sdel(TABMODE(tabId));
// True while a capture applies the tab's level. Both records are read: a restore pass clears the
// mode while the capture keeps running, and the active list can miss a live graph for a moment
// (see captureSetGain). A paused tab has no capture gain, so it does not count.
async function captureHolds(tabId) {
  const m = await getMode(tabId);
  if (m && m.mode === "capture") return true;
  return (await getActive()).includes(tabId);
}
// Sticky capture (see restoreAfterLoad): a probe that names a hookable element does not move the
// tab off a capture that holds it while the page has a clip no hook can take that sounded lately
// and stands apart (probe.heardUnhookable), or while a probe found one in the same top document
// within HEARD_WINDOW_MS. A feed drops a clip's element soon after it scrolls away, and the clip's
// heard flag goes with it: a quiet pass between two such clips would let the capture go, and the
// next clip would start at native level until a new capture runs. A user who prefers fullscreen
// is the exception: no capture runs for them, and element mode gives them both the level and
// fullscreen.
const HEARD_WINDOW_MS = 120000; // as long as content.js counts a clip as heard
async function heardLately(tabId, probe) {
  if (probe.heardUnhookable) return true;
  const h = await sget(TABHEARD(tabId));
  if (!h || !probe.doc) return false;
  // A note from another document says nothing about this one: the tab has moved on.
  if (h.doc !== probe.doc) { await sdel(TABHEARD(tabId)); return false; }
  const age = Date.now() - h.at;
  return age >= 0 && age <= HEARD_WINDOW_MS;
}
async function keepsCapture(tabId, probe) {
  if ((await sget(TABFS(tabId))) === true || !(await heardLately(tabId, probe))) return false;
  return captureHolds(tabId);
}

// ---- capture path gain control ----
async function captureSetGain(tabId, gain, useLimiter) {
  const createdFresh = await ensureOffscreen();
  if (createdFresh) await withActiveLock(() => setActive([])); // new doc → no graphs (same lock as mark/unmark)
  // Ask the engine FIRST, whatever the active list says: the list can lie in both directions.
  // Entry without a graph - the trackEnded message was lost (worker mid-restart when the capture
  // died on a navigation): an update sent into that void would leave the slider dead for the
  // TAB'S WHOLE LIFE, since a reload clears neither the list nor the tab id; the ack says "no
  // graph", the entry is healed, a fresh start follows. Graph without an entry - an unmark for
  // the OLD stream (trackEnded / captureFailed) landing after a newer start was already marked:
  // Chrome refuses a second stream id for a tab it is still capturing, so going straight to
  // getMediaStreamId would fail every slider move until release; the ack finds that graph.
  const ack = await chrome.runtime
    .sendMessage({ target: "offscreen", cmd: "update", tabId, gain, useLimiter })
    .catch(() => null);
  if (ack && ack.ok) { await markActive(tabId); return; }
  await unmarkActive(tabId);
  // Nothing answered for this tab. Whatever the engine may still hold (a graph mid-ramp after a
  // lost ack, a cancelled start) is torn down NOW, tracks included and acknowledged, so the new
  // stream id below is not refused for a capture that is still winding down.
  await chrome.runtime
    .sendMessage({ target: "offscreen", cmd: "stop", tabId, immediate: true })
    .catch(() => null);
  // Without a grant for the tab (the popup was not opened on this page) no stream id is given, and
  // Chrome says so: the extension "has not been invoked" for the page. Any other refusal (another
  // capturer holds the tab, the tab has closed) says nothing about the grant.
  let streamId;
  try { streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }); }
  catch (e) {
    const noGrant = /has not been invoked/.test(String((e && e.message) || e));
    throw Object.assign(new Error(noGrant ? "no capture grant" : "no stream id"), { noGrant });
  }
  // Marked BEFORE the start settles so a concurrent setGain routes into the acked-update path
  // (which retargets the in-flight start) instead of racing a second start. The start itself is
  // AWAITED: getUserMedia can fail asynchronously, and reporting 'capture' before the graph is
  // actually live would leave the popup showing an amber pill over a boost that never happened.
  await markActive(tabId);
  const started = await chrome.runtime
    .sendMessage({ target: "offscreen", cmd: "start", tabId, streamId, gain, useLimiter })
    .catch(() => null);
  if (!started || !started.ok) {
    await unmarkActive(tabId);
    throw new Error("capture start failed");
  }
}
async function captureStop(tabId) { toOffscreen({ cmd: "stop", tabId }); await unmarkActive(tabId); }

// ---- release (1.0× / off): tear down whichever path, restore fullscreen ----
async function release(tabId) {
  // Intent first: with the level gone, a worker death mid-release cannot leave a stored level
  // that the next reload or popup open would resurrect. Everything after is idempotent cleanup.
  await sdel(TABGAIN(tabId));
  await sdel(TABSEED(tabId));
  // Broadcast the stop to ALL frames, not just the recorded one: TABMODE can be stale or cleared
  // (mid-restore), and a re-probe may have retargeted the mode to a different frame earlier - a
  // hook we engaged anywhere must never survive a release. stop() is idempotent in every frame.
  await toFrame(tabId, null, { cmd: "stop" });
  await captureStop(tabId); // also release capture if it was the active path
  await clearMode(tabId);
}

// ---- once the in-page element hook is unavailable, decide CAPTURE vs PAUSED.
// fsPriority is the per-tab user choice "I'd rather keep native fullscreen than boost via capture".
// conflict = the element is already hooked by another app/page (the case we surface + explain).
// pass: a restore pass asks, and a start that fails for lack of a grant is noted for the tab (see
// restoreAfterLoad).
async function applyCaptureOrPause(tabId, gain, useLimiter, conflict, stale, pass) {
  // stale: the element carries our PREVIOUS copy's hook (the tab was open across an update). Same
  // capture fallback as a conflict, but the popup explains it as that - reload the tab - instead
  // of blaming the page, and offers no fullscreen toggle.
  const extra = stale ? { stale: true } : {};
  const before = JSON.stringify(await getMode(tabId)); // for the compare-and-clear in the catch
  // Whatever happens next, no element hook of OURS may stay hot underneath: a frame retarget or a
  // transient engage failure could otherwise leave element gain AND capture gain stacked (double
  // boost). The broadcast is a no-op in frames without a hook and can't touch a foreign app's hook.
  await toFrame(tabId, null, { cmd: "stop" });
  if ((await sget(TABFS(tabId))) === true) {
    await captureStop(tabId);                       // make sure nothing is capturing the tab
    const info = { mode: "paused", conflict: !!conflict, ...extra };
    await setMode(tabId, info);
    return info;                                    // fullscreen kept; boost intentionally not applied
  }
  try {
    await captureSetGain(tabId, gain, useLimiter);     // start/refresh capture FIRST…
    const info = { mode: "capture", conflict: !!conflict, ...extra };
    await setMode(tabId, info);                          // …then record the mode, so it never lies
    return info;
  } catch (e) {
    // Couldn't capture (e.g. the activeTab grant was revoked by a reload, or another app holds the
    // tab). Don't leave a 'capture' mode pointing at a graph that doesn't exist, and don't tell the
    // popup it's capturing - clear the mode and report 'none' so a later popup re-apply re-probes.
    // Compare-and-clear: only the record this call started from is dropped. The restore path
    // runs this outside the per-tab queue, and a user action may have recorded a working element
    // hook meanwhile (its captureStop is what cancelled our start) - that record must stay.
    if (JSON.stringify(await getMode(tabId)) === before) await clearMode(tabId);
    // Noted in the per-tab queue, for a tab that is still there: a tab that closes meanwhile has
    // its cleanup run behind the note or before the check. A pass runs outside that queue, so this
    // never waits on itself.
    if (pass && e && e.noGrant) {
      await serialized(tabId, async () => {
        try { await chrome.tabs.get(tabId); await sset(TABNOGRANT(tabId), true); } catch (_) {}
      });
    }
    return { mode: "none", conflict: !!conflict, failed: true, ...extra };
  }
}

// ---- main entry: set a tab's boost level ----
async function setGain(tabId, gain, useLimiter) {
  if (isUnity(gain)) { await release(tabId); return { mode: "none" }; } // unity = off (boost & attenuate both engage)

  // A level the user changes is the tab's own from here on and travels with the tab. A re-apply
  // of the same level (the popup does one on open) is not a change and keeps a seeded level seeded.
  if ((await sget(TABGAIN(tabId))) !== gain) await sdel(TABSEED(tabId));
  await sset(TABGAIN(tabId), gain);

  let info = await getMode(tabId);
  const hadMode = !!info;
  if (!info) {
    const probe = await predictMode(tabId);
    // The sticky capture of restoreAfterLoad, for a slider move that lands while no mode is
    // recorded (a restore pass has just cleared it): the capture keeps the tab, with the flags of
    // the mode that pass started from.
    if (probe.mode === "element" && (await keepsCapture(tabId, probe))) {
      const p = restoring.get(tabId);
      const pm = p && typeof p === "object" ? p : null;
      return await applyCaptureOrPause(tabId, gain, useLimiter, !!(pm && pm.conflict), !!(pm && pm.stale));
    }
    info = modeRecord(probe);
    await setMode(tabId, info);
  }

  // Element mode preserves fullscreen AND boosts, so always prefer it when the probe allows.
  if (info.mode === "element") {
    // The top frame may still be pre-armed from a restore that waited for a player (see
    // restoreAfterLoad): choosing another frame now must park whatever it holds, as a retarget
    // would, so no frame the worker does not track stays hot.
    if (!hadMode && info.frameId !== 0) await toFrame(tabId, 0, { cmd: "stop" });
    let res = await engageFrame(tabId, info.frameId, { cmd: "engage", gain, useLimiter });
    if (res === null) {
      // Delivery failure (frame gone / no receiver) - NOT a refusal. The player may live in a
      // fresh frame now (SPA replaced its iframe), so re-probe once before abandoning element mode.
      await clearMode(tabId);
      const fresh = modeRecord(await predictMode(tabId));
      await setMode(tabId, fresh);
      if (fresh.mode !== "element") return await applyCaptureOrPause(tabId, gain, useLimiter, false);
      // Retargeting to a different frame: make sure the old frame's hook (if any survived) is
      // parked at unity first - it would otherwise stay hot alongside the new one.
      if (fresh.frameId !== info.frameId) await toFrame(tabId, info.frameId, { cmd: "stop" });
      res = await engageFrame(tabId, fresh.frameId, { cmd: "engage", gain, useLimiter });
    }
    // A user action never settles on a stand-in: the player the frame took waits behind a sounding
    // element no hook can take (an ad without CORS), so the level would change nothing the user
    // hears now, and only capture reaches that element. This counts as a refusal for that reason.
    // A restore pass keeps the stand-in instead, and once the ad is over the content's own play
    // signal starts a pass that moves the tab back to element mode. A stand-in in another frame
    // (an ad frame over a top-frame player) is not visible to the frame's own rule: its engage
    // answers without standIn, and a slider move there keeps element mode.
    if (res && res.ok && res.standIn) return await applyCaptureOrPause(tabId, gain, useLimiter, false);
    // A pick without metadata got no hook, and its frame waits for it (content.js engage, waits).
    // Beside a live capture that answer moves nothing (see restoreAfterLoad): the capture keeps
    // the tab and takes the new level, with the flags of the mode a pass in flight started from,
    // and its stop to every frame disarms the frame again.
    if (res && res.ok && res.waits && (await captureHolds(tabId))) {
      const p = restoring.get(tabId);
      const pm = p && typeof p === "object" ? p : null;
      return await applyCaptureOrPause(tabId, gain, useLimiter, !!(pm && pm.conflict), !!(pm && pm.stale));
    }
    if (res && res.ok) {
      // The tab may have been in CAPTURE mode before this probe picked element (a hookable player
      // appeared after a "next episode" swap): never leave the offscreen graph applying its gain
      // UNDER the fresh element hook - the two would stack to double volume. Unconditional: the
      // active list can miss a live graph (see captureSetGain), and a stop without one is a no-op.
      await captureStop(tabId);
      return { mode: "element", confirmed: !!res.signal };
    }
    // Hook couldn't engage. reason 'already-hooked' = another app/page owns the element (a CONFLICT
    // we explain); 'stale-hook' = our own previous copy's leftover (explained as that: reload the
    // tab); other reasons (suspended / cross-origin) are ordinary capture fallbacks.
    return await applyCaptureOrPause(tabId, gain, useLimiter,
      !!(res && res.reason === "already-hooked"), !!(res && res.reason === "stale-hook"));
  }

  // Already capture/paused → re-evaluate against the current fsPriority, keeping the conflict flag.
  return await applyCaptureOrPause(tabId, gain, useLimiter, !!info.conflict, !!info.stale);
}

// ---- prepare (popup open): non-destructive predict + restore stored level ----
async function prepare(tabId) {
  const gain = (await sget(TABGAIN(tabId))) ?? 1;
  const fsPriority = (await sget(TABFS(tabId))) === true;
  const site = await siteInfo(tabId);             // { host, saved } for the popup's site row
  // If a restore is in flight, don't launch a competing probe or commit a premature mode - let
  // the restore settle. Flag it: the popup then waits for the pass to end (afterRestore) instead
  // of applying on its own. The mode shown meanwhile is the tab's mode from before the pass when
  // there was one; otherwise none at all (the popup keeps "Checking…"), never a guess.
  if (restoring.has(tabId)) {
    const p = restoring.get(tabId);                   // stashed prior mode (or `true` very briefly)
    const pm = p && typeof p === "object" ? p : null;
    return { mode: pm ? pm.mode : undefined, conflict: !!(pm && pm.conflict), stale: !!(pm && pm.stale), gain, fsPriority, restoring: true, ...site };
  }
  let info = await getMode(tabId);
  // Display-only prediction - deliberately NOT persisted. A pre-load "capture" guess would stick
  // in TABMODE and route a later boost straight to capture (fullscreen lost) even though the
  // player has long since attached a hookable element; setGain re-probes fresh instead.
  if (!info) info = await predictMode(tabId);
  return { mode: info.mode, conflict: !!info.conflict, stale: !!info.stale, gain, fsPriority, ...site };
}

// ---- who may say what ----
// A web page cannot message the extension at all (no externally_connectable). These checks are
// for the case Chrome's extension guidance asks to plan for: a page that has broken into its own
// renderer process, where it can speak with the voice of our content script. So the popup's
// commands are taken from the popup only, the capture engine's reports from the offscreen document
// only, and a page's reports (which act on the sender's own tab) from content scripts in tabs.
const extPage = (p) => chrome.runtime.getURL(p);
const fromExtPage = (s, p) => !!s && !s.tab && s.id === chrome.runtime.id && s.url === extPage(p);
const POPUP_COMMANDS = new Set(["prepare", "setGain", "setFsPriority", "afterRestore", "siteSave", "siteForget"]);
const ENGINE_REPORTS = new Set(["trackEnded", "captureFailed"]);
function allowed(msg, sender) {
  if (POPUP_COMMANDS.has(msg.type)) return fromExtPage(sender, "popup.html");
  if (ENGINE_REPORTS.has(msg.type)) return fromExtPage(sender, "offscreen.html");
  return !!(sender && sender.tab && sender.id === chrome.runtime.id); // page reports: frameCandidates, navigated, ...
}

// A capture start failed in the engine (expired streamId, another capturer, …). The bookkeeping
// is dropped so the active list and mode never claim a graph that doesn't exist. Only a CAPTURE
// record is cleared: this report arrives outside the per-tab queue, and a failed start for an old
// stream must not wipe an element mode that a newer user action has recorded meanwhile.
function onCaptureFailed(tabId) {
  unmarkActive(tabId);
  return getMode(tabId).then((m) => { if (m && m.mode === "capture") return clearMode(tabId); }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === "offscreen") return; // not for us
  if (!allowed(msg, sender)) return;               // no answer at all: nothing to learn from it
  // Opening the popup is what grants capture of the tab (activeTab), so any popup command lifts
  // the note that a restore pass found no grant there.
  if (POPUP_COMMANDS.has(msg.type) && Number.isInteger(msg.tabId)) sdel(TABNOGRANT(msg.tabId)).catch(() => {});

  if (msg.type === "frameCandidates") {
    const tabId = sender.tab && sender.tab.id;
    const cands = tabId != null ? candidatesFrom(msg.cands, sender.frameId) : null;
    if (cands) {
      // Fan out to every in-flight probe for this tab (there can be more than one). A report that
      // comes after its probe settled finds no waiter and is dropped.
      for (const st of probeWaiters.values()) {
        if (st.tabId === tabId) {
          st.byFrame.set(sender.frameId, cands);
          if (st.onCand) st.onCand(sender.frameId, cands);
        }
      }
    }
    return;
  }

  if (msg.type === "trackEnded") { unmarkActive(msg.tabId); return; } // capture stream died (reload)

  if (msg.type === "captureFailed") { onCaptureFailed(msg.tabId); return; }

  if (msg.type === "hooked") {
    // A frame took a player on its own (the click pre-hook, the self-unmute auto-hook, or a
    // pre-armed frame at the player's start). Where the worker tracks nothing yet, this frame is
    // the tab's element-mode frame from now on: a retarget or release then reaches its hook.
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return;
    const frameId = sender.frameId;
    serialized(tabId, async () => {
      // No level any more: the frame was armed a moment before a release (the release's stop
      // overtook the arm) and has just hooked at the old level. Unwind it, record nothing.
      if (!isActiveGain(await sget(TABGAIN(tabId)))) { await toFrame(tabId, frameId, { cmd: "stop" }); return; }
      // A capture applies the level to the whole tab, so a hook under it multiplies the two gains
      // (2x plays at 4x). The hook goes back to unity and the capture stays. Moving the tab to
      // element mode is the probe's call on the next restore pass, never this report's.
      if (await captureHolds(tabId)) { await toFrame(tabId, frameId, { cmd: "stop" }); return; }
      if (!(await getMode(tabId))) await setMode(tabId, { mode: "element", frameId });
    });
    return;
  }

  if (msg.type === "elementLost") {
    // The hooked element was removed (player swapped it). content.js has already torn down the
    // dead graph; patiently re-engage on the new element (same machinery as reload-restore).
    // deferIfBusy=true so a swap during an in-flight restore re-runs afterwards instead of dropping.
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) kickRestore(tabId, true);
    return;
  }

  if (msg.type === "resync") {
    // A frame came back from the back/forward cache with its old graphs and arming intact. If
    // the tab has no active level any more (the user released while the page slept - that stop
    // could not reach a frozen document), shut the resurrected boost down; otherwise re-assert
    // the stored level through the ordinary restore machinery.
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return;
    serialized(tabId, async () => {
      const g = await sget(TABGAIN(tabId));
      if (!isActiveGain(g)) {
        await toFrame(tabId, null, { cmd: "stop" });
        await clearMode(tabId);
      } else {
        kickRestore(tabId, true);
      }
    });
    return;
  }

  if (msg.type === "navigated") {
    // Same-tab transition without a page load: a player <iframe> was swapped / re-src'd
    // ("next episode"), an SPA route changed, or a first user gesture just unlocked a frame
    // whose engage was refused as 'suspended'. Re-assert the stored level. kickRestore
    // no-ops after one storage read if this tab isn't at a non-unity level.
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) kickRestore(tabId, true);
    return;
  }

  if (msg.type === "setFsPriority") {
    // Per-tab "prefer fullscreen over capture" toggle. Re-evaluate the tab from a clean slate.
    serialized(msg.tabId, async () => {
      await sset(TABFS(msg.tabId), !!msg.value);
      await clearMode(msg.tabId);
      const g = await sget(TABGAIN(msg.tabId));
      if (!isActiveGain(g)) return { mode: "none" };
      const pref = await chrome.storage.local.get(LIMITER_KEY);
      return await setGain(msg.tabId, g, pref[LIMITER_KEY] !== false);
    }).then(sendResponse).catch(() => sendResponse({ mode: "none", failed: true }));
    return true;
  }

  if (msg.type === "prepare") {
    prepare(msg.tabId).then(sendResponse).catch(() => sendResponse({ mode: "none", gain: 1 }));
    return true;
  }

  if (msg.type === "afterRestore") {
    afterRestore(msg.tabId).then(sendResponse).catch(() => sendResponse({ mode: "none", failed: true }));
    return true;
  }

  if (msg.type === "siteSave") {
    siteSave(msg.tabId, msg.level, msg.host).then(sendResponse).catch(() => sendResponse({ host: null, saved: null }));
    return true;
  }

  if (msg.type === "siteForget") {
    siteForget(msg.tabId, msg.host).then(sendResponse).catch(() => sendResponse({ host: null, saved: null }));
    return true;
  }

  if (msg.type === "setGain") {
    serialized(msg.tabId, () => setGain(msg.tabId, msg.gain, msg.useLimiter))
      .then(sendResponse)
      .catch((err) => { console.error("setGain failed:", err); sendResponse({ mode: "none", failed: true }); });
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  restoring.delete(tabId);      // forget any in-flight restore bookkeeping for the closed tab
  pendingRekick.delete(tabId);  // (the loop itself self-aborts via its non-unity gain recheck)
  // The storage cleanup runs THROUGH the per-tab op queue: an in-flight setGain would otherwise
  // rewrite tabgain/tabmode right after the deletes, leaking orphaned session entries.
  serialized(tabId, async () => {
    await sdel(TABGAIN(tabId));
    await sdel(TABFS(tabId));
    await sdel(TABHOST(tabId));
    await sdel(TABSEED(tabId));
    await sdel(TABHEARD(tabId));
    await sdel(TABNOGRANT(tabId));
    await clearMode(tabId);
    await unmarkActive(tabId);
    toOffscreen({ cmd: "stop", tabId });
  });
});

// ---- saved site levels ----
// Opt-in, per site, explicit: the user presses "save" in the popup and the level of that moment is
// kept for the site (storage.local: this device, until forgotten). It is applied when a tab ARRIVES
// on the site - a new tab, a typed address, a link from elsewhere - and never on a reload or an
// in-site navigation, so whatever the user then sets in the tab stays the tab's own, as before.
// Applying goes through the ordinary restore machinery below, with its platform limits: audible
// without a click only where the autoplay policy lets a fresh AudioContext run, otherwise with the
// first gesture on the page (the frame's one-shot retry); capture-mode sites wait for the popup,
// since no capture grant exists without it.
// Which site a tab is on is noted (TABHOST) only while the tab is on a site with a saved level:
// that note is what tells a reload or an in-site navigation from a new visit. Tabs anywhere else
// leave no trace of where they are.

// The site a URL belongs to, the way the popup shows it: the host without a leading "www.".
// Subdomains stay separate on purpose (music.youtube.com is not youtube.com). null for anything
// that is not a web page (chrome://, file://, the store), where nothing can be applied anyway.
function hostOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname.replace(/^www\./, "") || null;
  } catch (_) { return null; }
}
async function hostOfTab(tabId) {
  try { return hostOf((await chrome.tabs.get(tabId)).url); } catch (_) { return null; }
}
async function savedLevel(host) {
  if (!host) return null;
  const g = await lget(SITE(host));
  return isActiveGain(g) ? g : null;
}
// The level comes from the popup's slider, not from TABGAIN: it is what the user is looking at,
// and the setGain carrying it may still be queued. Saving "off" (unity) is a forget.
// expectHost: the site the popup names in its row. A tab that has moved on to another site since
// the popup opened must not get the click applied to a site the user never saw named; the answer
// then carries the tab's CURRENT host, which the popup recognizes as a mismatch.
async function siteSave(tabId, level, expectHost) {
  const host = await hostOfTab(tabId);
  if (!host) return { host: null, saved: null };
  if (expectHost && expectHost !== host) return { host, saved: await savedLevel(host) };
  if (isActiveGain(level)) {
    await lset(SITE(host), level);
    await noteTabsOn(host);
  } else {
    await ldel(SITE(host));
  }
  return { host, saved: await savedLevel(host) };
}
async function siteForget(tabId, expectHost) {
  const host = await hostOfTab(tabId);
  if (expectHost && expectHost !== host) return { host, saved: await savedLevel(host) };
  if (host) await ldel(SITE(host));
  return { host, saved: null };
}
// Every tab already on the site when its level is saved - not only the one saving - is noted as
// being there. The saved level is for tabs ARRIVING on the site; for a tab that was there first,
// its next reload or in-site navigation is no arrival, and its own level must stay.
async function noteTabsOn(host) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch (_) {}
  for (const t of tabs) {
    if (hostOf(t.url || "") !== host) continue;
    if ((await sget(TABHOST(t.id))) === undefined) await sset(TABHOST(t.id), host);
  }
}
// What the popup shows in its site row. Also notes a tab that sits on a saved site without a note
// (open since before an update, which clears session storage): its next reload must not count as
// a new visit, or the saved level would land on top of the one the user is about to set there.
async function siteInfo(tabId) {
  const host = await hostOfTab(tabId);
  const saved = await savedLevel(host);
  if (saved != null && (await sget(TABHOST(tabId))) === undefined) await sset(TABHOST(tabId), host);
  return { host, saved };
}
// A tab arrives on a site when its host changes. Runs through the per-tab queue, so it can never
// interleave with a user action on the same tab; the restore that applies the level runs after.
async function onArrival(tabId, url) {
  const host = hostOf(url);
  const prev = await sget(TABHOST(tabId));          // the saved site the tab was on, if any
  if (host && host === prev) return;                  // same saved site: a reload or in-site navigation
  // A level this tab only carried because of the site it came from stays behind with that site;
  // a level the user set in the tab themselves travels with the tab, as it always has.
  if ((await sget(TABSEED(tabId))) === true) await release(tabId);
  const saved = await savedLevel(host);
  if (saved == null) {
    if (prev !== undefined) await sdel(TABHOST(tabId)); // off the saved sites: no note kept
    return;
  }
  await sset(TABHOST(tabId), host);
  await sset(TABGAIN(tabId), saved);
  await sset(TABSEED(tabId), true);
  await clearMode(tabId); // whatever mode the previous site settled on says nothing about this one
}

// ---- auto-restore boost after a full-document reload / navigation ----
// A reload destroys the in-page graph (element mode) and the capture track; the per-tab gain in
// storage.session survives, but until now nothing re-applied it until the popup was reopened (bug).
// Platform realities baked in (verified against Chrome's docs):
//   • Element mode becomes audible with NO click only where the autoplay policy lets a fresh
//     AudioContext run - i.e. high-MEI origins like youtube.com. content.js refuses to hook a
//     suspended context, so low-MEI sites just wait for the popup (same as before - no regression).
//   • Capture mode can't be restarted here: a top-level reload revokes the activeTab-style capture
//     grant, so getMediaStreamId throws. applyCaptureOrPause then clears the mode (rather than
//     leaving a lie) and the stored level snaps back when the popup is reopened.
//   • status:'complete' fires before the player attaches its <video>/blob, so we retry through all
//     attempts instead of prematurely deciding "capture".
async function restoreAfterLoad(tabId, gain, useLimiter, prior) {
  // A tab that was already CAPTURE/PAUSED (DRM, cross-origin, or a known conflict) won't become
  // element-hookable just by waiting, and re-capturing after a reload usually fails anyway - so
  // don't grind the full loop for it; once there's no hookable element, apply once and stop.
  // A 'stale' capture (the previous copy's leftover hook) is no reason to expect capture again:
  // the leftover lives only as long as its document, and the popup's advice is to reload. After
  // that reload the player is hookable, so the tab restores like any other; and if the same
  // document is still there, the engage finds the leftover again and says so.
  const priorCapture = !!(prior && (prior.mode === "capture" || prior.mode === "paused") && !prior.stale);
  // While the loop waits for a player, the top frame is pre-armed with the level: the frame then
  // takes the player the instant it starts (content.js arm), instead of at this loop's next probe.
  // Top frame only: a frame the worker does not track must never hold a hook, and the frame
  // reports a hook it takes ('hooked'), so this one is tracked from then on. Choosing another
  // frame below parks it, as any retarget does.
  let armedTop = false;
  // Checked and sent in the per-tab queue, so no user action can start a capture or release the
  // level between the check and the arm (every release runs in that queue). No arm while a
  // capture holds the tab: the armed frame would take the next player in-page and its gain would
  // multiply with the capture gain. No arm either while another frame holds the element record:
  // the top frame would become a second, untracked element frame. The arm itself is bounded, so
  // a frame stuck in its command chain cannot hold the tab's queue.
  const armTop = () => serialized(tabId, async () => {
    const level = await sget(TABGAIN(tabId));
    if (!isActiveGain(level) || (await captureHolds(tabId))) return;
    const m = await getMode(tabId);
    if (m && m.mode === "element" && m.frameId !== 0) return;
    armedTop = true;
    await Promise.race([
      toFrame(tabId, 0, { cmd: "arm", gain: level, useLimiter }),
      new Promise((r) => setTimeout(r, ARM_DEADLINE_MS)),
    ]);
  });
  // A pass's capture start. One that fails for lack of a grant fails the same way in every later
  // pass, until the popup is opened on the tab (the one thing that grants capture), and every
  // attempt stops every frame (parked graphs drop to unity) and opens the offscreen document for
  // nothing. So once a pass has noted that, the next ones skip the attempt (null) and go on as
  // after a failed start: no mode, and the top frame armed where that path arms it. A user action
  // always tries (setGain), and any popup command lifts the note.
  // untracked: the frames the pass leaves without a record (the prior element frame, the frame
  // the probe picked). A failed start disarms them with the stop it sends every frame first. A
  // skip stops them itself, the top frame excepted: its arm reports every hook it takes, and its
  // parked graphs keep the level.
  const passCapture = async (level, conflict, stale, untracked) => {
    if ((await sget(TABNOGRANT(tabId))) === true) {
      for (const f of new Set(untracked || [])) if (Number.isInteger(f) && f !== 0) await toFrame(tabId, f, { cmd: "stop" });
      return null;
    }
    return applyCaptureOrPause(tabId, level, useLimiter, conflict, stale, true);
  };
  // Armed BEFORE the first probe, not after it: on a fast load the player can start inside that
  // first probe window, and a frame armed a moment too late leaves exactly the startle this
  // exists to remove. Capture-bound tabs skip it: their first probe would only disarm again.
  if (!priorCapture) { await ensureContentScript(tabId, true); await armTop(); }
  for (let i = 0; i < RESTORE_ATTEMPTS; i++) {
    // Re-read the level EVERY iteration: the user may have released (→ abort) or moved the slider
    // (→ apply the new level, not the one captured when the restore started) mid-loop.
    let g = await sget(TABGAIN(tabId));
    if (!isActiveGain(g)) return; // tab closed / dropped to 1.0× mid-restore → abort
    // The tab itself may have closed mid-loop (the serialized cleanup already ran): bail before
    // setMode/ensureOffscreen can recreate session keys or an idle offscreen doc for a dead tab.
    try { await chrome.tabs.get(tabId); } catch (_) { return; }
    const info = await predictMode(tabId, true); // content script where it is missing, then the non-destructive probe
    if (info.mode === "element") {
      // Sticky capture. A capture holds the tab, and a clip no hook can take sounded lately in a
      // place of its own: a feed that mixes hookable and unhookable clips. Moving the tab to
      // element mode for the hookable clip that is playing would flip it back to capture at the
      // next unhookable one, and every flip to capture plays that clip's start at native level.
      // So the capture keeps the tab and carries the level for every clip, with the flags of the
      // mode the pass started from. Without such media the move to element mode below stays (a
      // hookable player after a "next episode" swap). A capture that cannot go on (an active-list
      // entry without a graph, and no grant for a new one) keeps nothing: the element path below
      // takes the clip.
      if (await keepsCapture(tabId, info)) {
        const conflict = !!(prior && prior.conflict), stale = !!(prior && prior.stale);
        const r = await passCapture(g, conflict, stale);
        if (r && r.mode === "capture") {
          await reverifyGain(tabId, g, useLimiter, conflict, stale);
          return;
        }
      }
      // The element record is written only after the engage has taken the player, or has
      // answered that its frame waits for the metadata of its pick with a context that runs
      // (waits). A refused engage leaves no record, so the end of the pass and a waiting popup
      // read element mode only for a tab whose frame holds the level or takes its player at the
      // loadedmetadata.
      // The probe may have picked a DIFFERENT frame than before the swap: park the previous
      // frame's hook (if it survived) so it can't stay hot alongside the new one.
      if (prior && prior.mode === "element" && prior.frameId != null && prior.frameId !== info.frameId)
        await toFrame(tabId, prior.frameId, { cmd: "stop" });
      // Independent of the park above: when the player moves between two sub-frames, the top
      // frame was pre-armed all the same and must not stay armed alongside the new one.
      if (armedTop && info.frameId !== 0)
        await toFrame(tabId, 0, { cmd: "stop" }); // the pre-armed top frame is not the player's frame
      // The probe took a moment: re-read the level right before acting on it. A release meanwhile
      // (the user, or a tab leaving the site its seeded level belonged to, whose new document the
      // probe may just have found) must not be engaged over, and a level that changed meanwhile
      // is engaged at its new value rather than corrected afterwards.
      g = await sget(TABGAIN(tabId));
      if (!isActiveGain(g)) { await clearMode(tabId); return; }
      const res = await engageFrame(tabId, info.frameId, { cmd: "engage", gain: g, useLimiter });
      // A pick without metadata got no hook, and its frame waits for it (content.js engage, waits).
      // Beside a live capture that answer changes nothing. What the element gets can be media no
      // hook may take, and element mode would stop the capture that reaches it. Measured on a
      // player that plays an unlock clip from a slow server before media from another origin, two
      // minutes after that media was last heard (2026-11-23, Chrome 157, capture stubbed): taken
      // as element mode, the answer stops the capture, and the media plays 605 to 658 ms at the
      // site's own level until a pass starts the capture again. So the capture keeps the tab and
      // gets its record back, and the frame is stopped again, since nothing is armed beside a live
      // capture. The frame has noted the element: when it shows media a hook may take, the
      // frame's ping brings the pass that moves the tab to element mode. A release meanwhile has
      // stopped the capture and cleared the mode, and the record must not come back after it.
      if (res && res.ok && res.waits && (await captureHolds(tabId))) {
        await toFrame(tabId, info.frameId, { cmd: "stop" });
        if (prior && prior.mode === "capture" && !(await getMode(tabId))) await setMode(tabId, prior);
        if (!isActiveGain(await sget(TABGAIN(tabId)))) await clearMode(tabId);
        return;
      }
      if (res && res.ok) {
        await setMode(tabId, { mode: "element", frameId: info.frameId });
        // Same as setGain: a prior CAPTURE graph must not keep boosting under the new hook
        // (unconditional - the active list can miss a live graph, a stop without one is a no-op).
        await captureStop(tabId);
        // Engage can take seconds (the redirect probe's deadline, which a late joiner may
        // extend to CHAIN_TOTAL_MAX, plus the resume wait and measure) - re-verify the user
        // didn't release or retarget the level meanwhile; their action must always win.
        const after = await sget(TABGAIN(tabId));
        if (!isActiveGain(after)) { await toFrame(tabId, null, { cmd: "stop" }); await clearMode(tabId); }
        else if (after !== g) await engageFrame(tabId, info.frameId, { cmd: "engage", gain: after, useLimiter });
        return;
      }
      // 'already-hooked' = a conflict → resolve to capture/paused (honoring fsPriority) and stop.
      if (res && res.reason === "already-hooked") {
        if (await passCapture(g, true, false, [prior && prior.frameId, info.frameId])) await reverifyGain(tabId, g, useLimiter, true);
        return;
      }
      // Our previous copy's leftover hook (the tab was open across an update): capture until the
      // tab reloads, explained as exactly that - not as a conflict with the page.
      if (res && res.reason === "stale-hook") {
        if (await passCapture(g, false, true, [prior && prior.frameId, info.frameId])) await reverifyGain(tabId, g, useLimiter, false, true);
        return;
      }
      // The element can't be hooked safely (same-origin URL redirecting cross-origin), or its
      // one-shot hook was ours and is spent ('own-hook-lost'). Retrying can't change either -
      // fall back to capture (no conflict: nobody else owns the element), like setGain would.
      if (res && (res.reason === "cross-origin-redirect" || res.reason === "own-hook-lost")) {
        if (await passCapture(g, false, false, [prior && prior.frameId, info.frameId])) await reverifyGain(tabId, g, useLimiter, false);
        return;
      }
      // DRM (or an unparseable src) can't become hookable by waiting either. The probe calls
      // such a page capture by itself, so this answer means the page changed between the probe
      // and the engage. ('cross-origin-no-cors' deliberately stays in the wait bucket: the engage
      // saw a sounding clip the probe did not, an ad interloper perhaps, and the next probe
      // decides with that fact.)
      if (res && (res.reason === "drm" || res.reason === "bad-url")) {
        if (await passCapture(g, false, false, [prior && prior.frameId, info.frameId])) await reverifyGain(tabId, g, useLimiter, false);
        return;
      }
      // 'suspended' (low-MEI: won't run without a gesture) can't improve by retrying. A frame
      // that cannot run a context answers so for a pick with metadata and for one without.
      // Clear the stale element mode so a popup reopen probes again. No capture here. Broadcast a
      // stop FIRST: dropping the mode record also drops the frameId, so this is the last moment
      // the worker can disarm a frame that an earlier engage armed - an armed frame it no longer
      // tracks would keep self-hooking new elements at a level the slider no longer controls.
      // An engage that hit the worker's deadline is treated the same: retrying would only wait
      // out the deadline again, eight times over.
      if (res && (res.reason === "suspended" || res.reason === "engage-timeout")) {
        await toFrame(tabId, null, { cmd: "stop" });
        await clearMode(tabId);
        return;
      }
      // "no element yet / player still initializing" → keep waiting.
      // A clip the frame holds back as short ('unshown', content.js) waits here as well: the media
      // that follows it can be one a hook may take.
      await armTop();
    } else if (priorCapture || info.certain) {
      // No hookable element and this tab genuinely needs capture - it did before, or the page's
      // player is one no in-page hook can ever take (DRM, a player fed through a media stream).
      // Apply once (honors fsPriority; clears the mode rather than lying if capture can't
      // start: a reload revokes the grant, and a new visit has none until the popup is opened)
      // and stop. Waiting could not change the answer, and a popup opened meanwhile would wait
      // on a restore that probes the page for many seconds before its own apply may run.
      if (await passCapture(g, !!(prior && prior.conflict), false, [prior && prior.frameId]))
        await reverifyGain(tabId, g, useLimiter, !!(prior && prior.conflict), false);
      // No capture running after all (no grant before the popup): the verdict may have been an
      // interloper's (an ad playing where the content will), so the top frame stays armed for a
      // hookable player that starts later. With a capture live, or the tab paused, nothing is armed.
      if (!(await getMode(tabId))) await armTop();
      return;
    } else {
      await armTop(); // nothing hookable yet, nothing that rules it out: the player may still come
    }
    if (i < RESTORE_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, RESTORE_DELAY_MS));
  }
  // A player may have started while the last probe ran, and the armed top frame taken it on the
  // spot: its 'hooked' report recorded the mode (so may a user action). That is a success, not a
  // give-up, and disarming now would unwind the fresh hook to 1x until the popup is opened.
  // Read in the per-tab queue, behind any such report.
  if (await serialized(tabId, () => getMode(tabId))) return;
  // Exhausted and the tab was ELEMENT before (or had no prior): the player never re-attached a
  // hookable element in time. Do NOT force capture - that would disable native fullscreen on a tab
  // that was fullscreen-friendly. Leave the boost level stored but the mode cleared, so reopening
  // the popup re-probes (and the user can opt into capture there if they actually want it).
  // Same disarm as the 'suspended' exit above: with the mode record goes the frameId, so any
  // frame still armed from an earlier engage must stop self-hooking NOW or it never will.
  await toFrame(tabId, null, { cmd: "stop" });
  await clearMode(tabId);
  // The top frame alone stays armed past the give-up: a player that starts later still gets the
  // level in its 'play' event, and the frame's own 'hooked' report is what tracks it then.
  await armTop();
}

// After a restore-path capture apply (which can take a while: offscreen spin-up + getMediaStreamId),
// re-verify the stored level: the user may have released or moved the slider mid-apply, and their
// action must always win over the restore. Mirrors the element branch's post-engage re-check.
async function reverifyGain(tabId, applied, useLimiter, conflict, stale) {
  const after = await sget(TABGAIN(tabId));
  if (!isActiveGain(after)) {
    // Released mid-apply. Tear the paths down but DON'T touch TABGAIN: a concurrent serialized
    // setGain may have re-written it right after our read, and deleting it here would silently
    // wipe the user's newest level (their release already removed the old value itself).
    await toFrame(tabId, null, { cmd: "stop" });
    await captureStop(tabId);
    await clearMode(tabId);
  } else if (after !== applied) {
    await applyCaptureOrPause(tabId, after, useLimiter, conflict, stale);
  }
}

// A popup that opened while a restore was running waits for that pass to settle, then gets what
// a popup opened afterwards would: the mode the restore confirmed, or - where the restore could not
// apply the level - the popup's own apply. That is the case for every page only capture can reach
// (DRM, cross-origin players): a restore never starts a capture on its own, and only an opened popup
// lets one start. Waiters are served at the end of the pass, while it still counts as running, so
// a re-run queued meanwhile starts only afterwards and can never interleave with their apply.
const restoreWaiters = new Map(); // tabId -> [resolve]
function afterRestore(tabId) {
  if (!restoring.has(tabId)) return settleForPopup(tabId);
  return new Promise((resolve) => {
    if (!restoreWaiters.has(tabId)) restoreWaiters.set(tabId, []);
    restoreWaiters.get(tabId).push(resolve);
  });
}
function settleForPopup(tabId) {
  return serialized(tabId, async () => {
    const g = await sget(TABGAIN(tabId));
    if (!isActiveGain(g)) return { mode: "none" };
    const info = await getMode(tabId);
    if (info) return { mode: info.mode, conflict: !!info.conflict, stale: !!info.stale }; // the restore applied it
    const pref = await chrome.storage.local.get(LIMITER_KEY);
    return await setGain(tabId, g, pref[LIMITER_KEY] !== false);
  });
}

// Shared by reload (onUpdated) and element-swap (elementLost): patiently re-apply the stored boost.
// deferIfBusy=true (element-swap) re-runs once after an in-flight restore instead of being dropped.
async function kickRestore(tabId, deferIfBusy) {
  const gain = await sget(TABGAIN(tabId));
  if (!isActiveGain(gain)) return;         // only tabs at a non-unity level (boosted or attenuated)
  if (restoring.has(tabId)) {              // a restore is already running for this tab…
    if (deferIfBusy) pendingRekick.add(tabId); // …a swap still needs one more pass afterwards
    return;                                // (has-check + set below are ADJACENT - no await between)
  }
  restoring.set(tabId, true);
  try {
    const prior = await getMode(tabId);    // remember element vs capture/paused before we clear it
    restoring.set(tabId, prior && !prior.stale ? prior : {}); // prepare()'s display while restoring ({} = unknown; a stale leftover's mode says nothing about a reloaded page)
    await clearMode(tabId);                // stale frameId after reload/swap → force a fresh re-probe
    const pref = await chrome.storage.local.get(LIMITER_KEY);
    await restoreAfterLoad(tabId, gain, pref[LIMITER_KEY] !== false, prior);
  } finally {
    for (let w; (w = restoreWaiters.get(tabId)); ) {   // popups that opened mid-pass (afterRestore)
      restoreWaiters.delete(tabId);
      const res = await settleForPopup(tabId).catch(() => ({ mode: "none", failed: true }));
      for (const resolve of w) resolve(res);
    }
    restoring.delete(tabId);
    if (pendingRekick.delete(tabId)) kickRestore(tabId, true); // a swap arrived mid-restore → one more pass
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // status 'complete' = full load finished. changeInfo.url alone = SPA route change
  // (history.pushState) - those never reach 'complete' again, but players swap on them.
  if (changeInfo.status !== "complete" && typeof changeInfo.url !== "string") return;
  if (!tab || !tab.url) return;
  // Arrival first (it may seed or drop the level), then the ordinary restore of whatever level
  // the tab holds now. Pages that are not web pages (chrome://, the store) only register as
  // having left the previous site: nothing runs there.
  serialized(tabId, () => onArrival(tabId, tab.url)).catch(() => {}).then(() => {
    if (/^https?:/.test(tab.url)) kickRestore(tabId, true); // defer-if-busy: a signal arriving mid-restore queues one more pass
  });
});
