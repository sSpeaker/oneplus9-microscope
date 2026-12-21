'use strict';
// Microscope HUD for the Microscope camera app (com.homelab.microscope): API on :8080, proxied here as /cam/.
// Media list / delete, phone status and the shared UI config are CGI helpers of the Magisk module (/cgi-bin/).
const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const API = '/cam/api';
const CAM = `http://${location.hostname}:8080`;
const S = {
  cur: {}, caps: null, live: {}, dragging: null, mode: localStorage.getItem('mode') || 'photo',
  recording: false, since: 0, setAt: {}, cal: { x: 0.5, y: 0.5, r: 0.5 }, view: { rot: 0, flip: 'none' },
  reticle: parseInt(localStorage.getItem('reticle') || '1', 10),
};

// ---------------------------------------------------------------- helpers
function toast(msg, ms = 1800) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
const getJSON = async (u, o) => (await fetch(u, { cache: 'no-store', ...o })).json();
// Settings go out as one /api/set request at a time; values changed meanwhile are merged into the next one.
// The app applies them by replacing the repeating capture request, so this can run at full drag speed.
const Q = { pend: {}, busy: false, waiters: [] };
function camSet(obj) {
  const now = Date.now();
  for (const [k, v] of Object.entries(obj)) { S.cur[k] = v; S.setAt[k] = now; }
  Object.assign(Q.pend, obj); pump();
  return new Promise((r) => Q.waiters.push(r));
}
async function pump() {
  if (Q.busy) return; Q.busy = true;
  while (Object.keys(Q.pend).length) {
    const p = Q.pend; Q.pend = {}; const ws = Q.waiters; Q.waiters = [];
    try { const r = await fetch(`${API}/set?${new URLSearchParams(p)}`, { cache: 'no-store' }); if (!r.ok) throw 0; }
    catch (e) { toast('CAMERA NOT RESPONDING'); }
    ws.forEach((w) => w());
  }
  Q.busy = false;
}
function throttle(fn, ms) {
  let last = 0, timer = null;
  return (...a) => {
    const now = Date.now(); clearTimeout(timer);
    if (now - last >= ms) { last = now; fn(...a); } else timer = setTimeout(() => { last = Date.now(); fn(...a); }, ms - (now - last));
  };
}
function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
const P = (r, a) => [500 + r * Math.cos(a * Math.PI / 180), 500 - r * Math.sin(a * Math.PI / 180)];
function arcD(r, a0, a1) {
  const [x0, y0] = P(r, a0), [x1, y1] = P(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${Math.abs(a1 - a0) > 180 ? 1 : 0} ${a1 > a0 ? 0 : 1} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
const fmtFocus = (v) => { const d = parseFloat(v); return !(d > 0.001) ? 'INF' : `${(100 / d).toFixed(d > 2 ? 1 : 0)} CM`; };
const fmtShutter = (v) => { const s = parseInt(v, 10) / 1e9; return s >= 0.7 ? `${s.toFixed(1)} S` : `1/${Math.round(1 / s)}`; };
const fmtZoom = (v) => `${parseFloat(v).toFixed(1)}×`;
// photographic 1/3-stop scales
const SHUTTER_DEN = [8000, 6400, 5000, 4000, 3200, 2500, 2000, 1600, 1250, 1000, 800, 640, 500, 400, 320, 250, 200, 160, 125, 100,
  80, 60, 50, 40, 30, 25, 20, 15, 13, 10, 8, 6, 5, 4, 3, 2.5, 2, 1.6, 1.3, 1, 1 / 1.3, 1 / 1.6, 1 / 2];
const ISO_STEPS = [100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400];
const within = (values, [lo, hi]) => values.filter((v) => v >= lo && v <= hi).map((v) => String(Math.round(v)));
const fmtBytes = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(0)} GB` : `${(b / 1e6).toFixed(0)} MB`);

// ---------------------------------------------------------------- stage sizing
const stage = $('stage'), scope = $('scope'), live = $('live');
function resize() {
  const w = $('wrap').clientWidth, h = $('wrap').clientHeight;
  document.documentElement.style.setProperty('--S', `${Math.floor(Math.min(w, h))}px`);
  layoutLive();
}
new ResizeObserver(resize).observe($('wrap'));

// Map the microscope circle (calibrated in un-zoomed frame coordinates) onto the round viewport.
function layoutLive() {
  const D = scope.clientWidth, W = live.naturalWidth, H = live.naturalHeight;
  if (!D || !W || !H) return;
  const f = parseFloat(S.cur.zoom) || 1;          // Camera2 zoom crops around the frame center
  const cx = 0.5 + (S.cal.x - 0.5) * f, cy = 0.5 + (S.cal.y - 0.5) * f, r = S.cal.r * f;   // r in frame-height units
  const Hd = D / (2 * r), Wd = Hd * (W / H);
  const sx = S.view.flip.includes('h') ? -1 : 1, sy = S.view.flip.includes('v') ? -1 : 1;
  Object.assign(live.style, {
    width: `${Wd}px`, height: `${Hd}px`, left: `${D / 2 - cx * Wd}px`, top: `${D / 2 - cy * Hd}px`,
    transformOrigin: `${cx * Wd}px ${cy * Hd}px`, transform: `rotate(${S.view.rot}deg) scale(${sx}, ${sy})`,
  });
}

// ---------------------------------------------------------------- HUD decoration
const hud = $('hud');
(function deco() {
  el('circle', { cx: 500, cy: 500, r: 346, class: 'deco2', 'stroke-width': 1 }, hud);
  const ticks = el('g', {}, hud);
  for (let a = 0; a < 360; a += 3) {
    const major = a % 30 === 0, [x0, y0] = P(352, a), [x1, y1] = P(major ? 368 : 359, a);
    el('line', { x1: x0, y1: y0, x2: x1, y2: y1, class: major ? 'tick major' : 'tick', 'stroke-width': major ? 1.6 : 1 }, ticks);
  }
  const spin = el('g', { class: 'spin', id: 'spin' }, hud);
  el('circle', { cx: 500, cy: 500, r: 378, class: 'deco2', 'stroke-width': 1.2, 'stroke-dasharray': '2 14' }, spin);
  el('path', { d: arcD(378, 80, 100), class: 'deco2', 'stroke-width': 3 }, spin);
  el('path', { d: arcD(378, 260, 280), class: 'deco2', 'stroke-width': 3 }, spin);
  el('circle', { cx: 500, cy: 500, r: 494, class: 'deco', 'stroke-width': 1, 'stroke-dasharray': '1 9' }, hud);
  for (const a of [0, 90, 180, 270]) { const [x0, y0] = P(484, a), [x1, y1] = P(500, a); el('line', { x1: x0, y1: y0, x2: x1, y2: y1, class: 'deco2', 'stroke-width': 2 }, hud); }
})();

// ---------------------------------------------------------------- arc sliders
const R = 420;
// zone: degrees at the start of the arc reserved for list[0] (AUTO detent with hysteresis)
function Arc({ a0, a1, label, labelDir, onLabel, zone = 0 }) {
  const g = el('g', { class: 'arc' }, hud);
  const sgn = a1 > a0 ? 1 : -1, spanAbs = Math.abs(a1 - a0);
  el('path', { d: arcD(R, a0, a1), class: 'track' }, g);
  if (zone) el('path', { d: arcD(R, a0, a0 + sgn * (zone - 2)), class: 'zone' }, g);
  const ticks = el('g', {}, g);
  const fill = el('path', { d: '', class: 'fill' }, g);
  const hit = el('path', { d: arcD(R, a0, a1), class: 'hit' }, g);
  const knob = el('circle', { r: 13, class: 'knob' }, g);
  // label path: glyph "up" points outward when the path runs with decreasing angle
  const outward = labelDir === 'dec', lr = outward ? 448 : 470;
  const pid = `lp${Math.random().toString(36).slice(2, 8)}`;
  const [la0, la1] = outward ? [Math.max(a0, a1), Math.min(a0, a1)] : [Math.min(a0, a1), Math.max(a0, a1)];
  el('path', { id: pid, d: arcD(lr, la0, la1), fill: 'none' }, g);
  const lt = el('text', { class: 'lbl' }, g); const ltp = el('textPath', { href: `#${pid}`, startOffset: '0%' }, lt); ltp.textContent = label;
  const vt = el('text', { class: 'val', 'text-anchor': 'end' }, g); const vtp = el('textPath', { href: `#${pid}`, startOffset: '100%' }, vt);
  const tagId = `${pid}t`; el('path', { id: tagId, d: arcD(outward ? 395 : 392, la0, la1), fill: 'none' }, g);
  const tt = el('text', { class: 'tag', 'text-anchor': 'middle' }, g); const ttp = el('textPath', { href: `#${tagId}`, startOffset: '50%' }, tt);
  // ignore a label "click" that is really the end of a drag on the arc next to it
  if (onLabel) lt.addEventListener('click', () => { if (Date.now() - (S.lastDragEnd || 0) > 600) onLabel(); });

  const api = { list: [], idx: 0, onInput: null, onCommit: null, onGrab: null, g };
  const ang = (i) => {
    const n = api.list.length;
    if (!zone) return a0 + (n > 1 ? i / (n - 1) : 0) * (a1 - a0);
    if (i <= 0) return a0 + sgn * zone / 2;
    return a0 + sgn * (zone + (n > 2 ? (i - 1) / (n - 2) : 0) * (spanAbs - zone));
  };
  api.setList = (list) => {
    if (list.length === api.list.length) { api.list = list; return; }
    api.list = list; ticks.innerHTML = '';
    const n = Math.min(list.length, 24); if (n < 1) return;
    for (let k = 0; k <= n; k++) {
      const a = a0 + sgn * (zone + (k / n) * (spanAbs - zone)), major = k % 4 === 0, [x0, y0] = P(R - 22, a), [x1, y1] = P(R - (major ? 38 : 30), a);
      el('line', { x1: x0, y1: y0, x2: x1, y2: y1, class: major ? 'tick major' : 'tick', 'stroke-width': major ? 2 : 1 }, ticks);
    }
  };
  api.draw = () => {
    const a = ang(api.idx), [x, y] = P(R, a);
    fill.setAttribute('d', Math.abs(a - a0) < 0.01 ? '' : arcD(R, a0, a)); knob.setAttribute('cx', x); knob.setAttribute('cy', y);
  };
  api.set = (i) => { api.idx = Math.max(0, Math.min(api.list.length - 1, i)); api.draw(); };
  api.text = (s) => { vtp.textContent = s; };
  api.tag = (s) => { ttp.textContent = s || ''; };
  api.off = (b) => g.classList.toggle('off', !!b);
  api.nearest = (val) => {
    let best = 0, bd = Infinity; const v = parseFloat(val);
    api.list.forEach((x, i) => { const d = Math.abs(parseFloat(x) - v); if (d < bd) { bd = d; best = i; } });
    return best;
  };
  // wheel / key steps: show at once, send one command 250 ms after the last step
  let stepT = null;
  api.step = (d) => {
    if (!api.list.length) return; if (api.onGrab) api.onGrab(); api.set(api.idx + d); if (api.onInput) api.onInput(api.idx);
    clearTimeout(stepT); stepT = setTimeout(() => { if (api.onCommit) api.onCommit(api.idx); }, 250);
  };

  const fromEvent = (e) => {
    const p = hud.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
    const q = p.matrixTransform(hud.getScreenCTM().inverse());
    const th = Math.atan2(500 - q.y, q.x - 500) * 180 / Math.PI;
    const d = Math.max(0, Math.min(spanAbs, (((th - a0 + 540) % 360) - 180) * sgn));   // degrees along the arc
    const n = api.list.length;
    if (!zone) return Math.round(d / spanAbs * (n - 1));
    if (d < zone - 2) return 0;                                   // inside the AUTO detent
    if (d < zone + 3) return api.idx === 0 ? 0 : 1;               // hysteresis band
    return 1 + Math.round((d - zone) / (spanAbs - zone) * (n - 2));
  };
  hit.addEventListener('pointerdown', (e) => {
    if (!api.list.length) return;
    e.preventDefault(); hit.setPointerCapture(e.pointerId); api.dragging = true; S.dragging = api;
    if (api.onGrab) api.onGrab();
    const i = fromEvent(e); if (i !== api.idx) { api.set(i); if (api.onInput) api.onInput(i); }
  });
  hit.addEventListener('pointermove', (e) => {
    if (!api.dragging) return;
    const i = fromEvent(e); if (i !== api.idx) { api.set(i); if (api.onInput) api.onInput(i); }
  });
  const end = () => { if (!api.dragging) return; api.dragging = false; S.dragging = null; S.lastDragEnd = Date.now(); if (api.onCommit) api.onCommit(api.idx); };
  hit.addEventListener('pointerup', end); hit.addEventListener('pointercancel', end);
  hit.addEventListener('wheel', (e) => { e.preventDefault(); api.step(e.deltaY < 0 ? 1 : -1); }, { passive: false });
  return api;
}

