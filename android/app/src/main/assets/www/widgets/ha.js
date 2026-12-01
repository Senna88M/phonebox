import { h } from '../main.js';
import { W } from '../registry.js';

// ---------------------------------------------------------------- Home Assistant (iOS app, standalone)
// Lights and media straight from Home Assistant through the app's native bridge (phoneboxHA: the token lives in the
// Keychain), so they work with the PC off. Not used by the Android app: there is no bridge, so localPages() is empty.

const bridge = () => window.webkit?.messageHandlers?.phoneboxHA;
const call = (m, p, body, bin) => bridge().postMessage({ m, p, b: body == null ? undefined : JSON.stringify(body), bin });
const svc = (domain, service, data) => call('POST', `/api/services/${domain}/${service}`, data).catch(() => null);

// ponytail: fixed entity ids; move to settings when the lamps change
const LIGHTS = [
  { id: 'light.staande_lamp1', name: 'Staande lamp 1' },
  { id: 'light.lamp_deur', name: 'Staande lamp 2' },
  { id: 'light.lsc_smart_a60_spiral', name: 'Lamp deur' },
];
const SPOTIFY = 'media_player.spotify_senna_mevis';

// one small template call returns the lights and every player that is playing, paused or buffering
const TEMPLATE = `{% set ns = namespace(l=[]) %}{% for e in ${JSON.stringify(LIGHTS.map((l) => l.id)).replace(/"/g, "'")} %}{% set ns.l = ns.l + [ {"id":e,"s":states(e),"b":state_attr(e,'brightness'),"k":state_attr(e,'color_temp_kelvin'),"mn":state_attr(e,'min_color_temp_kelvin'),"mx":state_attr(e,'max_color_temp_kelvin'),"modes":state_attr(e,'supported_color_modes')} ] %}{% endfor %}{% set mp = namespace(m=[]) %}{% for s in states.media_player if s.state in ['playing','paused','buffering'] or s.entity_id == '${SPOTIFY}' %}{% set e = s.entity_id %}{% set mp.m = mp.m + [ {"id":e,"s":s.state,"n":state_attr(e,'friendly_name'),"t":state_attr(e,'media_title'),"a":state_attr(e,'media_artist'),"se":state_attr(e,'media_series_title'),"pic":state_attr(e,'entity_picture'),"pos":state_attr(e,'media_position'),"dur":state_attr(e,'media_duration'),"upd":as_timestamp(state_attr(e,'media_position_updated_at'), none),"vol":state_attr(e,'volume_level'),"mute":state_attr(e,'is_volume_muted'),"sh":state_attr(e,'shuffle'),"rep":state_attr(e,'repeat'),"f":state_attr(e,'supported_features')} ] %}{% endfor %}{{ {"l": ns.l, "m": mp.m} | tojson }}`;

const S = { l: [], m: [], ok: null, setup: null }; // ok: null = not asked yet, true/false = last poll
const subs = new Set();
let timer = null, busy = false, holdUntil = 0;

const emit = () => subs.forEach((fn) => fn());
async function poll() {
  if (busy || document.hidden || !bridge()) return;
  busy = true;
  try {
    S.setup = (await bridge().postMessage({ op: 'status' })).configured;
    if (S.setup && Date.now() > holdUntil) {
      const r = await call('POST', '/api/template', { template: TEMPLATE });
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      const data = JSON.parse(r.body);
      S.l = data.l; S.m = data.m; S.ok = true;
    }
  } catch (_) { S.ok = false; }
  busy = false;
  emit();
}
const kick = (ms = 350) => { holdUntil = 0; setTimeout(poll, ms); };
function watch(fn) {
  subs.add(fn);
  if (!timer) { timer = setInterval(poll, 2000); poll(); }
  fn();
  return () => { subs.delete(fn); if (!subs.size) { clearInterval(timer); timer = null; } };
}
const note = (what) => (S.setup === false ? `Set up Home Assistant:\nOptions › Home Assistant › scan the code` : S.ok === false ? `Home Assistant not reachable\n(same Wi-Fi as the server?)` : what);

// ---------------------------------------------------------------- lights
const pct = (b) => Math.round(((b || 0) / 255) * 100);
function throttled(fn, ms = 200) {
  let last = 0, pending = null;
  return (...a) => {
    const now = Date.now();
    clearTimeout(pending);
    if (now - last >= ms) { last = now; fn(...a); } else pending = setTimeout(() => { last = Date.now(); fn(...a); }, ms - (now - last));
  };
}

