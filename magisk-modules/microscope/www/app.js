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
  // portrait: the info rows sit outside the dial, so centre dial + rows + switch as one group
  if (h > w) {
    const top = document.querySelector('.hrow.top').offsetHeight + 18;
    const bot = 18 + document.querySelector('.hrow.bot').offsetHeight;
    stage.style.marginTop = `${top - bot}px`;
  } else stage.style.marginTop = '';
  layoutLive();
}
window.addEventListener('load', resize);
new ResizeObserver(resize).observe($('wrap'));

// Sensor crop the camera app uses for zoom f around the circle centre (cx, cy), as [x, y, w, h] of the un-zoomed
// frame. Same formula as Cam.cropOf: this HAL only crops around the sensor centre (caps.freeCrop false), so the crop
// is the smallest centred one that still contains the wanted area, and layoutLive magnifies the rest.
function cropOf(f, cx, cy) {
  const z = Math.max(1, Math.min(10, f)), w = 1 / z, cl = (v) => Math.max(0, Math.min(1 - w, v));
  if (S.caps && S.caps.freeCrop === false) {
    const half = Math.min(0.5, Math.max(Math.abs(cx - 0.5), Math.abs(cy - 0.5)) + w / 2);
    return [0.5 - half, 0.5 - half, 2 * half, 2 * half];
  }
  return [cl(cx - w / 2), cl(cy - w / 2), w, w];
}
// Map the microscope circle (calibrated in un-zoomed frame coordinates) onto the round viewport: the circle centre
// stays in the middle of the dial and zoom f always magnifies f times around it (sensor crop + display scale).
function layoutLive() {
  const D = scope.clientWidth, W = live.naturalWidth, H = live.naturalHeight;
  if (!D || !W || !H) return;
  const f = parseFloat(S.cur.zoom) || 1, r = S.cal.r;                                   // r in frame-height units
  // the crop the shown frame really has (X-Crop from the app); a new zoom reaches the picture only after a few
  // frames, seconds with long exposures, so the display scale makes up the difference meanwhile
  const [x0, y0, cw, ch] = LV.crop || cropOf(f, S.cal.x, S.cal.y);
  const cx = (S.cal.x - x0) / cw, cy = (S.cal.y - y0) / ch;                            // circle centre in the shown frame
  // zooming out: until wider frames arrive, a cropped frame would show as a small rectangle inside the dial, so keep
  // at least the magnification at which it still fills the whole circle (the visible area has radius r / f)
  let fe = f;
  if (cw < 0.999 || ch < 0.999) {
    const dx = Math.min(S.cal.x - x0, x0 + cw - S.cal.x), dy = Math.min(S.cal.y - y0, y0 + ch - S.cal.y);
    if (dx > 0 && dy > 0) fe = Math.max(f, (r * H / W) / dx, r / dy);
  }
  const Hd = D / (2 * r) * fe * ch, Wd = Hd * (W / H);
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
// One AF scan; the app switches back to manual focus at the found distance. The AF pill blinks until that happens.
async function autofocus() {
  const b = $('af-btn'); if (b.classList.contains('busy')) return; b.classList.add('busy');
  S.cur.af = 'auto'; S.setAt.af = Date.now(); syncTags();
  try { await fetch(`${API}/af`, { cache: 'no-store' }); } catch (e) { toast('AF FAILED'); }
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    await new Promise((r) => setTimeout(r, 250));
    try { const d = await getJSON(`${API}/status`); if (d.settings.af !== 'auto') { S.setAt = {}; loadCam(); toast(`FOCUS ${fmtFocus(d.settings.focus)}`); break; } } catch (e) { break; }
  }
  b.classList.remove('busy');
}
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
const sendZoom = (i) => { camSet({ zoom: arcs.zoom.list[i], cx: S.cal.x, cy: S.cal.y }); layoutLive(); };
// the camera app zooms around the calibrated circle centre
function pushCentre() {
  if (!S.calLoaded || !S.cur) return;
  if (Math.abs((S.cur.cx ?? -1) - S.cal.x) > 1e-3 || Math.abs((S.cur.cy ?? -1) - S.cal.y) > 1e-3) camSet({ cx: S.cal.x, cy: S.cal.y });
}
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
    S.cur = cur; pushCentre();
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