// focus: left (bottom INF -> top near), exposure: right (bottom short -> top long), zoom: top (left -> right), iso: bottom (left -> right)
const arcs = {
  focus: Arc({ a0: 216, a1: 144, label: 'FOCUS', labelDir: 'dec', onLabel: () => autofocus() }),
  exposure: Arc({ a0: -36, a1: 36, label: 'EXPOSURE', labelDir: 'dec', zone: 12, onLabel: () => setManual(S.cur.ae !== 'manual') }),
  zoom: Arc({ a0: 126, a1: 54, label: 'ZOOM', labelDir: 'dec', onLabel: () => { arcs.zoom.set(0); sendZoom(0); } }),
  iso: Arc({ a0: 234, a1: 306, label: 'ISO', labelDir: 'inc', zone: 12, onLabel: () => setManual(S.cur.ae !== 'manual') }),
};
const AUTO = 'AUTO';
const FOCUS_STEP = 0.025;   // diopters per arc step

// ---------------------------------------------------------------- focus
arcs.focus.onInput = (i) => { const f = arcs.focus.list[i]; arcs.focus.text(fmtFocus(f)); camSet({ af: 'manual', focus: f }); syncTags(); };
arcs.focus.onCommit = (i) => camSet({ af: 'manual', focus: arcs.focus.list[i] });
async function autofocus() { S.cur.af = 'auto'; S.setAt.af = Date.now(); syncTags(); await fetch(`${API}/af`, { cache: 'no-store' }); toast('AUTOFOCUS'); }
function focusInfinity() { arcs.focus.set(0); arcs.focus.text('INF'); camSet({ af: 'manual', focus: 0 }); syncTags(); }

