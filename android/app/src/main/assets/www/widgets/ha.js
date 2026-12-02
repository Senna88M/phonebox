import { h, media, mediaPosMs, mediaHtml, api, haptic, cfg } from '../main.js';
import { W } from '../registry.js';

// ---------------------------------------------------------------- Home Assistant (iOS app, standalone)
// Lights, media, the 3D printer and the AC straight from Home Assistant through the app's native bridge (phoneboxHA:
// the token lives in the Keychain), so they work with the PC off. The Android app has no bridge: everything below is
// inert there (localPages() is empty and the media widget is left alone).

const bridge = () => window.webkit?.messageHandlers?.phoneboxHA;
const call = (m, p, body, bin) => bridge().postMessage({ m, p, b: body == null ? undefined : JSON.stringify(body), bin });
const svc = (domain, service, data) => call('POST', `/api/services/${domain}/${service}`, data).catch(() => null);
export { svc };

// ponytail: fixed entity ids; move to settings when the devices change
const LIGHTS = [
  { id: 'light.staande_lamp1', name: 'Staande lamp 1' },
  { id: 'light.lamp_deur', name: 'Staande lamp 2' },
  { id: 'light.lsc_smart_a60_spiral', name: 'Lamp deur' },
];
const SPOTIFY = 'media_player.spotify_senna_mevis';
const AC = 'climate.air_conditioning_air_care';
const PR = 'a1_03919c451301590';
const PRINTER = { st: 'printstatus', pr: 'printvoortgang', rt: 'resterende_tijd', nm: 'taaknaam', cl: 'huidige_laag', tl: 'hoeveelheid_lagen', t0: 'starttijd', t1: 'eindtijd', nz: 'nozzle_temperatuur', bd: 'bedtemperatuur', ph: 'huidige_fase' };
const PRINTER_PIC = `image.${PR}_cover_afbeelding`;

const q1 = (s) => `'${s}'`;
const TEMPLATE = `{% set ns = namespace(l=[], m=[], p=[]) %}`
  + `{% for e in [${LIGHTS.map((l) => q1(l.id)).join(',')}] %}{% set ns.l = ns.l + [ {"id":e,"s":states(e),"b":state_attr(e,'brightness'),"k":state_attr(e,'color_temp_kelvin'),"mn":state_attr(e,'min_color_temp_kelvin'),"mx":state_attr(e,'max_color_temp_kelvin'),"modes":state_attr(e,'supported_color_modes')} ] %}{% endfor %}`
  + `{% for s in states.media_player if s.state in ['playing','paused','buffering'] %}{% set e = s.entity_id %}{% set ns.m = ns.m + [ {"id":e,"s":s.state,"n":state_attr(e,'friendly_name'),"t":state_attr(e,'media_title'),"a":state_attr(e,'media_artist'),"se":state_attr(e,'media_series_title'),"pic":state_attr(e,'entity_picture'),"pos":state_attr(e,'media_position'),"dur":state_attr(e,'media_duration'),"upd":as_timestamp(state_attr(e,'media_position_updated_at'), none),"vol":state_attr(e,'volume_level'),"mute":state_attr(e,'is_volume_muted'),"sh":state_attr(e,'shuffle'),"rep":state_attr(e,'repeat'),"f":state_attr(e,'supported_features'),"dc":state_attr(e,'device_class'),"src":state_attr(e,'source')} ] %}{% endfor %}`
  + `{% for k, e in [${Object.entries(PRINTER).map(([k, v]) => `['${k}','sensor.${PR}_${v}']`).join(',')}] %}{% set ns.p = ns.p + [[k, states(e)]] %}{% endfor %}`
  + `{{ {"l": ns.l, "m": ns.m, "p": dict(ns.p), "pu": state_attr('sensor.${PR}_${PRINTER.rt}','unit_of_measurement'), "pic": state_attr('${PRINTER_PIC}','entity_picture'),`
  + `"ac": {"rep":as_timestamp(states.${AC}.last_reported, none),"s":states('${AC}'),"cur":state_attr('${AC}','current_temperature'),"set":state_attr('${AC}','temperature'),"min":state_attr('${AC}','min_temp'),"max":state_attr('${AC}','max_temp'),"step":state_attr('${AC}','target_temp_step'),"fan":state_attr('${AC}','fan_mode'),"fans":state_attr('${AC}','fan_modes'),"tgt":states('input_number.ac_target_temperature'),"auto":states('input_boolean.ac_auto'),"am":states('input_select.ac_auto_mode')} } | tojson }}`;

const S = { l: [], m: [], p: {}, pu: null, pic: null, ac: null, ok: null, setup: null, err: '' }; // ok: null = not asked yet
const subs = new Set();
let timer = null, busy = false, holdUntil = 0;