W.halights = {
  needs: [],
  create(box) {
    const all = h('button', 'mini-btn', 'All off');
    box.classList.add('ha-box');
    const title = h('div', 'w-title', 'Lights', all);
    const list = h('div', 'deck-list ha-lights');
    const msg = h('div', 'empty');
    box.append(title, list, msg);

    const rows = LIGHTS.map((def) => {
      const name = h('b', 'deck-channel-name', def.name);
      const sw = h('button', 'deck-button ha-sw', 'Off');
      const bVal = h('span', 'deck-value', ''), kVal = h('span', 'deck-value', '');
      const bIn = h('input', 'deck-slider'), kIn = h('input', 'deck-slider ha-warm');
      for (const el of [bIn, kIn]) { el.type = 'range'; }
      bIn.min = 1; bIn.max = 100; bIn.step = 1;
      const row = h('div', 'deck-channel ha-light',
        h('div', 'ha-head', name, sw),
        h('div', 'ha-line', h('small', 'deck-caption', 'Brightness'), bVal), bIn,
        h('div', 'ha-line ha-k', h('small', 'deck-caption', 'Warmth'), kVal), kIn);
      let on = false;
      const hold = () => { holdUntil = Date.now() + 1500; };
      sw.onclick = () => { on = !on; svc('light', on ? 'turn_on' : 'turn_off', { entity_id: def.id }); kick(); };
      const sendB = throttled((v) => svc('light', 'turn_on', { entity_id: def.id, brightness_pct: +v }));
      const sendK = throttled((v) => svc('light', 'turn_on', { entity_id: def.id, color_temp_kelvin: +v }));
      bIn.oninput = () => { hold(); bVal.textContent = bIn.value + '%'; sendB(bIn.value); };
      kIn.oninput = () => { hold(); kVal.textContent = kIn.value + ' K'; sendK(kIn.value); };
      bIn.onchange = kIn.onchange = () => kick(600);
      list.append(row);
      return { def, row, sw, bIn, kIn, bVal, kVal, set: (v) => { on = v; } };
    });
    all.onclick = () => {
      const anyOn = S.l.some((l) => l.s === 'on');
      svc('light', anyOn ? 'turn_off' : 'turn_on', { entity_id: LIGHTS.map((l) => l.id) });
      kick();
    };

    const render = () => {
      const m = note('');
      msg.hidden = !m || (S.ok && S.setup);
      list.hidden = !!(S.setup === false) || (S.ok === null);
      msg.textContent = m;
      all.textContent = S.l.some((l) => l.s === 'on') ? 'All off' : 'All on';
      for (const r of rows) {
        const l = S.l.find((x) => x.id === r.def.id);
        if (!l) continue;
        const on = l.s === 'on';
        r.set(on);
        r.row.classList.toggle('off', !on);
        r.row.classList.toggle('na', l.s === 'unavailable');
        r.sw.textContent = l.s === 'unavailable' ? 'Unavailable' : on ? 'On' : 'Off';
        r.sw.setAttribute('aria-pressed', on);
        if (document.activeElement !== r.bIn && Date.now() > holdUntil) {
          r.bIn.value = Math.max(1, pct(l.b)); r.bVal.textContent = on ? pct(l.b) + '%' : '—';
        }
        const ct = (l.modes || []).includes('color_temp') && l.mn && l.mx;
        r.row.querySelector('.ha-k').hidden = r.kIn.hidden = !ct;
        if (ct && document.activeElement !== r.kIn && Date.now() > holdUntil) {
          r.kIn.min = l.mn; r.kIn.max = l.mx; r.kIn.step = 50;
          r.kIn.value = l.k || l.mn; r.kVal.textContent = on && l.k ? l.k + ' K' : '—';
        }
      }
    };
    const stop = watch(render);
    return { destroy: stop };
  },
};