// ---------------------------------------------------------------- exposure / iso
// Position 0 on both arcs is AUTO. Camera2 turns shutter and ISO manual together (AE off), so AUTO on one arc
// means AUTO on both; any value on one arc makes both manual (the other arc takes its last manual value).
S.last = { exposure: localStorage.getItem('lastExp') || '16666667', iso: localStorage.getItem('lastIso') || '100' };
const fmtExp = (v) => (v === AUTO || v === undefined ? AUTO : fmtShutter(v));
const fmtIso = (v) => (v === AUTO || v === undefined ? AUTO : String(v));
function restoreLast(which) {
  const a = arcs[which], i = Math.max(1, a.nearest(S.last[which]));
  a.set(i); a.text(which === 'iso' ? fmtIso(a.list[i]) : fmtExp(a.list[i]));
}
function sendManual() {
  camSet({ ae: 'manual', exp: arcs.exposure.list[arcs.exposure.idx], iso: arcs.iso.list[arcs.iso.idx] });
}
function setManual(on) {
  if (on) { for (const w of ['exposure', 'iso']) if (arcs[w].idx === 0) restoreLast(w); sendManual(); toast('MANUAL EXPOSURE'); }
  else { for (const w of ['exposure', 'iso']) { arcs[w].set(0); } camSet({ ae: 'auto' }); toast('AUTO EXPOSURE'); }
  syncTags();
}
function expIsoInput(which, i) {
  const a = arcs[which], v = a.list[i], other = which === 'iso' ? 'exposure' : 'iso';
  a.text(which === 'iso' ? fmtIso(v) : fmtExp(v));
  if (i === 0) { arcs[other].set(0); if (S.cur.ae !== 'auto') camSet({ ae: 'auto' }); syncTags(); return; }
  S.last[which] = v; localStorage.setItem(which === 'iso' ? 'lastIso' : 'lastExp', v);
  if (arcs[other].idx === 0) restoreLast(other);
  sendManual(); syncTags();
}
arcs.exposure.onInput = (i) => expIsoInput('exposure', i);
arcs.iso.onInput = (i) => expIsoInput('iso', i);
arcs.exposure.onCommit = (i) => expIsoInput('exposure', i);
arcs.iso.onCommit = (i) => expIsoInput('iso', i);