function renderBat() {
  const d = S.bat; if (!d) return;
  const off = S.pwr && S.pwr.state !== 'idle';
  $('bat-txt').textContent = `BAT ${d.battery}%${off ? ' ⚡✕' : d.charging_enabled ? ' ↑' : ' HOLD'}`;
  $('bat-txt').title = off ? 'No external power' : '';
}
async function loadPhone() {
  try {
    const d = S.bat = await getJSON('/cgi-bin/status');
    renderBat();
    $('tmp-txt').textContent = `${(d.temp / 10).toFixed(1)} °C`;
    $('cnt-txt').dataset.files = `${d.photos} FILES`; $('cnt-txt').textContent = `${d.photos} FILES${$('cnt-txt').dataset.cloud || ''}`;
    $('free-txt').textContent = `${fmtBytes(d.free_bytes)} FREE`;
  } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------- power lost -> shutdown countdown
// service.sh starts a 60 s countdown when the charger goes away; here it is shown full-screen and can be cancelled.
S.pwr = null;
const PWR_C = 2 * Math.PI * 88;
$('pwr-arc').style.strokeDasharray = `${PWR_C}`;
let pwrEnd = 0, pwrGrace = 60, pwrTimer = 0;
function pwrTick() {
  const left = Math.max(0, (pwrEnd - performance.now()) / 1000);
  $('pwr-left').textContent = String(Math.ceil(left));
  $('pwr-arc').style.strokeDashoffset = `${PWR_C * (1 - left / pwrGrace)}`;
}
async function loadPower() {
  let d; try { d = await getJSON('/cgi-bin/power'); } catch (e) { return; }
  const was = S.pwr ? S.pwr.state : 'idle'; S.pwr = d; renderBat();
  const show = d.state === 'countdown' || d.state === 'shutdown';
  $('pwr').classList.toggle('hidden', !show); $('pwr').classList.toggle('down', d.state === 'shutdown' || (d.state === 'countdown' && d.left === 0));
  if (d.state === 'countdown') {
    pwrGrace = d.grace || 60;
    const end = performance.now() + d.left * 1000;
    if (!pwrTimer || Math.abs(end - pwrEnd) > 1200) pwrEnd = end;      // keep the local clock unless it drifts
    if (!pwrTimer) { pwrTick(); pwrTimer = setInterval(pwrTick, 100); }
    $('pwr-s').textContent = d.left === 0 ? 'SHUTTING DOWN…' : 'THE PHONE WILL SHUT DOWN';
  } else {
    clearInterval(pwrTimer); pwrTimer = 0;
    if (d.state === 'shutdown') { $('pwr-left').textContent = '0'; $('pwr-s').textContent = 'SHUTTING DOWN…'; }
    if (was === 'countdown' && d.state === 'idle') toast('POWER IS BACK');
    if (was === 'countdown' && d.state === 'cancelled') toast('SHUTDOWN CANCELLED · ON BATTERY', 3000);
  }
}
$('pwr-cancel').onclick = async () => { await fetch('/cgi-bin/power?action=cancel', { method: 'POST' }); loadPower(); };
$('pwr-now').onclick = async () => { await fetch('/cgi-bin/power?action=now', { method: 'POST' }); loadPower(); };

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
const parseCrop = (s) => { const c = (s || '').split(',').map(Number); return c.length === 4 && c.every((v) => v >= 0 && v <= 1) && c[2] > 0 ? c : null; };
function showFrame(url, crop) {
  live.src = url;                                   // already decoded, swaps instantly
  if (crop && (!LV.crop || crop.some((v, i) => Math.abs(v - LV.crop[i]) > 1e-4))) { LV.crop = crop; layoutLive(); }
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
    const { blob, crop } = LV.pending; LV.pending = null;
    const url = URL.createObjectURL(blob);
    try { const im = new Image(); im.src = url; await im.decode(); showFrame(url, crop); } catch (e) { URL.revokeObjectURL(url); }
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
          // part headers (between the previous frame and this one) carry X-Crop
          const hdr = new TextDecoder().decode(buf.subarray(Math.max(0, start - 400), start)), m = /X-Crop:\s*([\d.,]+)/i.exec(hdr);
          LV.pending = { blob: new Blob([buf.slice(start, j + 2)], { type: 'image/jpeg' }), crop: m ? parseCrop(m[1]) : null }; render();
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
      const crop = parseCrop(r.headers.get('X-Crop'));
      const url = URL.createObjectURL(await r.blob()); clearTimeout(to);
      const im = new Image(); im.src = url; await im.decode();
      if (seq > seqShown) { seqShown = seq; showFrame(url, crop); } else URL.revokeObjectURL(url);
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
const pts = new Map(); let pinch0 = 0, zoom0 = 0, tap = null;
// tap on the image = capture (photo, or start/stop video): one pointer, < 12 px movement, < 600 ms, no pinch
scope.addEventListener('pointerdown', (e) => {
  pts.set(e.pointerId, e);
  // e.timeStamp = when the input happened, so a busy main thread does not turn a tap into a "long press"
  if (pts.size === 1 && e.button === 0) tap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp };
  else tap = null;
  if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch0 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); zoom0 = arcs.zoom.idx; }
});
scope.addEventListener('pointerup', (e) => {
  if (tap && tap.id === e.pointerId && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 12 && e.timeStamp - tap.t < 800) capture();
  tap = null;
});
scope.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, e);
  if (tap && tap.id === e.pointerId && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) >= 12) tap = null;
  if (pts.size === 2 && pinch0) {
    const [a, b] = [...pts.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    // proportional pinch: fingers twice as far apart = twice the zoom
    const i = arcs.zoom.nearest((arcs.zoom.list[zoom0] || 1) * d / pinch0); if (i !== arcs.zoom.idx) { arcs.zoom.set(i); arcs.zoom.onInput(arcs.zoom.idx); }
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
  const sw = $('modesw'); sw.classList.toggle('video', m === 'video'); sw.setAttribute('aria-pressed', String(m === 'video'));
  $('mode-lbl').textContent = m.toUpperCase();
  $('mode-txt').textContent = `${m.toUpperCase()} · TAP`;
}
$('modesw').onclick = () => setMode(S.mode === 'photo' ? 'video' : 'photo');
function setRecording(on, since) {
  S.recording = on; S.since = since || 0;
  $('rec-badge').classList.toggle('hidden', !on); $('modesw').disabled = on;
  $('spin').classList.toggle('fast', on);
  if (on) setMode('video');
}
setInterval(() => {
  if (!S.recording) return; const s = Math.max(0, Math.floor(Date.now() / 1000 - S.since));
  $('rec-time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}, 500);

async function capture() {
  if (S.busy) return; S.busy = true;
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
  S.busy = false; loadPhone();
}

// ---------------------------------------------------------------- tools
$('af-btn').onclick = autofocus;
// no buttons any more for these, keyboard only: L light, F fullscreen
const toggleLight = () => { camSet({ torch: S.cur.torch ? 0 : 1 }); toast(S.cur.torch ? 'LIGHT ON' : 'LIGHT OFF'); };
const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}));
$('t-set').onclick = () => $('settings').classList.toggle('hidden');
$('t-gal').onclick = async () => {
  const g = $('gallery'); g.classList.toggle('hidden');
  if (!g.classList.contains('hidden')) { S.galOpened = true; if (!localStorage.getItem('galSeen')) localStorage.setItem('galSeen', String(Math.floor(Date.now() / 1000))); await loadGp(); loadGallery(); }
};
document.querySelectorAll('[data-close]').forEach((b) => b.onclick = () => $(b.dataset.close).classList.add('hidden'));

// ---------------------------------------------------------------- gallery
// PHONE = files in /sdcard/Microscope (with cloud state badges), CLOUD = what the app put into the Google Photos album
S.galSrc = 'phone';
const BADGE = { cloud: ['☁', 'cloud', 'In Google Photos'], queued: ['⋯', 'queued', 'Waiting for upload'], missing: ['☁✕', 'missing', 'Uploaded but not in the album any more'] };
S.galFilter = localStorage.getItem('galFilter') || 'all';
// time of a file: from its name (YYYYMMDD-HHMMSS), else file mtime / Google creation time
function itemTime(it) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(it.name || '');
  if (m) return new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000;
  return it.mtime || (it.creationTime ? Date.parse(it.creationTime) / 1000 : 0);
}
function dayLabel(ts) {
  const d = new Date(ts * 1000), now = new Date(), day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return 'TODAY'; if (diff === 1) return 'YESTERDAY';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
}
// files newer than the last time the gallery was closed get a glowing ring
const galSeen = () => parseInt(localStorage.getItem('galSeen') || '0', 10);
function renderGallery(all, tile, empty) {
  S.galLast = [all, tile, empty];                 // the filter re-renders from this, without asking the phone again
  const f = S.galFilter;
  const list = all.filter((it) => f === 'all' || it.type === f);
  list.forEach((it) => { it.ts = itemTime(it); }); list.sort((a, b) => b.ts - a.ts);
  S.gal = list;
  const seen = galSeen(), groups = [];
  list.forEach((it, i) => { const l = dayLabel(it.ts); if (!groups.length || groups[groups.length - 1].l !== l) groups.push({ l, items: [] }); groups[groups.length - 1].items.push([it, i]); });
  $('gal-grid').innerHTML = groups.map((g) => {
    const fresh = g.items.filter(([it]) => seen && it.ts > seen).length;
    return `<h4 class="gday">${g.l}<small>${g.items.length}${fresh ? ` · <b>${fresh} NEW</b>` : ''}</small></h4><div class="ggrid">${g.items.map(([it, i]) => tile(it, i, seen && it.ts > seen)).join('')}</div>`;
  }).join('') || `<p class="hint">${empty}</p>`;
  $('gal-grid').querySelectorAll('.tile').forEach((t) => t.onclick = () => openMedia(+t.dataset.i));
  $('gal-filter').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === f));
}
async function loadGallery() {
  const gpOk = gpState && gpState.connected && gpState.canRead;
  $('gal-src').classList.toggle('hidden', !gpOk);
  if (!gpOk) S.galSrc = 'phone';
  $('gal-src').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.galSrc));
  if (S.galSrc === 'cloud') return loadCloud();
  const list = await getJSON('/cgi-bin/media');
  let states = {};
  if (gpState && gpState.connected) try { states = (await getJSON(`${GP}/local`)).files || {}; } catch (e) { /* offline */ }
  const total = list.reduce((a, p) => a + p.size, 0);
  $('gal-info').textContent = `${list.length} FILES · ${fmtBytes(total)} · /sdcard/Microscope`;
  // small cached thumbnails made by the camera app (full files are only loaded in the viewer)
  renderGallery(list, (p, i, fresh) => {
    const b = BADGE[states[p.name]];
    return `<div class="tile${fresh ? ' new' : ''}" data-i="${i}"><img loading="lazy" decoding="async" src="${API}/thumb?name=${encodeURIComponent(p.name)}" alt="">${p.type === 'mp4' ? '<i>VIDEO</i>' : ''}${b ? `<em class="${b[1]}" title="${b[2]}">${b[0]}</em>` : ''}<span>${p.name}</span></div>`;
  }, 'NO FILES YET');
}
async function loadCloud(refresh) {
  $('gal-info').textContent = 'LOADING ALBUM…';
  const d = await getJSON(`${GP}/items${refresh ? '?refresh=1' : ''}`);
  if (!d.ok) { $('gal-info').textContent = `ERROR: ${d.error}`; return; }
  const list = d.items.map((it) => ({ name: it.filename, type: it.mimeType.startsWith('video') ? 'mp4' : 'jpg', cloud: true, id: it.id, baseUrl: it.baseUrl, productUrl: it.productUrl, creationTime: it.creationTime }));
  $('gal-info').textContent = `${list.length} IN GOOGLE PHOTOS · album "${gpState ? gpState.album : 'Microscope'}"`;
  renderGallery(list, (p, i, fresh) => `<div class="tile${fresh ? ' new' : ''}" data-i="${i}"><img loading="lazy" decoding="async" src="${p.baseUrl}=w480-h480" referrerpolicy="no-referrer" alt="">${p.type === 'mp4' ? '<i>VIDEO</i>' : ''}<span>${p.name}</span></div>`, 'NOTHING IN THE ALBUM YET');
}
$('gal-filter').querySelectorAll('button').forEach((b) => b.onclick = () => { S.galFilter = b.dataset.v; localStorage.setItem('galFilter', S.galFilter); if (S.galLast) renderGallery(...S.galLast); else loadGallery(); });
$('gal-src').querySelectorAll('button').forEach((b) => b.onclick = () => { S.galSrc = b.dataset.v; loadGallery(); });
function openMedia(i) {
  const list = S.gal || []; if (!list.length) return closeLb();
  i = Math.max(0, Math.min(list.length - 1, i)); S.lbIdx = i;
  const it = list[i], n = it.name, t = it.type;
  const src = it.cloud ? (t === 'mp4' ? `${it.baseUrl}=dv` : `${it.baseUrl}=w2048-h2048`) : `/photos/${n}`;
  $('lb-media').innerHTML = t === 'mp4' ? `<video controls autoplay src="${src}"></video>` : `<img src="${src}" alt="" draggable="false" referrerpolicy="no-referrer">`;
  lzReset(); $('lb-zoom').classList.toggle('hidden', t === 'mp4');
  $('lb-name').textContent = `${i + 1} / ${list.length} · ${n}${it.cloud ? ' · ☁' : ''}`;
  $('lb-dl').href = it.cloud ? `${it.baseUrl}=d` : `/photos/${n}`; $('lb-dl').download = n;
  $('lb-del').dataset.n = n; $('lb-del').classList.toggle('hidden', !!it.cloud);         // the API cannot delete from Google Photos
  $('lb-save').classList.toggle('hidden', !it.cloud); $('lb-save').dataset.id = it.id || '';
  $('lb-open').classList.toggle('hidden', !it.cloud); if (it.productUrl) $('lb-open').href = it.productUrl;
  $('lb-prev').disabled = i === 0; $('lb-next').disabled = i === list.length - 1;
  $('lightbox').classList.remove('hidden');
}
$('lb-save').onclick = async () => {
  const d = await getJSON(`${GP}/restore?id=${encodeURIComponent($('lb-save').dataset.id)}`, { method: 'POST' });
  toast(d.ok ? `SAVED TO PHONE: ${d.name}` : `FAILED: ${d.error}`, 3000); if (d.ok) loadPhone();
};
new MutationObserver(() => { if ($('gallery').classList.contains('hidden') && S.galOpened) { localStorage.setItem('galSeen', String(Math.floor(Date.now() / 1000))); S.galOpened = false; } })
  .observe($('gallery'), { attributes: true, attributeFilter: ['class'] });
