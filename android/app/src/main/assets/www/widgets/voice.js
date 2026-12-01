import { h, haptic } from '../main.js';

// ---------------------------------------------------------------- Jarvis voice (iOS app)
// The app streams the microphone to Home Assistant's Jarvis pipeline ("hey jarvis" is detected on the server) and tells
// the panel what happens: wake, listening, level, transcript, thinking, reply, speaking, idle, error. This draws it:
// a soft multi-colour light around the screen edge (drawn small and scaled up, so it is as blurry as the real thing and
// cheap to animate) and glass speech bubbles for what you said and what Jarvis answers.

const post = (cmd) => { try { window.webkit.messageHandlers.phoneboxVoice.postMessage({ cmd }); } catch (_) {} };

// blue, violet, pink and a little warm light, like the system assistant; each blob travels around the edge
const BLOBS = [
  { c: [59, 130, 246], speed: 0.050, phase: 0.00, r: 0.40 },
  { c: [139, 92, 246], speed: -0.037, phase: 0.22, r: 0.44 },
  { c: [236, 72, 153], speed: 0.043, phase: 0.47, r: 0.38 },
  { c: [34, 211, 238], speed: -0.058, phase: 0.70, r: 0.34 },
  { c: [96, 165, 250], speed: 0.031, phase: 0.85, r: 0.46 },
  { c: [251, 146, 60], speed: -0.046, phase: 0.58, r: 0.24 },
];

function build() {
  const canvas = h('canvas', 'siri-glow');
  const rim = h('div', 'siri-rim');
  const status = h('div', 'siri-status');
  const chat = h('div', 'siri-chat');
  const mic = h('button', 'siri-mic');
  mic.setAttribute('aria-label', 'Talk to Jarvis');
  mic.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12z"/></svg>';
  const root = h('div', 'siri', canvas, rim, chat, status);
  document.body.append(root, mic);
  return { root, canvas, status, chat, mic };
}