const emit = () => subs.forEach((fn) => { try { fn(); } catch (_) {} });
async function poll() {
  if (busy || document.hidden || !bridge()) return;
  busy = true;
  try {
    S.setup = (await bridge().postMessage({ op: 'status' })).configured;
    if (S.setup && Date.now() > holdUntil) {
      const r = await call('POST', '/api/template', { template: TEMPLATE });
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      Object.assign(S, JSON.parse(r.body)); S.ok = true;
    }
  } catch (e) { S.ok = false; S.err = String((e && e.message) || e || '').replace(/^Error:?\s*/, '').slice(0, 70); }
  busy = false;
  emit();
}
const kick = (ms = 350) => { holdUntil = 0; setTimeout(poll, ms); };
// 2 s normally; unplugged 8 s, and once a minute on the night screen (see the eco mode in PanelShim.js)
const pollMs = () => (document.documentElement.classList.contains('pb-eco') ? (document.body.classList.contains('night') ? 60_000 : 8000) : 2000);
function schedule() { timer = setTimeout(async () => { await poll(); if (subs.size) schedule(); }, pollMs()); }
function watch(fn) {
  subs.add(fn);
  if (!timer) { poll(); schedule(); }
  fn();
  return () => { subs.delete(fn); if (!subs.size) { clearTimeout(timer); timer = null; } };
}
window.addEventListener('pb-power', () => kick(0));
const note = (what) => (S.setup === false ? 'Set up Home Assistant:\nOptions › Home Assistant › scan the code' : S.ok === false ? `Home Assistant not reachable\n${S.err || 'same Wi-Fi as the server?'}` : what);
const hold = (ms = 1500) => { holdUntil = Date.now() + ms; };

function throttled(fn, ms = 200) {
  let last = 0, pending = null;
  return (...a) => {
    const now = Date.now();
    clearTimeout(pending);
    if (now - last >= ms) { last = now; fn(...a); } else pending = setTimeout(() => { last = Date.now(); fn(...a); }, ms - (now - last));
  };
}

// ---------------------------------------------------------------- sliders
// A bigger grab area than the old sliders, a track that is filled up to the thumb (--p), and for colour temperature a
// gradient through the lamp's real colours (--g).
function kelvinRGB(k) {
  const t = k / 100, c = (v) => Math.max(0, Math.min(255, v));
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return [r, g, b].map((v) => Math.round(c(v)));
}
const kGradient = (mn, mx) => `linear-gradient(90deg,${[0, .25, .5, .75, 1].map((f) => `rgb(${kelvinRGB(mn + (mx - mn) * f).join(',')})`).join(',')})`;
function slider(kind) {
  const el = h('input', 'hs' + (kind === 'k' ? ' k' : ''));
  el.type = 'range';
  return el;
}
const paint = (el) => el.style.setProperty('--p', ((el.value - el.min) / ((el.max - el.min) || 1)) * 100 + '%');
function setRange(el, min, max, step, value) { el.min = min; el.max = max; el.step = step; el.value = value; paint(el); }
const idle = (el) => document.activeElement !== el && Date.now() > holdUntil;

// ---------------------------------------------------------------- sheets (the expanded views)
function makeSheet(titleText) {
  const close = h('button', 'mini-btn', 'Close');
  const body = h('div', 'ha-sheet-body');
  const el = h('div', 'ha-sheet', h('div', 'ha-sheet-in', h('div', 'w-title', titleText, close), body));
  document.body.append(el);
  const sheet = { el, body, cleanup: [] };
  sheet.close = () => { sheet.cleanup.forEach((f) => f()); el.remove(); sheet.onClose?.(); };
  close.onclick = sheet.close;
  el.onclick = (e) => { if (e.target === el) sheet.close(); };
  return sheet;
}

// ---------------------------------------------------------------- lights
const pct = (b) => Math.round(((b || 0) / 255) * 100);
function lightRow(def) {
  const name = h('b', 'deck-channel-name', def.name);
  const sw = h('button', 'deck-button ha-sw', 'Off');
  const bVal = h('span', 'deck-value', ''), kVal = h('span', 'deck-value', '');
  const bIn = slider(), kIn = slider('k');
  bIn.min = 1; bIn.max = 100; bIn.step = 1;
  const kRow = h('div', 'ha-srow', h('small', 'deck-caption', 'Warmth'), kIn, kVal);
  const row = h('div', 'deck-channel ha-light', h('div', 'ha-head', name, sw),
    h('div', 'ha-srow', h('small', 'deck-caption', 'Brightness'), bIn, bVal), kRow);
  let on = false;
  sw.onclick = () => { on = !on; svc('light', on ? 'turn_on' : 'turn_off', { entity_id: def.id }); kick(); };
  const sendB = throttled((v) => svc('light', 'turn_on', { entity_id: def.id, brightness_pct: +v }));
  const sendK = throttled((v) => svc('light', 'turn_on', { entity_id: def.id, color_temp_kelvin: +v }));
  bIn.oninput = () => { hold(); paint(bIn); bVal.textContent = bIn.value + '%'; sendB(bIn.value); };
  kIn.oninput = () => { hold(); paint(kIn); kVal.textContent = kIn.value + ' K'; sendK(kIn.value); };
  bIn.onchange = kIn.onchange = () => kick(600);
  const render = () => {
    const l = S.l.find((x) => x.id === def.id);
    if (!l) return;
    on = l.s === 'on';
    row.classList.toggle('off', !on);
    row.classList.toggle('na', l.s === 'unavailable');
    sw.textContent = l.s === 'unavailable' ? 'Unavailable' : on ? 'On' : 'Off';
    sw.setAttribute('aria-pressed', on);
    if (idle(bIn)) { bIn.value = Math.max(1, pct(l.b)); paint(bIn); bVal.textContent = on ? pct(l.b) + '%' : '—'; }
    const ct = (l.modes || []).includes('color_temp') && l.mn && l.mx;
    kRow.hidden = !ct;
    if (ct && idle(kIn)) {
      setRange(kIn, l.mn, l.mx, 50, l.k || l.mn);
      kIn.style.setProperty('--g', kGradient(l.mn, l.mx));
      kVal.textContent = on && l.k ? l.k + ' K' : '—';
    }
  };
  return { row, render };
}