// ---------------------------------------------------------------- zoom (true sensor crop, Camera2 zoom ratio)
const sendZoom = (i) => { camSet({ zoom: arcs.zoom.list[i] }); layoutLive(); };
arcs.zoom.onInput = (i) => { arcs.zoom.text(fmtZoom(arcs.zoom.list[i])); sendZoom(i); };
arcs.zoom.onCommit = (i) => sendZoom(i);

function syncTags() {
  const af = S.cur.af;
  arcs.focus.tag(af === 'manual' ? 'MF' : af === 'auto' ? 'AF…' : 'AF-C');
  const man = S.cur.ae === 'manual';
  arcs.exposure.off(!man); arcs.iso.off(!man);
  arcs.exposure.tag(man ? 'MAN' : 'AUTO'); arcs.iso.tag(man ? 'MAN' : 'AUTO');
}

// ---------------------------------------------------------------- status sync (cheap on the new app: every second)
function buildLists() {
  const c = S.caps;
  const fl = []; for (let d = 0; d <= c.minFocus + 1e-6; d += FOCUS_STEP) fl.push(Math.round(d * 1000) / 1000);
  arcs.focus.setList(fl);
  arcs.exposure.setList([AUTO, ...within(SHUTTER_DEN.map((d) => 1e9 / d), c.exp)]);
  arcs.iso.setList([AUTO, ...within(ISO_STEPS, c.iso)]);
  const zl = []; for (let z = c.zoom[0]; z <= c.zoom[1] + 1e-6; z += 0.1) zl.push(Math.round(z * 10) / 10);
  arcs.zoom.setList(zl);
  $('awb').innerHTML = c.awb.map((v) => `<option value="${v}">${v}</option>`).join('');
  $('preview').innerHTML = c.previewSizes.map((v) => `<option>${v}</option>`).join('');
  $('ev').min = c.ev[0]; $('ev').max = c.ev[1];
  $('caps-info').textContent = `Photo ${c.photo} · video ${c.video || 'n/a'} · H.264 · focus 0–${c.minFocus.toFixed(2)} D · ISO ${c.iso[0]}–${c.iso[1]}`;
}
async function loadCam() {
  if (S.dragging) return;
  try {
    const d = await getJSON(`${API}/status`);
    const first = !S.caps; S.caps = d.caps; S.live = d.live;
    if (first || arcs.zoom.list.length === 0) buildLists();
    const now = Date.now(), cur = d.settings;
    for (const [k, t] of Object.entries(S.setAt)) if (now - t < 1500 && S.cur[k] !== undefined) cur[k] = S.cur[k];
    S.cur = cur;
    if (d.recording !== S.recording) setRecording(d.recording, d.recSince / 1000);
    // focus: manual -> setting, AF -> live lens position
    const fv = S.cur.af === 'manual' ? S.cur.focus : S.live.focus;
    if (!arcs.focus.dragging) { arcs.focus.set(arcs.focus.nearest(fv)); arcs.focus.text(fmtFocus(fv)); }
    // exposure / iso: manual -> settings; auto -> knob on AUTO, text shows what the camera chose
    const man = S.cur.ae === 'manual';
    if (!arcs.exposure.dragging) {
      if (man) { arcs.exposure.set(Math.max(1, arcs.exposure.nearest(S.cur.exp))); arcs.exposure.text(fmtShutter(S.cur.exp)); }
      else { arcs.exposure.set(0); arcs.exposure.text(S.live.exp ? fmtShutter(S.live.exp) : AUTO); }
    }
    if (!arcs.iso.dragging) {
      if (man) { arcs.iso.set(Math.max(1, arcs.iso.nearest(S.cur.iso))); arcs.iso.text(String(S.cur.iso)); }
      else { arcs.iso.set(0); arcs.iso.text(S.live.iso ? String(S.live.iso) : AUTO); }
    }
    if (!arcs.zoom.dragging) { arcs.zoom.set(arcs.zoom.nearest(S.cur.zoom)); arcs.zoom.text(fmtZoom(S.cur.zoom)); }
    syncTags(); layoutLive();
    for (const k of ['awb', 'nr', 'edge', 'preview']) if (document.activeElement !== $(k)) $(k).value = S.cur[k];
    if (document.activeElement !== $('quality')) { $('quality').value = S.cur.quality; $('quality-o').textContent = S.cur.quality; }
    if (document.activeElement !== $('ev')) { $('ev').value = S.cur.ev; $('ev-o').textContent = fmtEv(S.cur.ev); }
    $('awbLock').checked = !!S.cur.awbLock;
    $('t-light').classList.toggle('on', !!S.cur.torch);
    $('wb-txt').textContent = `WB ${String(S.cur.awb).toUpperCase()}${S.cur.awbLock ? ' · LOCK' : ''}`;
    if (d.error) toast(`CAMERA: ${d.error}`, 4000);
  } catch (e) { /* app restarting */ }
}
const fmtEv = (v) => { const ev = v * (S.caps ? S.caps.evStep : 1 / 6); return `${ev > 0 ? '+' : ''}${ev.toFixed(1)} EV`; };
for (const k of ['awb', 'nr', 'edge']) $(k).addEventListener('change', (e) => camSet({ [k]: e.target.value }));
$('preview').addEventListener('change', (e) => { camSet({ preview: e.target.value }); toast('RESTARTING CAMERA…'); setTimeout(restartLive, 1500); });
$('awbLock').addEventListener('change', (e) => camSet({ awbLock: e.target.checked ? 1 : 0 }));
$('quality').addEventListener('input', (e) => { $('quality-o').textContent = e.target.value; });
$('quality').addEventListener('change', (e) => camSet({ quality: e.target.value }));
$('ev').addEventListener('input', (e) => { $('ev-o').textContent = fmtEv(e.target.value); camSet({ ev: e.target.value }); });
for (const k of ['rot', 'flip']) $(k).addEventListener('change', (e) => { S.view[k] = k === 'rot' ? parseInt(e.target.value, 10) : e.target.value; layoutLive(); saveUi(); });