const closeLb = () => { $('lightbox').classList.add('hidden'); $('lb-media').innerHTML = ''; LZ.pts.clear(); };
$('lb-close').onclick = closeLb;
function lbStep(d) { if (!$('lightbox').classList.contains('hidden')) openMedia(S.lbIdx + d); }
$('lb-prev').onclick = () => lbStep(-1);
$('lb-next').onclick = () => lbStep(1);
// ---------------------------------------------------------------- viewer zoom
// photos: slider / wheel / double tap glide smoothly, pinch follows the fingers, drag to pan;
// swipe left / right = previous / next (only at 1x)
const LZ_MAX = 8, lbBox = $('lb-media');
const LZ = { s: 1, x: 0, y: 0, pts: new Map(), pinch: null, pan: null, down: null, lastTap: null, goal: null, raf: 0 };
const LZ_LOG = Math.log(LZ_MAX);
const lbImg = () => lbBox.querySelector('img');
// offset of a client point from the centre of the viewer
const lzRel = (px, py) => { const b = lbBox.getBoundingClientRect(); return [px - (b.left + b.width / 2), py - (b.top + b.height / 2)]; };
function lzApply() {
  const img = lbImg(); if (!img) return;
  const mx = Math.max(0, (img.offsetWidth * LZ.s - lbBox.clientWidth) / 2), my = Math.max(0, (img.offsetHeight * LZ.s - lbBox.clientHeight) / 2);
  LZ.x = Math.max(-mx, Math.min(mx, LZ.x)); LZ.y = Math.max(-my, Math.min(my, LZ.y));   // never pan past the photo edge
  img.style.transform = `translate(${LZ.x}px, ${LZ.y}px) scale(${LZ.s})`;
  // slider: logarithmic, 1x at the left end, 8x at the right; shows where the zoom is heading
  const s = LZ.goal ? LZ.goal.s : LZ.s, p = `${(Math.log(s) / LZ_LOG) * 100}%`;
  $('lb-zfill').style.width = p; $('lb-zknob').style.left = p;
  $('lb-zlvl').textContent = `${(Math.round(s * 10) / 10).toFixed(1)}×`;
  lbBox.classList.toggle('zoomed', LZ.s > 1);
}
// zoom to s keeping the photo point under (px, py) in place (default: the viewer centre)
function lzTo(s, px, py) {
  const [ox, oy] = px === undefined ? [0, 0] : lzRel(px, py);
  s = Math.max(1, Math.min(LZ_MAX, s)); const k = s / LZ.s;
  LZ.x = ox - (ox - LZ.x) * k; LZ.y = oy - (oy - LZ.y) * k; LZ.s = s; lzApply();
}
// glide to zoom s around (px, py): every frame covers a fifth of the remaining way (in log scale), no jumps
function lzGlide(s, px, py) {
  LZ.goal = { s: Math.max(1, Math.min(LZ_MAX, s)), px, py };
  if (LZ.raf) return;
  const step = () => {
    const g = LZ.goal; if (!g) { LZ.raf = 0; return; }
    const l = Math.log(LZ.s), lg = Math.log(g.s), done = Math.abs(lg - l) < 0.004;
    lzTo(done ? g.s : Math.exp(l + (lg - l) * 0.2), g.px, g.py);
    if (done) { LZ.goal = null; LZ.raf = 0; lzApply(); } else LZ.raf = requestAnimationFrame(step);
  };
  LZ.raf = requestAnimationFrame(step);
}
const lzStop = () => { LZ.goal = null; if (LZ.raf) cancelAnimationFrame(LZ.raf); LZ.raf = 0; };
const lzTarget = () => (LZ.goal ? LZ.goal.s : LZ.s);
function lzReset() { lzStop(); LZ.s = 1; LZ.x = 0; LZ.y = 0; LZ.pts.clear(); LZ.pinch = LZ.pan = LZ.down = null; lzApply(); }
$('lb-zlvl').onclick = () => lzGlide(1);
// slider: drag or tap anywhere on the track
let lzDrag = null;
const lzFromTrack = (e) => { const r = $('lb-ztrack').getBoundingClientRect(); lzGlide(Math.exp(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * LZ_LOG)); };
$('lb-ztrack').addEventListener('pointerdown', (e) => { lzDrag = e.pointerId; try { $('lb-ztrack').setPointerCapture(e.pointerId); } catch (err) { /* gone */ } lzFromTrack(e); });
$('lb-ztrack').addEventListener('pointermove', (e) => { if (lzDrag === e.pointerId) lzFromTrack(e); });
for (const t of ['pointerup', 'pointercancel']) $('lb-ztrack').addEventListener(t, () => { lzDrag = null; });
lbBox.addEventListener('wheel', (e) => { if (!lbImg()) return; e.preventDefault(); lzGlide(lzTarget() * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
lbBox.addEventListener('pointerdown', (e) => {
  LZ.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!lbImg()) { LZ.down = { x: e.clientX, y: e.clientY, t: Date.now() }; return; }          // video: swipe only
  lzStop();                                                                                    // fingers take over
  try { lbBox.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
  if (LZ.pts.size === 2) {
    const [a, b] = [...LZ.pts.values()], m = lzRel((a.x + b.x) / 2, (a.y + b.y) / 2);
    LZ.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s: LZ.s, m, x: LZ.x, y: LZ.y }; LZ.pan = null; LZ.down = null;
  } else if (LZ.pts.size === 1) {
    LZ.pan = { x: e.clientX, y: e.clientY, tx: LZ.x, ty: LZ.y }; LZ.down = { x: e.clientX, y: e.clientY, t: Date.now() };
  }
});
lbBox.addEventListener('pointermove', (e) => {
  if (!LZ.pts.has(e.pointerId) || !lbImg()) return;
  LZ.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (LZ.pinch && LZ.pts.size >= 2) {
    // two fingers: scale with their distance, the photo point between them follows their midpoint
    const [a, b] = [...LZ.pts.values()], m = lzRel((a.x + b.x) / 2, (a.y + b.y) / 2), p = LZ.pinch;
    const s = Math.max(1, Math.min(LZ_MAX, p.s * Math.hypot(a.x - b.x, a.y - b.y) / p.d));
    LZ.x = m[0] - (p.m[0] - p.x) * s / p.s; LZ.y = m[1] - (p.m[1] - p.y) * s / p.s; LZ.s = s; lzApply();
  } else if (LZ.pan && LZ.s > 1) { LZ.x = LZ.pan.tx + e.clientX - LZ.pan.x; LZ.y = LZ.pan.ty + e.clientY - LZ.pan.y; lzApply(); }
});
const lzUp = (e) => {
  if (!LZ.pts.has(e.pointerId)) return;
  LZ.pts.delete(e.pointerId);
  if (LZ.pts.size === 1 && LZ.pinch) {            // one finger left after a pinch: keep panning with it
    const [p] = [...LZ.pts.values()]; LZ.pinch = null; LZ.pan = { x: p.x, y: p.y, tx: LZ.x, ty: LZ.y }; return;
  }
  if (LZ.pts.size) return;
  const d = LZ.down; LZ.pinch = LZ.pan = LZ.down = null;
  if (!d || e.type === 'pointercancel') return;
  const dx = e.clientX - d.x, dy = e.clientY - d.y;
  if (LZ.s === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) { lbStep(dx < 0 ? 1 : -1); return; }
  // double tap: zoom 3x at that point, or back to 1x
  if (lbImg() && Math.hypot(dx, dy) < 12 && Date.now() - d.t < 350) {
    const t = LZ.lastTap;
    if (t && Date.now() - t.t < 350 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 40) {
      LZ.lastTap = null;
      if (LZ.s > 1) lzGlide(1); else lzGlide(3, e.clientX, e.clientY);
    } else LZ.lastTap = { x: e.clientX, y: e.clientY, t: Date.now() };
  }
};
lbBox.addEventListener('pointerup', lzUp);
lbBox.addEventListener('pointercancel', lzUp);
window.addEventListener('resize', () => { if (!$('lightbox').classList.contains('hidden')) lzApply(); });
$('lb-del').onclick = async () => {
  const n = $('lb-del').dataset.n; if (!confirm(`Delete ${n}?`)) return;
  await fetch(`/cgi-bin/delete?name=${encodeURIComponent(n)}`); const i = S.lbIdx;
  await loadGallery(); loadPhone();
  if ((S.gal || []).length) openMedia(Math.min(i, S.gal.length - 1)); else closeLb();   // show the next one
};

// ---------------------------------------------------------------- scope calibration (shared, stored on the phone)
function syncCal() {
  for (const k of ['x', 'y', 'r']) { $(`cal-${k}`).value = S.cal[k]; $(`cal-${k}-o`).textContent = S.cal[k].toFixed(3); }
  layoutLive(); pushCentre();
}
const saveUi = throttle(() => fetch('/cgi-bin/uiconf', { method: 'POST', body: JSON.stringify({ cal: S.cal, view: S.view }) }), 800);
const saveCal = saveUi;
for (const k of ['x', 'y', 'r']) $(`cal-${k}`).addEventListener('input', (e) => { S.cal[k] = parseFloat(e.target.value); syncCal(); saveCal(); });
$('cal-reset').onclick = () => { S.cal = { x: 0.5, y: 0.5, r: 0.5 }; syncCal(); saveCal(); };
$('cal-auto').onclick = async () => {
  toast('DETECTING CIRCLE…', 5000);
  try {
    const fr = await fetch(`${CAM}/frame.jpg?t=${Date.now()}`), frCrop = parseCrop(fr.headers.get('X-Crop'));
    const bmp = await createImageBitmap(await fr.blob());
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
    // frame.jpg shows a sensor crop (X-Crop): back to un-zoomed frame units
    const [x0, y0, cw, ch] = frCrop || cropOf(parseFloat(S.cur.zoom) || 1, S.cal.x, S.cal.y);
    const cx = sx / n / w, cy = sy / n / h, r = Math.sqrt(n / Math.PI) / h;
    S.cal = { x: x0 + cx * cw, y: y0 + cy * ch, r: r * ch * 0.98 };
    syncCal(); saveCal(); toast('CIRCLE CALIBRATED');
  } catch (e) { toast('DETECTION FAILED'); }
};

// ---------------------------------------------------------------- Google Photos (uploads done by the camera app)
const GP = `${API}/gphotos`;
let gpState = null;
async function loadGp() {
  try {
    const d = gpState = await getJSON(`${GP}/status`);
    $('gp-setup').classList.toggle('hidden', d.configured);
    $('gp-connect').classList.toggle('hidden', !d.configured || d.connected);
    $('gp-on').classList.toggle('hidden', !d.connected);
    $('gp-enabled').checked = d.enabled;
    $('gp-album-row').classList.toggle('hidden', !d.configured);
    if (document.activeElement !== $('gp-album-name')) $('gp-album-name').value = d.album;
    $('gp-album').href = d.albumUrl || 'https://photos.google.com/albums';
    const last = d.lastFile ? ` · last: ${d.lastFile}` : '';
    $('gp-status').textContent = !d.configured ? 'Not set up.' : !d.connected ? 'Client saved - connect your Google account.'
      : `Album "${d.album}" · ${d.uploaded} uploaded · ${d.queue} waiting${d.busy ? ' · uploading…' : ''}${last}${d.error ? ` · ERROR: ${d.error}` : ''}`;
    const cloud = !d.connected ? '' : d.error ? ' · ☁ !' : d.queue ? ` · ☁ ${d.queue}` : ' · ☁ ✓';
    $('cnt-txt').dataset.cloud = cloud;
    $('cnt-txt').textContent = `${$('cnt-txt').dataset.files || ''}${cloud}`;
  } catch (e) { /* app restarting */ }
}
$('gp-save').onclick = async () => {
  const id = $('gp-id').value.trim(), sec = $('gp-secret').value.trim();
  if (!id || !sec) { toast('CLIENT ID AND SECRET NEEDED'); return; }
  await getJSON(`${GP}/config?${new URLSearchParams({ clientId: id, clientSecret: sec })}`); $('gp-secret').value = ''; loadGp();
};
$('gp-auth').onclick = async () => {
  const d = await getJSON(`${GP}/authurl`);
  if (!d.ok) { toast(`FAILED: ${d.error}`); return; }
  if (!window.open(d.url, '_blank')) { $('gp-code').value = d.url; toast('OPEN THIS ADDRESS IN A BROWSER', 4000); }
};
$('gp-finish').onclick = async () => {
  const url = $('gp-code').value.trim(); if (!url) return;
  const d = await getJSON(`${GP}/finish?${new URLSearchParams({ url })}`);
  toast(d.ok ? 'GOOGLE PHOTOS CONNECTED' : `FAILED: ${d.error}`, 4000); if (d.ok) $('gp-code').value = ''; loadGp();
};
$('gp-album-save').onclick = async () => {
  const t = $('gp-album-name').value.trim(); if (!t) return;
  const d = await getJSON(`${GP}/album?${new URLSearchParams({ title: t })}`);
  toast(d.ok ? `ALBUM: ${t}` : `FAILED: ${d.error}`, 3000); loadGp();
};
$('gp-reset').onclick = async () => { await getJSON(`${GP}/config?clientId=&clientSecret=`); loadGp(); };
$('gp-enabled').onchange = (e) => getJSON(`${GP}/enable?on=${e.target.checked ? 1 : 0}`).then(loadGp);
$('gp-existing').onclick = async () => { const d = await getJSON(`${GP}/existing`); toast(`${d.queued} FILES QUEUED`); loadGp(); };
$('gp-disc').onclick = async () => { if (!confirm('Disconnect Google Photos?')) return; await getJSON(`${GP}/disconnect`); loadGp(); };
setInterval(() => { if (!$('settings').classList.contains('hidden')) loadGp(); }, 3000);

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
  if (!$('lightbox').classList.contains('hidden') && ['-', '=', '+', '0'].includes(k)) {   // zoom in the photo viewer
    e.preventDefault(); lzGlide(k === '0' ? 1 : lzTarget() * (k === '-' ? 1 / 1.5 : 1.5)); return;
  }
  const map = {
    ' ': capture, v: () => $('modesw').click(), 0: resetDefaults, '[': () => arcs.focus.step(-1), ']': () => arcs.focus.step(1), ';': () => arcs.exposure.step(-1), "'": () => arcs.exposure.step(1),
    '-': () => arcs.zoom.step(-3), '=': () => arcs.zoom.step(3), '+': () => arcs.zoom.step(3), a: autofocus, l: toggleLight,
    r: () => $('t-ret').click(), g: () => $('t-gal').click(), s: () => $('t-set').click(), f: toggleFull, arrowleft: () => lbStep(-1), arrowright: () => lbStep(1),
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
  $('rot').value = String(S.view.rot); $('flip').value = S.view.flip; S.calLoaded = true; syncCal();
}).catch(() => { S.calLoaded = true; syncCal(); });
loadCam(); loadPhone();
setInterval(() => { if (!document.hidden) loadCam(); }, 1000);
setInterval(loadPhone, 15000);
loadPower(); setInterval(() => { if (!document.hidden) loadPower(); }, 1000);
loadGp(); setInterval(loadGp, 15000);