// every lamp on its own: a full card, and the body of the Lights sheet
W.halights = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const all = h('button', 'mini-btn', 'All off');
    const list = h('div', 'ha-lights');
    const msg = h('div', 'empty');
    box.append(h('div', 'w-title', 'Lights', all), list, msg);
    const rows = LIGHTS.map(lightRow);
    list.append(...rows.map((r) => r.row));
    all.onclick = () => { svc('light', S.l.some((l) => l.s === 'on') ? 'turn_off' : 'turn_on', { entity_id: LIGHTS.map((l) => l.id) }); kick(); };
    const stop = watch(() => {
      const m = note('');
      msg.textContent = m; msg.hidden = !m;
      list.hidden = S.setup === false || S.ok === null;
      all.textContent = S.l.some((l) => l.s === 'on') ? 'All off' : 'All on';
      rows.forEach((r) => r.render());
    });
    return { destroy: stop };
  },
};

// the grouped lights: one master brightness and warmth for all of them; tap the card for every lamp separately
W.hagroup = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const sw = h('button', 'deck-button ha-sw', 'Off');
    const count = h('small', 'deck-caption', '');
    const bVal = h('span', 'deck-value', ''), kVal = h('span', 'deck-value', '');
    const bIn = slider(), kIn = slider('k');
    bIn.min = 1; bIn.max = 100; bIn.step = 1;
    const kRow = h('div', 'ha-srow', h('small', 'deck-caption', 'Warmth'), kIn, kVal);
    const more = h('button', 'mini-btn', 'Each lamp ›');
    const msg = h('div', 'empty');
    const body = h('div', 'ha-group', h('div', 'ha-head', h('div', 'ha-glab', h('b', 'deck-channel-name', 'All lights'), count), sw),
      h('div', 'ha-srow', h('small', 'deck-caption', 'Brightness'), bIn, bVal), kRow);
    box.append(h('div', 'w-title', 'Lights', more), body, msg);
    const ids = LIGHTS.map((l) => l.id);
    sw.onclick = () => { svc('light', S.l.some((l) => l.s === 'on') ? 'turn_off' : 'turn_on', { entity_id: ids }); kick(); };
    const sendB = throttled((v) => svc('light', 'turn_on', { entity_id: S.l.filter((l) => l.s === 'on').map((l) => l.id).concat(S.l.every((l) => l.s !== 'on') ? ids : []), brightness_pct: +v }));
    const ctIds = () => S.l.filter((l) => (l.modes || []).includes('color_temp')).map((l) => l.id);
    const sendK = throttled((v) => svc('light', 'turn_on', { entity_id: ctIds(), color_temp_kelvin: +v }));
    bIn.oninput = () => { hold(); paint(bIn); bVal.textContent = bIn.value + '%'; sendB(bIn.value); };
    kIn.oninput = () => { hold(); paint(kIn); kVal.textContent = kIn.value + ' K'; sendK(kIn.value); };
    bIn.onchange = kIn.onchange = () => kick(600);
    const open = () => {
      const sheet = makeSheet('Lights');
      const rows = LIGHTS.map(lightRow);
      sheet.body.append(h('div', 'ha-lights', ...rows.map((r) => r.row)));
      sheet.cleanup.push(watch(() => rows.forEach((r) => r.render())));
    };
    more.onclick = open;
    count.onclick = body.querySelector('.ha-glab').onclick = open;
    const stop = watch(() => {
      const m = note('');
      msg.textContent = m; msg.hidden = !m;
      body.hidden = S.setup === false || S.ok === null;
      const on = S.l.filter((l) => l.s === 'on');
      sw.textContent = on.length ? 'On' : 'Off';
      sw.setAttribute('aria-pressed', !!on.length);
      count.textContent = `${on.length} of ${S.l.length} on`;
      if (idle(bIn)) {
        const avg = on.length ? Math.round(on.reduce((a, l) => a + pct(l.b), 0) / on.length) : 0;
        bIn.value = Math.max(1, avg); paint(bIn); bVal.textContent = on.length ? avg + '%' : '—';
      }
      const ct = S.l.filter((l) => (l.modes || []).includes('color_temp') && l.mn && l.mx);
      kRow.hidden = !ct.length;
      if (ct.length && idle(kIn)) {
        const mn = Math.max(...ct.map((l) => l.mn)), mx = Math.min(...ct.map((l) => l.mx));
        const ks = ct.filter((l) => l.s === 'on' && l.k).map((l) => l.k);
        const avg = ks.length ? Math.round(ks.reduce((a, b) => a + b, 0) / ks.length) : mn;
        setRange(kIn, mn, mx, 50, Math.min(mx, Math.max(mn, avg)));
        kIn.style.setProperty('--g', kGradient(mn, mx));
        kVal.textContent = ks.length ? avg + ' K' : '—';
      }
    });
    return { destroy: stop };
  },
};