async function loadPhone() {
  try {
    const d = await getJSON('/cgi-bin/status');
    $('bat-txt').textContent = `BAT ${d.battery}%${d.charging_enabled ? ' ↑' : ' HOLD'}`;
    $('tmp-txt').textContent = `${(d.temp / 10).toFixed(1)} °C`;
    $('cnt-txt').textContent = `${d.photos} FILES`;
    $('free-txt').textContent = `${fmtBytes(d.free_bytes)} FREE`;
    $('gal-badge').textContent = d.photos || '';
  } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------- live view
// Live view, straight from the camera app on :8080 (CORS open):
//  STREAM - /stream.mjpg on one persistent connection, parsed here; only the newest complete frame is drawn. The app
//           itself sends every client only its newest frame, so there is no server-side queue either.
//           If the network still cannot keep up (reader never waits for data for 3 s) we switch to PULL.
//  PULL   - two workers fetch /frame.jpg; only frames newer than the one on screen are shown. STREAM is retried every 30 s.
const LV = { mode: 'stream', gen: 0, ctl: null, retryAt: 0, pending: null, rendering: false };
const fps = { n: 0, t: performance.now(), v: 0 };
let liveUrl = null, liveW = 0, liveH = 0, liveFails = 0, seqNext = 0, seqShown = -1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function showFrame(url) {
  live.src = url;                                   // already decoded, swaps instantly
  const old = liveUrl; liveUrl = url; if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
  if (live.naturalWidth !== liveW || live.naturalHeight !== liveH) { liveW = live.naturalWidth; liveH = live.naturalHeight; layoutLive(); }
  fps.n++; const now = performance.now();
  if (now - fps.t > 1000) {
    fps.v = fps.n * 1000 / (now - fps.t); fps.n = 0; fps.t = now;
    $('live-dot').className = 'dot ok'; $('live-txt').textContent = `LIVE · ${fps.v.toFixed(0)} FPS${LV.mode === 'pull' ? ' · PULL' : ''}`;
    $('res-txt').textContent = `${liveW}×${liveH}`;
  }
}
function noSignal() { $('live-dot').className = 'dot bad'; $('live-txt').textContent = 'NO SIGNAL'; }
async function render() {           // decode + show the newest pending frame; older ones are simply replaced
  if (LV.rendering) return; LV.rendering = true;
  while (LV.pending) {
    const blob = LV.pending; LV.pending = null;
    const url = URL.createObjectURL(blob);
    try { const im = new Image(); im.src = url; await im.decode(); showFrame(url); } catch (e) { URL.revokeObjectURL(url); }
  }
  LV.rendering = false;
}

async function streamLoop(gen) {
  while (gen === LV.gen) {
    if (document.hidden) { await sleep(500); continue; }
    const ctl = new AbortController(); LV.ctl = ctl;
    try {
      const r = await fetch(`${CAM}/stream.mjpg?t=${Date.now()}`, { cache: 'no-store', signal: ctl.signal });
      if (!r.ok) throw new Error(`stream ${r.status}`);
      const rd = r.body.getReader();
      let buf = new Uint8Array(1 << 21), len = 0, start = -1, scan = 0;
      let waited = 0, winT = performance.now(), backlogged = 0;
      for (;;) {
        const t0 = performance.now(); const { value, done } = await rd.read(); const w = performance.now() - t0;
        if (done || gen !== LV.gen || document.hidden) break;
        if (w > 4) waited += w;
        if (len + value.length > buf.length) { const nb = new Uint8Array(Math.max(buf.length * 2, len + value.length)); nb.set(buf.subarray(0, len)); buf = nb; }
        buf.set(value, len); len += value.length;
        for (;;) {                                   // JPEG frames: FF D8 ... FF D9
          if (start < 0) {
            let i = scan; for (; i < len - 1; i++) if (buf[i] === 0xff && buf[i + 1] === 0xd8) break;
            if (i >= len - 1) { scan = Math.max(0, len - 1); break; }
            start = i; scan = i + 2;
          }
          let j = scan; for (; j < len - 1; j++) if (buf[j] === 0xff && buf[j + 1] === 0xd9) break;
          if (j >= len - 1) { scan = Math.max(start + 2, len - 1); break; }
          LV.pending = new Blob([buf.slice(start, j + 2)], { type: 'image/jpeg' }); render();
          buf.copyWithin(0, j + 2, len); len -= j + 2; start = -1; scan = 0;
        }
        liveFails = 0;
        const now = performance.now();
        if (now - winT >= 1000) {                    // backlog check once per second
          backlogged = waited / (now - winT) < 0.1 ? backlogged + 1 : 0;
          waited = 0; winT = now;
          if (backlogged >= 3) { LV.mode = 'pull'; LV.retryAt = now + 30000; toast('SLOW NETWORK · LOW-LAG MODE'); break; }
        }
      }
      ctl.abort();
    } catch (e) { if (++liveFails > 2) noSignal(); await sleep(1000); }
    if (LV.mode === 'pull' && gen === LV.gen) { startPull(); return; }
  }
}

async function pullWorker(gen, delay) {
  await sleep(delay);
  while (gen === LV.gen && LV.mode === 'pull') {
    if (document.hidden) { await sleep(500); continue; }
    if (performance.now() > LV.retryAt) { LV.mode = 'stream'; startStream(); return; }
    const seq = seqNext++;
    try {
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(`${CAM}/frame.jpg?t=${Date.now()}-${seq}`, { cache: 'no-store', signal: ctl.signal });
      if (!r.ok) throw new Error(r.status);
      const url = URL.createObjectURL(await r.blob()); clearTimeout(to);
      const im = new Image(); im.src = url; await im.decode();
      if (seq > seqShown) { seqShown = seq; showFrame(url); } else URL.revokeObjectURL(url);
      liveFails = 0;
    } catch (e) { if (++liveFails > 3) noSignal(); await sleep(liveFails > 3 ? 1500 : 200); }
  }
}
function startStream() { const g = ++LV.gen; if (LV.ctl) LV.ctl.abort(); streamLoop(g); }
function startPull() { const g = ++LV.gen; if (LV.ctl) LV.ctl.abort(); pullWorker(g, 0); pullWorker(g, 60); }
function liveLoop() { LV.mode = 'stream'; startStream(); }
function restartLive() { liveW = 0; liveH = 0; if (LV.mode === 'stream') startStream(); }   // new resolution

// wheel over the viewport = fine focus; pinch = zoom
scope.addEventListener('wheel', (e) => { e.preventDefault(); arcs.focus.step(e.deltaY < 0 ? 1 : -1); }, { passive: false });
const pts = new Map(); let pinch0 = 0, zoom0 = 0;
scope.addEventListener('pointerdown', (e) => { pts.set(e.pointerId, e); if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch0 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); zoom0 = arcs.zoom.idx; } });
scope.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, e);
  if (pts.size === 2 && pinch0) {
    const [a, b] = [...pts.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const i = Math.round(zoom0 + (d / pinch0 - 1) * 40); if (i !== arcs.zoom.idx) { arcs.zoom.set(i); arcs.zoom.onInput(arcs.zoom.idx); }
  }
});
const pend = (e) => { pts.delete(e.pointerId); if (pts.size < 2 && pinch0) { pinch0 = 0; arcs.zoom.onCommit(arcs.zoom.idx); } };
scope.addEventListener('pointerup', pend); scope.addEventListener('pointercancel', pend);
scope.style.touchAction = 'none';