// ---------------------------------------------------------------- media
const F = { PAUSE: 1, SEEK: 2, VOLUME_SET: 4, VOLUME_MUTE: 8, PREV: 16, NEXT: 32, SHUFFLE: 32768, REPEAT: 262144, PLAY: 16384 };
const can = (p, f) => ((p.f || 0) & f) !== 0;
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); const m = Math.floor(s / 60); return (m >= 60 ? Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
let chosen = null; // the player the user picked
const active = () => S.m.find((p) => p.id === chosen && p.s !== 'unavailable')
  || S.m.find((p) => p.s === 'playing') || S.m.find((p) => p.s === 'paused' || p.s === 'buffering') || S.m.find((p) => p.id === SPOTIFY) || null;
const livePos = (p) => (p.pos == null ? null : Math.min(p.dur || Infinity, p.pos + (p.s === 'playing' && p.upd ? Date.now() / 1000 - p.upd : 0)));
const mp = (service, p, data) => svc('media_player', service, { entity_id: p.id, ...data });
const playPause = (p) => (p.s === 'playing' ? mp('media_pause', p) : mp('media_play', p));

const artCache = new Map(); // url -> data: url
async function art(url, img) {
  if (!url) { img.removeAttribute('src'); img.classList.add('none'); return; }
  img.classList.remove('none');
  const key = url.split('?')[0] + (url.match(/cache=([\w]+)/)?.[1] || '');
  if (artCache.has(key)) { img.src = artCache.get(key); return; }
  try {
    const r = await call('GET', url, null, true);
    if (r.status === 200) {
      const data = `data:${r.type || 'image/jpeg'};base64,${r.base64}`;
      if (artCache.size > 20) artCache.delete(artCache.keys().next().value);
      artCache.set(key, data);
      img.src = data;
    }
  } catch (_) {}
}

let sheet = null;
function openSheet() {
  if (sheet) return;
  const cover = h('img', 'ha-cover'), title = h('div', 'ha-title'), sub = h('div', 'ha-sub'), who = h('select', 'ha-who');
  const seek = h('input', 'deck-slider'), tNow = h('small', 'deck-caption'), tEnd = h('small', 'deck-caption');
  const vol = h('input', 'deck-slider'), mute = h('button', 'deck-button ha-mini');
  seek.type = vol.type = 'range'; seek.min = vol.min = 0; seek.max = 1000; vol.max = 100;
  const btn = (txt, label) => { const b = h('button', 'deck-button ha-ctl', txt); b.setAttribute('aria-label', label); return b; };
  const prev = btn('⏮', 'Previous'), back = btn('−30', 'Back 30 seconds'), pp = btn('▶', 'Play / pause');
  const fwd = btn('+30', 'Forward 30 seconds'), next = btn('⏭', 'Next');
  const shuf = h('button', 'deck-button ha-mini', 'Shuffle'), rep = h('button', 'deck-button ha-mini', 'Repeat');
  const close = h('button', 'mini-btn', 'Close');
  const el = h('div', 'ha-sheet',
    h('div', 'ha-sheet-in',
      h('div', 'w-title', 'Now playing', close),
      who, cover, title, sub,
      h('div', 'ha-seek', tNow, seek, tEnd),
      h('div', 'ha-ctls', prev, back, pp, fwd, next),
      h('div', 'ha-volrow', mute, vol),
      h('div', 'ha-opts', shuf, rep)));
  document.body.append(el);
  sheet = el;
  let dragging = false;
  const hold = () => { holdUntil = Date.now() + 1500; };
  const cur = () => active();
  let lastArt = '';
  const render = () => {
    const p = cur();
    if (!p) { title.textContent = 'Nothing playing'; sub.textContent = ''; return; }
    if (document.activeElement !== who) {
      who.replaceChildren(...S.m.map((x) => { const o = h('option', null, x.n || x.id); o.value = x.id; return o; }));
      who.value = p.id; who.hidden = S.m.length < 2;
    }
    title.textContent = p.t || (p.s === 'idle' ? 'Nothing playing' : p.n);
    sub.textContent = [p.se, p.a, p.n].filter(Boolean).join(' · ');
    if (p.pic !== lastArt) { lastArt = p.pic; art(p.pic, cover); }
    pp.textContent = p.s === 'playing' ? '⏸' : '▶';
    const pos = livePos(p);
    seek.disabled = !can(p, F.SEEK) || pos == null || !p.dur;
    if (!dragging && pos != null && p.dur) { seek.value = Math.round((pos / p.dur) * 1000); tNow.textContent = fmt(pos); tEnd.textContent = fmt(p.dur); }
    prev.disabled = !can(p, F.PREV); next.disabled = !can(p, F.NEXT);
    back.disabled = fwd.disabled = seek.disabled;
    vol.disabled = !can(p, F.VOLUME_SET);
    if (document.activeElement !== vol && Date.now() > holdUntil) vol.value = Math.round((p.vol || 0) * 100);
    mute.textContent = p.mute ? '🔇' : '🔊'; mute.disabled = !can(p, F.VOLUME_MUTE);
    shuf.hidden = !can(p, F.SHUFFLE); shuf.setAttribute('aria-pressed', !!p.sh);
    rep.hidden = !can(p, F.REPEAT); rep.setAttribute('aria-pressed', !!p.rep && p.rep !== 'off');
  };
  const jump = (d) => { const p = cur(), pos = livePos(p); if (p && pos != null) { mp('media_seek', p, { seek_position: Math.max(0, Math.min(p.dur || 1e9, pos + d)) }); kick(); } };
  pp.onclick = () => { const p = cur(); if (p) { playPause(p); kick(); } };
  prev.onclick = () => { const p = cur(); if (p) { mp('media_previous_track', p); kick(); } };
  next.onclick = () => { const p = cur(); if (p) { mp('media_next_track', p); kick(); } };
  back.onclick = () => jump(-30); fwd.onclick = () => jump(30);
  seek.oninput = () => { dragging = true; const p = cur(); if (p?.dur) tNow.textContent = fmt((seek.value / 1000) * p.dur); };
  seek.onchange = () => { const p = cur(); dragging = false; if (p?.dur) { mp('media_seek', p, { seek_position: (seek.value / 1000) * p.dur }); kick(); } };
  const sendVol = throttled((v, p) => mp('volume_set', p, { volume_level: v / 100 }));
  vol.oninput = () => { hold(); const p = cur(); if (p) sendVol(vol.value, p); };
  vol.onchange = () => kick(600);
  mute.onclick = () => { const p = cur(); if (p) { mp('volume_mute', p, { is_volume_muted: !p.mute }); kick(); } };
  shuf.onclick = () => { const p = cur(); if (p) { mp('shuffle_set', p, { shuffle: !p.sh }); kick(); } };
  rep.onclick = () => { const p = cur(); if (p) { mp('repeat_set', p, { repeat: p.rep === 'off' || !p.rep ? 'all' : 'off' }); kick(); } };
  who.onchange = () => { chosen = who.value; render(); };
  const tick = setInterval(render, 500);
  const stop = watch(render);
  const shut = () => { clearInterval(tick); stop(); el.remove(); sheet = null; };
  close.onclick = shut;
  el.onclick = (e) => { if (e.target === el) shut(); };
}

W.hamedia = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const cover = h('img', 'ha-thumb none'), t1 = h('div', 'ha-t1'), t2 = h('div', 'ha-t2');
    const pp = h('button', 'deck-button ha-pp', '▶');
    pp.setAttribute('aria-label', 'Play / pause');
    const bar = h('i'), prog = h('div', 'ha-prog', bar);
    const msg = h('div', 'empty');
    const main = h('div', 'ha-now', cover, h('div', 'ha-txt', t1, t2), pp);
    box.append(h('div', 'w-title', 'Now playing'), main, prog, msg);
    let lastArt = '';
    const render = () => {
      const p = active();
      const m = note(p ? '' : 'Nothing playing');
      msg.textContent = m; msg.hidden = !m;
      main.hidden = prog.hidden = !!m;
      if (!p || m) return;
      t1.textContent = p.t || 'Nothing playing';
      t2.textContent = [p.se, p.a, p.n].filter(Boolean).join(' · ');
      pp.textContent = p.s === 'playing' ? '⏸' : '▶';
      if (p.pic !== lastArt) { lastArt = p.pic; art(p.pic, cover); }
      const pos = livePos(p);
      bar.style.width = pos != null && p.dur ? (pos / p.dur) * 100 + '%' : '0%';
    };
    pp.onclick = (e) => { e.stopPropagation(); const p = active(); if (p) { playPause(p); kick(); } };
    main.onclick = () => { if (S.ok) openSheet(); };
    const tick = setInterval(render, 1000);
    const stop = watch(render);
    return { destroy() { clearInterval(tick); stop(); } };
  },
};

// The page these widgets live on, added after the pages designed on the PC so it also exists with the PC off.
export function localPages() {
  if (!window.__phoneboxIOS) return [];
  return [{
    id: 'ha-home', title: 'Lights & media', icon: '💡', enabled: true, widgets: [
      { id: 'ha-lights', type: 'halights', x: 0, y: 0, w: 12, h: 4, options: {} },
      { id: 'ha-media', type: 'hamedia', x: 0, y: 4, w: 12, h: 2, options: {} },
    ],
  }];
}