// ---------------------------------------------------------------- media
const F = { PAUSE: 1, SEEK: 2, VOLUME_SET: 4, VOLUME_MUTE: 8, PREV: 16, NEXT: 32, SHUFFLE: 32768, REPEAT: 262144, PLAY: 16384 };
const can = (p, f) => ((p.f || 0) & f) !== 0;
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); const m = Math.floor(s / 60); return (m >= 60 ? Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
const livePos = (p) => (p.pos == null ? null : Math.min(p.dur || Infinity, p.pos + (p.s === 'playing' && p.upd ? Date.now() / 1000 - p.upd : 0)));
const mp = (service, p, data) => svc('media_player', service, { entity_id: p.id, ...data });

// what the PC itself is playing (the agent's media session), in the same shape as a Home Assistant player
const pcSource = () => (media && media.title ? {
  id: 'pc', pc: true, s: media.playing ? 'playing' : 'paused', n: media.app || 'PC', t: media.title, a: media.artist,
  pos: mediaPosMs(media) / 1000, dur: (media.durMs || 0) / 1000,
  f: F.PAUSE | F.PLAY | F.PREV | F.NEXT | (media.canSeek ? F.SEEK : 0),
} : null);
const pcOps = {
  playpause: () => api('/media/playpause', 'POST').catch(() => {}), prev: () => api('/media/prev', 'POST').catch(() => {}), next: () => api('/media/next', 'POST').catch(() => {}),
  seek: (sec) => api('/media/seek?ms=' + Math.round(sec * 1000), 'POST').catch(() => {}),
};

// the order of the stack: the PC first, then Spotify, TV and speakers, the phone last; whatever is playing before what is paused
const kindOf = (p) => {
  const s = `${p.id} ${p.n || ''}`.toLowerCase();
  if (p.id === SPOTIFY) return 1;
  if (/opera|edge|chrome|firefox|jellyha|desktop|windows|vlc|\bpc\b/.test(s)) return 0;
  if (/iphone|ios|phone|ipad|mobile/.test(s)) return 4;
  if (/tv|cast|google|shield|nest|display|hub|speaker/.test(s)) return 2;
  return 3;
};
const rank = (p) => kindOf(p) * 2 + (p.s === 'playing' ? 0 : 1);
function haSources() {
  const pc = pcSource();
  return S.m.filter((p) => ['playing', 'paused', 'buffering'].includes(p.s)
    && !(pc && kindOf(p) === 0 && p.t === pc.t)) // the same song twice: once as the PC session, once as its Home Assistant twin
    .sort((a, b) => rank(a) - rank(b));
}
const allSources = () => [pcSource(), ...haSources()].filter(Boolean);
const haOps = (p) => ({
  playpause: () => (p.s === 'playing' ? mp('media_pause', p) : mp('media_play', p)), prev: () => mp('media_previous_track', p), next: () => mp('media_next_track', p),
  seek: (sec) => mp('media_seek', p, { seek_position: sec }),
});
const opsOf = (p) => (p.pc ? pcOps : haOps(p));
function pauseAll() {
  haptic();
  for (const p of S.m) if (p.s === 'playing') mp('media_pause', p);
  if (media?.playing) pcOps.playpause();
  kick();
}

const artCache = new Map(); // url -> data: url
async function art(url, img) {
  if (!url) { img.removeAttribute('src'); img.classList.remove('on'); return; }
  const key = url.split('?')[0] + (url.match(/cache=(\w+)/)?.[1] || '');
  const show = (src) => { img.src = src; img.classList.add('on'); };
  if (artCache.has(key)) { show(artCache.get(key)); return; }
  try {
    const r = await call('GET', url, null, true);
    if (r.status === 200) {
      const data = `data:${r.type || 'image/jpeg'};base64,${r.base64}`;
      if (artCache.size > 24) artCache.delete(artCache.keys().next().value);
      artCache.set(key, data); show(data);
    }
  } catch (_) {}
}

/** Fills a copy of the panel's media markup (mediaHtml) from a source and sends its buttons to that source. */
function wireMedia(root, getSrc, onTap) {
  const q = (s) => root.querySelector(s);
  const img = q('.art'), ph = q('.art-ph'), bar = q('.bar'), fill = q('.fill'), vol = q('.volr'), vv = q('.vol-val'), mute = q('.mute');
  q('.offline-msg')?.remove(); q('.m-swap')?.remove(); q('.m-source-icon')?.remove();
  let dragging = false, lastArt = null, pressT = 0, longDone = false;
  const cur = () => getSrc();
  root.querySelectorAll('[data-media]').forEach((b) => {
    const act = b.dataset.media;
    b.onclick = () => { if (longDone) { longDone = false; return; } const p = cur(); if (!p) return; haptic(); opsOf(p)[act]?.(); kick(); };
    if (act === 'playpause') { // hold: pause everything that plays
      b.onpointerdown = () => { longDone = false; pressT = setTimeout(() => { longDone = true; pauseAll(); }, 600); };
      b.onpointerup = b.onpointercancel = b.onpointerleave = () => clearTimeout(pressT);
    }
  });
  const seekTo = (x) => { const p = cur(); const r = bar.getBoundingClientRect(); return p?.dur ? Math.min(1, Math.max(0, (x - r.left) / r.width)) * p.dur : null; };
  bar.onpointerdown = (e) => { const p = cur(); if (!p || !can(p, F.SEEK) || !p.dur) return; dragging = true; bar.setPointerCapture(e.pointerId); const s = seekTo(e.clientX); fill.style.width = (s / p.dur) * 100 + '%'; q('.m-pos').textContent = fmt(s); };
  bar.onpointermove = (e) => { if (!dragging) return; const p = cur(), s = seekTo(e.clientX); fill.style.width = (s / p.dur) * 100 + '%'; q('.m-pos').textContent = fmt(s); };
  bar.onpointerup = (e) => { if (!dragging) return; dragging = false; const p = cur(), s = seekTo(e.clientX); if (p && s != null) { opsOf(p).seek(s); hold(2500); kick(900); } };
  bar.onpointercancel = () => { dragging = false; };
  const sendVol = throttled((v) => { const p = cur(); if (p && !p.pc) mp('volume_set', p, { volume_level: v / 100 }); });
  vol.oninput = () => { hold(); vv.textContent = vol.value; sendVol(vol.value); };
  vol.onchange = () => kick(600);
  mute.onclick = () => { const p = cur(); if (p && !p.pc) { mp('volume_mute', p, { is_volume_muted: !p.mute }); kick(); } };
  if (onTap) { const top = q('.m-top'); top.style.cursor = 'pointer'; top.onclick = onTap; }
  return {
    render() {
      const p = cur();
      root.classList.toggle('playing', !!p && p.s === 'playing');
      if (!p) { q('.m-title').textContent = 'Nothing playing'; q('.m-artist').textContent = ''; q('.m-app-name').textContent = 'Media'; fill.style.width = '0%'; img.classList.remove('on'); return; }
      q('.m-app-name').textContent = p.n || 'Media';
      q('.m-title').textContent = p.t || (p.dc === 'tv' ? (p.src ? `TV · ${p.src}` : 'TV is on') : 'Nothing playing');
      q('.m-artist').textContent = [p.se, p.a].filter(Boolean).join(' · ');
      if (p.pic !== lastArt) { lastArt = p.pic; art(p.pic, img); }
      ph.style.display = img.classList.contains('on') ? 'none' : '';
      const pos = p.pc ? p.pos : livePos(p);
      if (!dragging) {
        fill.style.width = pos != null && p.dur ? Math.min(100, (pos / p.dur) * 100) + '%' : '0%';
        q('.m-pos').textContent = pos != null ? fmt(pos) : '0:00'; q('.m-dur').textContent = p.dur ? fmt(p.dur) : '0:00';
      }
      q('.vol').style.display = p.pc ? 'none' : '';
      if (!p.pc) { if (document.activeElement !== vol && Date.now() > holdUntil) { vol.value = Math.round((p.vol || 0) * 100); vv.textContent = vol.value; } mute.classList.toggle('muted', !!p.mute); }
      root.classList.toggle('muted', !!p.mute);
      q('[data-media=prev]').disabled = !can(p, F.PREV); q('[data-media=next]').disabled = !can(p, F.NEXT);
    },
  };
}

let sheetOpen = null;
function openMediaSheet(startId) {
  if (sheetOpen) return;
  const sheet = makeSheet('Now playing');
  sheetOpen = sheet;
  let chosen = startId;
  const who = h('select', 'ha-who');
  const root = h('div', 'w-media ha-sheetmedia');
  root.innerHTML = mediaHtml();
  const back = h('button', 'deck-button ha-mini', '−30 s'), fwd = h('button', 'deck-button ha-mini', '+30 s');
  const shuf = h('button', 'deck-button ha-mini', 'Shuffle'), rep = h('button', 'deck-button ha-mini', 'Repeat');
  const all = h('button', 'deck-button ha-mini', 'Pause all');
  sheet.body.append(who, root, h('div', 'ha-opts', back, fwd), h('div', 'ha-opts', shuf, rep, all));
  const cur = () => { const l = allSources(); return l.find((p) => p.id === chosen) || l[0] || null; };
  const w = wireMedia(root, cur);
  const jump = (d) => { const p = cur(), pos = p && (p.pc ? p.pos : livePos(p)); if (p && pos != null && can(p, F.SEEK)) { opsOf(p).seek(Math.max(0, Math.min(p.dur || 1e9, pos + d))); kick(); } };
  back.onclick = () => jump(-30); fwd.onclick = () => jump(30);
  shuf.onclick = () => { const p = cur(); if (p && !p.pc) { mp('shuffle_set', p, { shuffle: !p.sh }); kick(); } };
  rep.onclick = () => { const p = cur(); if (p && !p.pc) { mp('repeat_set', p, { repeat: !p.rep || p.rep === 'off' ? 'all' : 'off' }); kick(); } };
  all.onclick = pauseAll;
  who.onchange = () => { chosen = who.value; render(); };
  const render = () => {
    const list = allSources(), p = cur();
    if (document.activeElement !== who) {
      who.replaceChildren(...list.map((x) => { const o = h('option', null, (x.pc ? 'PC · ' : '') + (x.n || x.id)); o.value = x.id; return o; }));
      if (p) who.value = p.id;
      who.hidden = list.length < 2;
    }
    w.render();
    if (p) {
      const ha = !p.pc;
      shuf.hidden = !ha || !can(p, F.SHUFFLE); shuf.setAttribute('aria-pressed', !!p.sh);
      rep.hidden = !ha || !can(p, F.REPEAT); rep.setAttribute('aria-pressed', !!p.rep && p.rep !== 'off');
      back.disabled = fwd.disabled = !can(p, F.SEEK);
    }
    all.hidden = list.filter((x) => x.s === 'playing').length < 1;
  };
  const tick = setInterval(render, 500);
  sheet.cleanup.push(watch(render), () => clearInterval(tick), () => { sheetOpen = null; });
}

// The Home page's media widget, on iOS: the PC's own player stays as it is (first slide); Home Assistant players
// (Jellyfin, Spotify, TV, the phone) come as further slides you swipe through, with dots. It follows whatever plays.
const origMedia = W.media;
W.media = {
  needs: origMedia.needs,
  create(box, ctx) {
    const inst = origMedia.create(box, ctx) || {};
    if (!window.__phoneboxIOS) return inst;
    box.classList.add('ha-stack');
    const ov = h('div', 'ha-ov w-media');
    ov.innerHTML = mediaHtml();
    ov.hidden = true;
    const dots = h('div', 'ha-dots'), pauseBtn = h('button', 'ha-pauseall', 'Pause all');
    pauseBtn.onclick = (e) => { e.stopPropagation(); pauseAll(); };
    box.append(ov, dots, pauseBtn);
    let idx = 0, pinKey = null, pinUntil = 0, keys = [];
    // the PC's own player (null) only when the PC plays something, then what Home Assistant says plays: no empty slides
    const slides = () => [...(media?.title ? [null] : []), ...haSources()];
    const wired = wireMedia(ov, () => slides()[idx] || null, () => { const p = slides()[idx]; if (p) openMediaSheet(p.id); });
    // the PC player's own area opens the expanded view too
    const top = box.querySelector('.m-top');
    if (top) top.addEventListener('click', () => { const p = pcSource(); if (p) openMediaSheet('pc'); });
    const pick = () => { // which slide to show: the user's choice for a while, else the first thing that plays (the PC first); -1: nothing
      const list = slides();
      keys = list.map((p) => (p ? p.id : 'pc'));
      if (!list.length) return -1;
      if (pinKey && Date.now() < pinUntil && keys.includes(pinKey)) return keys.indexOf(pinKey);
      pinKey = null;
      const pc = list.indexOf(null);
      if (media?.playing && pc >= 0) return pc;
      const live = list.findIndex((p) => p && p.s === 'playing');
      return live >= 0 ? live : 0;
    };
    const render = () => {
      idx = pick();
      ov.hidden = idx < 0 || slides()[idx] === null; // the PC's own widget shows itself
      if (!ov.hidden) wired.render();
      box.classList.toggle('ha-multi', keys.length > 1);
      dots.replaceChildren(...keys.map((k, i) => { const d = h('i', i === idx ? 'on' : ''); return d; }));
      dots.hidden = keys.length < 2;
      pauseBtn.hidden = [media?.playing ? 1 : 0, ...S.m.map((p) => (p.s === 'playing' ? 1 : 0))].reduce((a, b) => a + b, 0) < 2;
    };
    // swipe sideways through the slides (wrapping); sliders keep their own drags
    let sx = 0, sy = 0, sid = null, ok = false;
    box.addEventListener('pointerdown', (e) => { ok = keys.length > 1 && !e.target.closest('.bar, input, .vol, .ha-pauseall'); sx = e.clientX; sy = e.clientY; sid = e.pointerId; });
    const end = (e) => {
      if (!ok || e.pointerId !== sid) return;
      ok = false;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5 || !keys.length) return;
      const next = (idx + (dx < 0 ? 1 : -1) + keys.length) % keys.length;
      pinKey = keys[next]; pinUntil = Date.now() + 90_000;
      haptic(); render();
    };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', () => { ok = false; });
    const tick = setInterval(render, 500);
    const stop = watch(render);
    return { ...inst, destroy() { inst.destroy?.(); clearInterval(tick); stop(); } };
  },
};