// ---------------------------------------------------------------- reticle
const RETICLES = ['OFF', 'CROSS', 'SCALE', 'GRID', 'RINGS'];
function drawReticle() {
  const s = $('reticle'); s.innerHTML = ''; const kind = RETICLES[S.reticle];
  const L = (x1, y1, x2, y2) => el('line', { x1, y1, x2, y2 }, s);
  if (kind === 'CROSS' || kind === 'SCALE') { L(500, 0, 500, 1000); L(0, 500, 1000, 500); }
  if (kind === 'SCALE') for (let i = -9; i <= 9; i++) { if (!i) continue; const p = 500 + i * 50, h = i % 5 === 0 ? 22 : 11; L(p, 500 - h, p, 500 + h); L(500 - h, p, 500 + h, p); }
  if (kind === 'GRID') for (let i = 1; i < 10; i++) { L(i * 100, 0, i * 100, 1000); L(0, i * 100, 1000, i * 100); }
  if (kind === 'RINGS') { for (const r of [100, 200, 300, 400]) el('circle', { cx: 500, cy: 500, r }, s); L(490, 500, 510, 500); L(500, 490, 500, 510); }
  $('t-ret').classList.toggle('on', S.reticle !== 0);
  $('t-ret').title = `Reticle: ${kind} (R)`;
}
$('t-ret').onclick = () => { S.reticle = (S.reticle + 1) % RETICLES.length; localStorage.setItem('reticle', S.reticle); drawReticle(); toast(`RETICLE ${RETICLES[S.reticle]}`); };