function init() {
  const ui = build();
  const SMALL = 96; // the glow is drawn this many px wide and scaled to the screen: softer and cheaper
  const g = ui.canvas.getContext('2d');
  let raf = 0, t0 = 0, level = 0, levelSmooth = 0, mood = 'idle', visible = false, active = false, hideTimer = 0;

  let mask = null; // how much light each pixel may keep: full at the edge, fading to nothing about 60 px in
  const size = () => {
    const ratio = window.innerHeight / Math.max(1, window.innerWidth);
    ui.canvas.width = SMALL;
    ui.canvas.height = Math.max(40, Math.round(SMALL * ratio));
    const w = ui.canvas.width, hgt = ui.canvas.height, D = SMALL * 0.17;
    mask = document.createElement('canvas'); mask.width = w; mask.height = hgt;
    const mg = mask.getContext('2d'), img = mg.createImageData(w, hgt);
    for (let y = 0; y < hgt; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.min(x, y, w - 1 - x, hgt - 1 - y), k = Math.max(0, 1 - d / D);
        const i = (y * w + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
        img.data[i + 3] = Math.round(255 * Math.pow(k, 1.35));
      }
    }
    mg.putImageData(img, 0, 0);
  };
  size();
  window.addEventListener('resize', size);

  // a point on the screen's edge for s in 0..1 (clockwise from the top-left corner), a little inside the edge
  const edge = (s, w, hgt, inset) => {
    const per = 2 * (w + hgt), d = ((s % 1) + 1) % 1 * per;
    if (d < w) return [d, inset];
    if (d < w + hgt) return [w - inset, d - w];
    if (d < 2 * w + hgt) return [w - (d - w - hgt), hgt - inset];
    return [inset, hgt - (d - 2 * w - hgt)];
  };

  const frame = (now) => {
    if (!visible) { raf = 0; return; }
    if (!t0) t0 = now;
    const t = (now - t0) / 1000;
    levelSmooth += (level - levelSmooth) * 0.18;
    const w = ui.canvas.width, hgt = ui.canvas.height;
    const energy = mood === 'thinking' ? 1.9 : mood === 'speaking' ? 1.25 + 0.25 * Math.sin(t * 3.1) : mood === 'listening' ? 1.1 + levelSmooth * 1.8 : 1;
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, w, hgt);
    g.globalCompositeOperation = 'lighter';
    for (const b of BLOBS) {
      const [x, y] = edge(b.phase + t * b.speed * (mood === 'thinking' ? 2.6 : 1), w, hgt, 1.5);
      const r = Math.min(w, hgt) * b.r * 1.25 * (0.8 + 0.2 * Math.sin(t * 1.3 + b.phase * 9)) * energy;
      const grd = g.createRadialGradient(x, y, 0, x, y, r);
      const [cr, cg, cb] = b.c;
      grd.addColorStop(0, `rgba(${cr},${cg},${cb},0.82)`);
      grd.addColorStop(0.5, `rgba(${cr},${cg},${cb},0.4)`);
      grd.addColorStop(1, `rgba(${cr},${cg},${cb},0)`);
      g.fillStyle = grd;
      g.fillRect(0, 0, w, hgt);
    }
    // the light lives at the edge: everything further in fades out
    g.globalCompositeOperation = 'destination-in';
    g.drawImage(mask, 0, 0);
    raf = requestAnimationFrame(frame);
  };

  const show = () => {
    clearTimeout(hideTimer);
    if (visible) return;
    visible = true; t0 = 0;
    ui.root.classList.add('on');
    if (!raf) raf = requestAnimationFrame(frame);
  };
  const hide = () => {
    clearTimeout(hideTimer);
    visible = false; active = false;
    ui.root.classList.remove('on');
    ui.status.textContent = '';
    setTimeout(() => { if (!visible) { ui.chat.replaceChildren(); } }, 700);
  };
  const hideLater = (ms) => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, ms); };

  // a glass bubble; the words fade in one after the other
  const bubble = (who, text) => {
    if (!text) return;
    const b = h('div', `siri-b ${who}`);
    String(text).split(/(\s+)/).forEach((part, i) => {
      if (/^\s+$/.test(part)) { b.append(part); return; }
      const w = h('span', 'siri-w', part);
      w.style.animationDelay = `${Math.min(i, 60) * 24}ms`;
      b.append(w);
    });
    ui.chat.append(b);
    while (ui.chat.children.length > 4) ui.chat.firstChild.remove();
  };

  const say = (txt) => { ui.status.textContent = txt; ui.status.classList.toggle('on', !!txt); };

  window.addEventListener('pb-voice', (ev) => {
    const e = ev.detail || {};
    switch (e.type) {
      case 'wake':
        active = true; mood = 'listening'; ui.chat.replaceChildren(); show(); say('Listening'); haptic();
        break;
      case 'listening':
        active = true; mood = 'listening'; show(); say('Listening');
        break;
      case 'level':
        level = Math.min(1, (e.v || 0) * 6);
        break;
      case 'transcript':
        if (e.text) bubble('me', e.text);
        say('');
        break;
      case 'thinking':
        mood = 'thinking'; say('');
        break;
      case 'reply':
        if (e.text) bubble('jarvis', e.text);
        break;
      case 'speaking':
        mood = 'speaking'; show();
        break;
      case 'idle':
        mood = 'idle';
        if (active && visible) hideLater(e.after ?? 3800); else if (visible) hide();
        break;
      case 'error':
        if (active || visible) { show(); bubble('jarvis', e.message || 'Something went wrong'); hideLater(4200); } // a background failure stays quiet
        break;
      default:
        break;
    }
  });

  // tap anywhere on the bubbles/glow area to stop
  ui.root.addEventListener('click', () => { post('cancel'); hide(); });
  ui.mic.addEventListener('click', () => {
    haptic();
    if (visible) { post('cancel'); hide(); return; }
    active = true; mood = 'listening'; ui.chat.replaceChildren(); show(); say('Listening');
    post('ptt');
  });
}

if (window.__phoneboxIOS) init();