// ---------------------------------------------------------------- 3D printer
const PRINT_STATES = { running: 'Printing', pause: 'Paused', finish: 'Finished', failed: 'Failed', idle: 'Idle', prepare: 'Preparing', slicing: 'Slicing', init: 'Starting' };
const dur = (min) => { min = Math.max(0, Math.round(min)); return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min` : `${min} min`; };
W.haprinter = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const cover = h('img', 'ha-pcover'), name = h('div', 'ha-t1'), status = h('div', 'ha-t2');
    const bar = h('i'), prog = h('div', 'ha-prog big', bar), pctEl = h('b', 'ha-ppct', '');
    const stat = (label) => { const v = h('b', null, '—'); return { v, el: h('div', 'ha-stat', h('small', 'deck-caption', label), v) }; };
    const left = stat('Remaining'), done = stat('Elapsed'), end = stat('Done at'), layer = stat('Layer'), nz = stat('Nozzle'), bd = stat('Bed');
    const msg = h('div', 'empty');
    const main = h('div', 'ha-now', cover, h('div', 'ha-txt', name, status), pctEl);
    const grid = h('div', 'ha-stats', left.el, done.el, end.el, layer.el, nz.el, bd.el);
    box.append(h('div', 'w-title', '3D printer'), main, prog, grid, msg);
    const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
    const ts = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
    const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    let lastPic = null;
    const stop = watch(() => {
      const p = S.p || {}, off = !p.st || p.st === 'unavailable' || p.st === 'unknown';
      const m = S.setup === false || S.ok === false ? note('') : off ? 'Printer offline' : '';
      msg.textContent = m; msg.hidden = !m;
      main.hidden = prog.hidden = grid.hidden = !!m;
      if (m) return;
      const key = String(p.st || '').toLowerCase();
      name.textContent = p.nm && p.nm !== 'unknown' ? p.nm : 'No print';
      status.textContent = [PRINT_STATES[key] || p.st, p.ph && p.ph !== 'unknown' && p.ph !== p.st ? p.ph : null].filter(Boolean).join(' · ');
      const pr = num(p.pr);
      pctEl.textContent = pr == null ? '' : Math.round(pr) + '%'; bar.style.width = (pr || 0) + '%';
      const unit = (S.pu || 'min').toLowerCase();
      const rt = num(p.rt), rmin = rt == null ? null : unit.startsWith('h') ? rt * 60 : unit.startsWith('s') ? rt / 60 : rt;
      left.v.textContent = rmin == null ? '—' : dur(rmin);
      const t0 = ts(p.t0), t1 = ts(p.t1);
      done.v.textContent = t0 && (key === 'running' || key === 'pause') ? dur((Date.now() - t0) / 60000) : '—';
      end.v.textContent = rmin != null && key === 'running' ? hhmm(Date.now() + rmin * 60000) : t1 ? hhmm(t1) : '—';
      layer.v.textContent = num(p.cl) != null ? `${Math.round(num(p.cl))}${num(p.tl) ? ' / ' + Math.round(num(p.tl)) : ''}` : '—';
      nz.v.textContent = num(p.nz) != null ? Math.round(num(p.nz)) + '°' : '—';
      bd.v.textContent = num(p.bd) != null ? Math.round(num(p.bd)) + '°' : '—';
      if (S.pic !== lastPic) { lastPic = S.pic; art(S.pic, cover); }
    });
    return { destroy: stop };
  },
};

// ---------------------------------------------------------------- AC
// The target temperature, the auto switch and the cool/heat choice are Home Assistant helpers; the automation
// "AC auto control" in Home Assistant does the switching (so it also runs with the app closed).
W.haac = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const cur = h('div', 'ha-actemp', '—'), sub = h('small', 'deck-caption', '');
    const modeBtns = { off: h('button', 'deck-button ha-mini', 'Off'), cool: h('button', 'deck-button ha-mini', 'Cool'), heat: h('button', 'deck-button ha-mini', 'Heat') };
    const auto = h('button', 'deck-button ha-sw', 'Auto');
    const tVal = h('span', 'deck-value', ''), tIn = slider();
    const minus = h('button', 'deck-button ha-pm', '−'), plus = h('button', 'deck-button ha-pm', '+');
    const fans = h('div', 'ha-opts ha-fans');
    const msg = h('div', 'empty');
    const body = h('div', 'ha-ac', h('div', 'ha-head', h('div', 'ha-glab', cur, sub), auto),
      h('div', 'ha-opts', ...Object.values(modeBtns)),
      h('div', 'ha-srow ha-trow', h('small', 'deck-caption', 'Target'), minus, tIn, plus, tVal), fans);
    box.append(h('div', 'w-title', 'Airco'), body, msg);
    // the LG integration reports the AC only when asked: ask now and every minute while this card is on screen
    const ask = () => svc('homeassistant', 'update_entity', { entity_id: AC }).then(() => kick(1500));
    ask();
    const poke = setInterval(ask, 60_000);
    const a = () => S.ac || {};
    const setTarget = throttled((v) => { svc('input_number', 'set_value', { entity_id: 'input_number.ac_target_temperature', value: +v }); if (a().auto !== 'on' && a().s !== 'off') svc('climate', 'set_temperature', { entity_id: AC, temperature: +v }); });
    tIn.oninput = () => { hold(2500); paint(tIn); tVal.textContent = (+tIn.value).toFixed(1) + '°'; setTarget(tIn.value); };
    tIn.onchange = () => kick(800);
    const nudge = (d) => () => { hold(2500); tIn.value = Math.min(+tIn.max, Math.max(+tIn.min, (+tIn.value || 22) + d)); tIn.oninput(); kick(800); };
    minus.onclick = nudge(-0.5); plus.onclick = nudge(0.5);
    modeBtns.off.onclick = () => { svc('input_boolean', 'turn_off', { entity_id: 'input_boolean.ac_auto' }); svc('climate', 'turn_off', { entity_id: AC }); kick(); };
    for (const m of ['cool', 'heat']) modeBtns[m].onclick = () => {
      svc('input_select', 'select_option', { entity_id: 'input_select.ac_auto_mode', option: m });
      svc('climate', 'set_hvac_mode', { entity_id: AC, hvac_mode: m });
      setTimeout(() => svc('climate', 'set_temperature', { entity_id: AC, temperature: +(a().tgt || 22) }), 1200);
      kick();
    };
    auto.onclick = () => { if (a().auto !== 'on') svc('input_select', 'select_option', { entity_id: 'input_select.ac_auto_mode', option: 'auto' }); svc('input_boolean', a().auto === 'on' ? 'turn_off' : 'turn_on', { entity_id: 'input_boolean.ac_auto' }); kick(); };
    const stop = watch(() => {
      const m = note(S.ac ? '' : '');
      msg.textContent = m; msg.hidden = !m;
      body.hidden = !!m || !S.ac;
      const c = a();
      if (!S.ac) return;
      const old = c.rep ? Date.now() / 1000 - c.rep : 0;
      const stale = old > 1800; // Home Assistant has not heard from the AC for 30 minutes
      const ago = old > 86400 ? `${Math.round(old / 86400)} days` : `${Math.max(1, Math.round(old / 3600))} h`;
      cur.textContent = !stale && c.cur != null ? (+c.cur).toFixed(1) + '°' : '—';
      sub.textContent = stale ? `Not updating in Home Assistant (${ago})` : c.s === 'off' ? 'Off' : `${c.s} · set ${c.set ?? '—'}°`;
      auto.setAttribute('aria-pressed', c.auto === 'on'); auto.textContent = c.auto === 'on' ? `Auto · ${c.am}` : 'Auto';
      for (const [k, b] of Object.entries(modeBtns)) b.setAttribute('aria-pressed', c.s === k || (k === 'off' && c.s === 'off'));
      if (idle(tIn)) { setRange(tIn, c.min || 16, c.max || 30, c.step || 0.5, +c.tgt || 22); tVal.textContent = (+c.tgt || 22).toFixed(1) + '°'; }
      fans.replaceChildren(...(c.fans || []).map((f) => { const b = h('button', 'deck-button ha-mini', f); b.setAttribute('aria-pressed', c.fan === f); b.onclick = () => { svc('climate', 'set_fan_mode', { entity_id: AC, fan_mode: f }); kick(); }; return b; }));
    });
    return { destroy() { stop(); clearInterval(poke); } };
  },
};

// ---------------------------------------------------------------- wake the PC (Wake-on-LAN sent by Home Assistant, so it works with the PC off)
W.hawake = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const btn = h('button', 'deck-button ha-wake', '⏻  Wake PC');
    const cap = h('small', 'deck-caption', 'Sent by Home Assistant');
    box.append(h('div', 'w-title', 'PC'), btn, cap);
    btn.onclick = async () => {
      haptic(); btn.disabled = true;
      const r = await svc('button', 'press', { entity_id: 'button.wake_pc' });
      btn.textContent = r && r.status === 200 ? 'Magic packet sent' : 'Not sent';
      setTimeout(() => { btn.textContent = '⏻  Wake PC'; btn.disabled = false; }, 4000);
    };
    const stop = watch(() => { const m = note(''); cap.textContent = m ? m.replace(/\n/g, ' ') : 'Sent by Home Assistant'; });
    return { destroy: stop };
  },
};

// The page these widgets live on, added after the pages designed on the PC so it also exists with the PC off.
export function localPages() {
  if (!window.__phoneboxIOS) return [];
  if ((cfg.pages || []).some((p) => (p.widgets || []).some((w) => /^(hagroup|halights|haac|haprinter|hawake|pcscreen|pcpanel)$/.test(w.type)))) return []; // set up in the PC editor
  return [
    { id: 'ha-home', title: 'Home control', icon: '💡', enabled: true, widgets: [
      { id: 'ha-group', type: 'hagroup', x: 0, y: 0, w: 12, h: 2, options: {} },
      { id: 'ha-ac', type: 'haac', x: 0, y: 2, w: 12, h: 3, options: {} },
      { id: 'ha-pc', type: 'pcpanel', x: 0, y: 5, w: 12, h: 1, options: {} },
    ] },
    { id: 'ha-printer', title: '3D printer', icon: '🖨️', enabled: true, widgets: [
      { id: 'ha-printer-w', type: 'haprinter', x: 0, y: 0, w: 12, h: 4, options: {} },
    ] },
  ];
}