// ---------------------------------------------------------------- capture
function setMode(m) {
  if (S.recording) return;
  S.mode = m; localStorage.setItem('mode', m);
  $('mode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === m));
  $('shutter').classList.toggle('video', m === 'video'); $('mode-txt').textContent = m.toUpperCase();
}
$('mode').querySelectorAll('button').forEach((b) => b.onclick = () => setMode(b.dataset.v));
function setRecording(on, since) {
  S.recording = on; S.since = since || 0;
  $('shutter').classList.toggle('recording', on); $('rec-badge').classList.toggle('hidden', !on);
  $('spin').classList.toggle('fast', on);
  if (on) setMode('video');
}
setInterval(() => {
  if (!S.recording) return; const s = Math.max(0, Math.floor(Date.now() / 1000 - S.since));
  $('rec-time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}, 500);

async function capture() {
  const b = $('shutter'); if (b.disabled) return; b.disabled = true;
  try {
    if (S.mode === 'photo') {
      $('spin').classList.add('fast'); toast('CAPTURING…', 15000);
      const d = await getJSON(`${API}/photo`, { method: 'POST' });
      const f = $('flash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
      toast(d.ok ? `SAVED ${d.name} · ${(d.size / 1e6).toFixed(1)} MB` : `CAPTURE FAILED: ${d.error || ''}`);
      $('spin').classList.remove('fast');
    } else if (!S.recording) {
      const d = await getJSON(`${API}/record?action=start`, { method: 'POST' });
      if (d.ok) { setRecording(true, d.since); toast('RECORDING'); } else toast(`RECORD FAILED: ${d.error || ''}`);
    } else {
      const d = await getJSON(`${API}/record?action=stop`, { method: 'POST' }); setRecording(false);
      toast(d.ok ? `SAVED ${d.name}` : 'STOP FAILED'); setTimeout(loadPhone, 1500);
    }
  } catch (e) { toast('FAILED'); $('spin').classList.remove('fast'); }
  b.disabled = false; loadPhone();
}
$('shutter').onclick = capture;

// ---------------------------------------------------------------- tools
$('t-af').onclick = autofocus;
$('t-inf').onclick = focusInfinity;
$('t-light').onclick = () => { const on = !S.cur.torch; $('t-light').classList.toggle('on', on); camSet({ torch: on ? 1 : 0 }); };
$('t-full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}));
$('t-set').onclick = () => $('settings').classList.toggle('hidden');
$('t-gal').onclick = () => { const g = $('gallery'); g.classList.toggle('hidden'); if (!g.classList.contains('hidden')) loadGallery(); };
document.querySelectorAll('[data-close]').forEach((b) => b.onclick = () => $(b.dataset.close).classList.add('hidden'));

// ---------------------------------------------------------------- gallery
async function loadGallery() {
  const list = await getJSON('/cgi-bin/media');
  const total = list.reduce((a, p) => a + p.size, 0);
  $('gal-info').textContent = `${list.length} FILES · ${fmtBytes(total)} · /sdcard/Microscope`;
  $('gal-grid').innerHTML = list.map((p) => p.type === 'mp4'
    ? `<div class="tile" data-n="${p.name}" data-t="mp4"><video preload="metadata" muted src="/photos/${p.name}#t=0.5"></video><i>VIDEO</i><span>${p.name}</span></div>`
    : `<div class="tile" data-n="${p.name}" data-t="jpg"><img loading="lazy" src="/photos/${p.name}" alt=""><span>${p.name}</span></div>`).join('')
    || '<p class="hint">NO FILES YET</p>';
  $('gal-grid').querySelectorAll('.tile').forEach((t) => t.onclick = () => openMedia(t.dataset.n, t.dataset.t));
}
function openMedia(n, t) {
  $('lb-media').innerHTML = t === 'mp4' ? `<video controls autoplay src="/photos/${n}"></video>` : `<img src="/photos/${n}" alt="">`;
  $('lb-name').textContent = n; $('lb-dl').href = `/photos/${n}`; $('lb-dl').download = n; $('lb-del').dataset.n = n;
  $('lightbox').classList.remove('hidden');
}
const closeLb = () => { $('lightbox').classList.add('hidden'); $('lb-media').innerHTML = ''; };
$('lb-close').onclick = closeLb;
$('lb-del').onclick = async () => {
  const n = $('lb-del').dataset.n; if (!confirm(`Delete ${n}?`)) return;
  await fetch(`/cgi-bin/delete?name=${encodeURIComponent(n)}`); closeLb(); loadGallery(); loadPhone();
};

// ---------------------------------------------------------------- scope calibration (shared, stored on the phone)
function syncCal() {
  for (const k of ['x', 'y', 'r']) { $(`cal-${k}`).value = S.cal[k]; $(`cal-${k}-o`).textContent = S.cal[k].toFixed(3); }
  layoutLive();
}
const saveUi = throttle(() => fetch('/cgi-bin/uiconf', { method: 'POST', body: JSON.stringify({ cal: S.cal, view: S.view }) }), 800);
const saveCal = saveUi;
for (const k of ['x', 'y', 'r']) $(`cal-${k}`).addEventListener('input', (e) => { S.cal[k] = parseFloat(e.target.value); syncCal(); saveCal(); });
$('cal-reset').onclick = () => { S.cal = { x: 0.5, y: 0.5, r: 0.5 }; syncCal(); saveCal(); };
$('cal-auto').onclick = async () => {
  toast('DETECTING CIRCLE…', 5000);
  try {
    const bmp = await createImageBitmap(await (await fetch(`${CAM}/frame.jpg?t=${Date.now()}`)).blob());
    const w = 320, h = Math.round(320 * bmp.height / bmp.width), c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data, lum = new Uint8Array(w * h), hist = new Array(256).fill(0);
    for (let i = 0; i < w * h; i++) { const v = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000 | 0; lum[i] = v; hist[v]++; }
    // Otsu threshold
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sB = 0, wB = 0, best = 0, th = 40;
    for (let i = 0; i < 256; i++) { wB += hist[i]; if (!wB) continue; const wF = w * h - wB; if (!wF) break; sB += i * hist[i];
      const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) ** 2; if (v > best) { best = v; th = i; } }
    let n = 0, sx = 0, sy = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (lum[y * w + x] > th) { n++; sx += x; sy += y; }
    if (n < w * h * 0.02 || n > w * h * 0.97) { toast('NO CIRCLE FOUND'); return; }
    const f = parseFloat(S.cur.zoom) || 1;
    const cx = sx / n / w, cy = sy / n / h, r = Math.sqrt(n / Math.PI) / h;
    S.cal = { x: 0.5 + (cx - 0.5) / f, y: 0.5 + (cy - 0.5) / f, r: r / f * 0.98 };
    syncCal(); saveCal(); toast('CIRCLE CALIBRATED');
  } catch (e) { toast('DETECTION FAILED'); }
};

// ---------------------------------------------------------------- defaults
$('def-save').onclick = async () => {
  const d = await getJSON(`${API}/defaults?action=save`);
  toast(d.ok ? 'SAVED AS DEFAULT' : 'SAVE FAILED');
};
// Reset camera to the saved defaults (stored in the camera app by "Save as default")
async function resetDefaults() {
  const b = $('reset'); if (b.classList.contains('busy')) return; b.classList.add('busy');
  try {
    const prevSize = S.cur.preview, d = await getJSON(`${API}/defaults?action=load`);
    S.setAt = {};
    if (d.settings && d.settings.preview !== prevSize) setTimeout(restartLive, 1500);
    toast('RESET TO DEFAULTS'); setTimeout(loadCam, 300);
  } catch (e) { toast('RESET FAILED'); }
  setTimeout(() => b.classList.remove('busy'), 600);
}
$('reset').onclick = resetDefaults;
$('def-load').onclick = resetDefaults;

// ---------------------------------------------------------------- keys
document.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  const k = e.key.toLowerCase();
  const map = {
    ' ': capture, 0: resetDefaults, '[': () => arcs.focus.step(-1), ']': () => arcs.focus.step(1), ';': () => arcs.exposure.step(-1), "'": () => arcs.exposure.step(1),
    '-': () => arcs.zoom.step(-3), '=': () => arcs.zoom.step(3), '+': () => arcs.zoom.step(3), a: autofocus, l: () => $('t-light').click(),
    r: () => $('t-ret').click(), g: () => $('t-gal').click(), s: () => $('t-set').click(), f: () => $('t-full').click(),
    escape: () => { closeLb(); $('gallery').classList.add('hidden'); $('settings').classList.add('hidden'); },
  };
  if (map[k]) { e.preventDefault(); map[k](); }
});

// ---------------------------------------------------------------- start
$('mjpeg-url').textContent = `${CAM}/stream.mjpg`;
$('api-link').href = `${CAM}/api/status`;
setMode(S.mode); drawReticle(); resize(); liveLoop();
getJSON('/cgi-bin/uiconf').then((d) => {
  if (d.cal) S.cal = d.cal; if (d.view) S.view = { ...S.view, ...d.view };
  $('rot').value = String(S.view.rot); $('flip').value = S.view.flip; syncCal();
}).catch(syncCal);
loadCam(); loadPhone();
setInterval(() => { if (!document.hidden) loadCam(); }, 1000);
setInterval(loadPhone, 15000);
