import { h, haptic } from '../main.js';
import { W } from '../registry.js';
import { svc } from './ha.js';

// ---------------------------------------------------------------- PC screen (iOS app)
// Mirrors one of the PC's monitors with touch control: the PC runs tools/screenshare (screenshare.py, a PIN on its own
// page) and the panel shows its page full screen. Needs the PC on; nothing else is sent anywhere.
const KEY = 'pb.screen.url';
const HOSTS = ['http://192.168.1.210:8790/', 'http://100.73.128.26:8790/']; // home network, then Tailscale
const url = () => localStorage.getItem(KEY) || localStorage.getItem(KEY + '.ok') || HOSTS[0];
// the first address that answers within 1.5 s, remembered for the next open
async function pickUrl() {
  if (localStorage.getItem(KEY)) return url();
  for (const h of HOSTS) {
    try {
      const c = new AbortController(); const t = setTimeout(() => c.abort(), 1500);
      await fetch(h, { mode: 'no-cors', signal: c.signal, cache: 'no-store' }); clearTimeout(t);
      localStorage.setItem(KEY + '.ok', h); return h;
    } catch (_) {}
  }
  return HOSTS[0];
}

function openScreen() {
  const frame = h('iframe', 'pbs-frame');
  const note = h('div', 'pbs-note', 'Connecting to the PC screen…');
  const failed = () => { note.textContent = 'Cannot reach the PC screen. Is the PC on? On the iPhone check Settings › PhoneBox › Local Network, and that Wi-Fi or Tailscale is connected.'; };
  frame.addEventListener('load', () => note.remove());
  pickUrl().then((u) => { frame.src = u; setTimeout(() => { if (note.isConnected) failed(); }, 6000); });
  const x = h('button', 'pbs-x', '✕');
  x.setAttribute('aria-label', 'Close PC screen');
  const safari = h('button', 'pbs-safari', 'Open in Safari');
  const el = h('div', 'pbs', frame, note, x, safari);
  document.body.append(el);
  const close = () => { window.removeEventListener('message', onMsg); frame.src = 'about:blank'; el.remove(); };
  const onMsg = (e) => {
    if (e.data && e.data.pbscreen === 'close') close();
    if (e.data && e.data.pbscreen === 'bar') el.classList.toggle('pbs-hide', !e.data.on); // hidden together with the page's toolbar
  };
  window.addEventListener('message', onMsg);
  x.onclick = close;
  safari.onclick = () => window.open(url());
}

function editAddress(cap) {
  const input = h('input', 'pbs-addr');
  input.value = url();
  const ok = h('button', 'deck-button ha-mini', 'Save');
  const box = h('div', 'ha-sheet', h('div', 'ha-sheet-in', h('div', 'w-title', 'PC screen address'), input, ok));
  document.body.append(box);
  ok.onclick = () => { localStorage.setItem(KEY, input.value.trim()); cap.textContent = url().replace(/^https?:\/\//, ''); box.remove(); };
  box.onclick = (e) => { if (e.target === box) box.remove(); };
}

W.pcscreen = {
  needs: [],
  create(box) {
    box.classList.add('ha-box');
    const btn = h('button', 'deck-button ha-wake', '🖥  PC screen');
    const cap = h('small', 'deck-caption', url().replace(/^https?:\/\//, ''));
    box.append(h('div', 'w-title', 'Second screen'), btn, cap);
    btn.onclick = () => { haptic(); openScreen(); };
    cap.onclick = () => editAddress(cap);
    return {};
  },
};

// One card for the PC: wake it (Home Assistant sends the Wake-on-LAN packet, so it works with the PC off) and mirror its screen.
W.pcpanel = {
  needs: [],
  create(box) {
    box.classList.add('ha-box', 'ha-pcpanel');
    const wake = h('button', 'deck-button ha-wake', '⏻  Wake');
    const screen = h('button', 'deck-button ha-wake', '🖥  Screen');
    const cap = h('small', 'deck-caption', url().replace(/^https?:\/\//, ''));
    box.append(h('div', 'w-title', 'PC'), h('div', 'ha-pcbtns', wake, screen), cap);
    wake.onclick = async () => {
      haptic(); wake.disabled = true;
      const r = await svc('button', 'press', { entity_id: 'button.wake_pc' });
      wake.textContent = r && r.status === 200 ? 'Sent' : 'Not sent';
      setTimeout(() => { wake.textContent = '⏻  Wake'; wake.disabled = false; }, 3500);
    };
    screen.onclick = () => { haptic(); openScreen(); };
    cap.onclick = () => editAddress(cap);
    return {};
  },
};
