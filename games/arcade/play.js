// Arcade play client: networking, sound and the status line for a game page in a session. Loaded by inject.js,
// which does the in-page work (gamepads, picture, audio tap) before the game starts.
//
// Messages (the server relays guest → host and host → every guest):
//   1 INPUT  guest → host  { padId: { b: [17 buttons], a: [4 axes] } }: this device's controllers, when they change
//   2 SCREEN host → guest  a snapshot (inject.js, Capture)        3 PART: a long one, in pieces
//   4 HELLO  guest → host  "my mirror is up: send everything"     5 RTC: WebRTC setup for sound ({ to?, sdp | ice })
import { arcade, sessionFromUrl } from './net.js';

const A = window.__arcade;
const GAME = location.pathname.split('/').filter(Boolean)[0];
const OP = { INPUT: 1, SCREEN: 2, PART: 3, HELLO: 4, RTC: 5 };
const SNAP_MS = 33, KEYFRAME_EVERY = 150, PART = 40000;

const bar = statusBar();
let session;
try {
  const me = await arcade();
  bar.say('Connecting…');
  session = await me.join(sessionFromUrl());
} catch (e) {
  console.error(e);
  bar.fail(A.role === 'guest' ? `Couldn't join: ${e.message || e}` : `Playing offline: ${e.message || e}`);
  throw e;
}
A.session = session;
session.on('state', st => bar.show(st));
session.on('disconnected', () => bar.say('Reconnecting…'));
session.on('ended', reason => bar.ended(reason));
if (session.state) bar.show(session.state);
const ice = await fetch('/arcade/ice.json', { cache: 'no-store' }).then(r => (r.ok ? r.json() : [])).catch(() => []);
const whenReady = (prop, hook) => new Promise(ok => (A[prop] ? ok(A[prop]) : (A[hook] = ok)));

if (A.role === 'host') host(await whenReady('game', 'onGame'));
else guest();

// ---------------------------------------------------------------- host
function host(game) {
  let guests = new Map(), full = true, textures = true, lastSnap = 0;   // guests: session_id → name
  const peers = new Map();                                                // session_id → RTCPeerConnection

  session.on('connected', () => { full = textures = true; });
  const onState = st => {
    const now = new Map(st.players.filter(p => !p.host).map(p => [p.session_id, p.name]));
    for (const [id] of now) if (!guests.has(id)) full = textures = true;
    for (const [id] of guests) if (!now.has(id)) {                       // gone: their controllers unplug
      for (const key of A.padKeys ? A.padKeys() : []) if (key.startsWith(id + ':')) A.setPad(key);
      peers.get(id)?.close(); peers.delete(id);
    }
    guests = now;
  };
  session.on('state', onState);
  if (session.state) onState(session.state);

  session.on('data', ({ op, from, json }) => {
    const id = from.session_id;
    if (op === OP.INPUT && A.setPad) {
      const pads = json(), name = guests.get(id) || from.name || 'guest';
      A.stats.inputs++;
      for (const key of A.padKeys()) if (key.startsWith(id + ':') && !(key.slice(id.length + 1) in pads)) A.setPad(key);
      for (const pid in pads) A.setPad(`${id}:${pid}`, name, pads[pid]);
    } else if (op === OP.HELLO) {
      full = textures = true;
      peer(id);
    } else if (op === OP.RTC) {
      const pc = peers.get(id), m = json();
      if (!pc) return;
      if (m.sdp) pc.setRemoteDescription(m.sdp).catch(console.warn);
      if (m.ice) pc.addIceCandidate(m.ice).catch(() => {});
    }
  });

  // Sound: one WebRTC connection per guest carrying the page's audio (inject.js taps it). The host always offers.
  function peer(id) {
    if (peers.has(id) || !window.RTCPeerConnection) return;
    const pc = new RTCPeerConnection({ iceServers: ice });
    peers.set(id, pc);
    pc.onicecandidate = e => e.candidate && session.send(OP.RTC, { to: id, ice: e.candidate });
    pc.onnegotiationneeded = async () => {
      await pc.setLocalDescription(await pc.createOffer());
      session.send(OP.RTC, { to: id, sdp: pc.localDescription });
    };
    if (A.audio) for (const t of A.audio.getAudioTracks()) pc.addTrack(t, A.audio);
  }
  A.onAudio = stream => { for (const pc of peers.values()) for (const t of stream.getAudioTracks()) pc.addTrack(t, stream); };

  // After each drawn frame, at most every SNAP_MS: the picture is always a finished frame.
  if (A.mode !== 'mirror' || !A.capture) return;
  game.events.on('postrender', () => {
    const now = performance.now();
    if (now - lastSnap < SNAP_MS - 4 || !session.connected) return;
    lastSnap = now;
    if (!guests.size) { full = true; return; }
    const snap = A.capture.capture(full || A.capture.seq % KEYFRAME_EVERY === 0, textures);
    full = textures = false;
    const text = JSON.stringify(snap);
    A.stats.snaps++; A.stats.bytes += text.length;
    if (text.length <= PART) session.send(OP.SCREEN, text);
    else for (let i = 0, n = Math.ceil(text.length / PART); i < n; i++) session.send(OP.PART, `${snap.n}|${i}|${n}|` + text.slice(i * PART, (i + 1) * PART));
  });
}

// ---------------------------------------------------------------- guest
function guest() {
  let parts = null, greeted = false, pc = null;
  const screen = snap => { A.stats.snaps++; if (A.mirror) A.mirror.receive(snap); };

  session.on('connected', () => { greeted = false; if (A.mirror) A.mirror.synced = false; });
  session.on('data', ({ op, text, json }) => {
    if (op === OP.SCREEN) return screen(json());
    if (op === OP.PART) {
      const t = text(), [seq, i, n] = t.split('|', 3), body = t.slice(seq.length + i.length + n.length + 3);
      if (!parts || parts.seq !== seq) parts = { seq, got: [], left: +n };
      if (parts.got[+i] === undefined) { parts.got[+i] = body; parts.left--; }
      if (!parts.left) { const whole = parts.got.join(''); parts = null; screen(JSON.parse(whole)); }
      return;
    }
    if (op === OP.RTC) {
      const m = json();
      if (m.to !== session.me) return;
      if (!pc) pc = A.peer = listen();
      if (m.sdp) pc.setRemoteDescription(m.sdp).then(async () => {
        await pc.setLocalDescription(await pc.createAnswer());
        session.send(OP.RTC, { sdp: pc.localDescription });
      }).catch(console.warn);
      if (m.ice) pc.addIceCandidate(m.ice).catch(() => {});
    }
  });

  function listen() {
    const p = new RTCPeerConnection({ iceServers: ice });
    p.onicecandidate = e => e.candidate && session.send(OP.RTC, { ice: e.candidate });
    p.ontrack = e => {
      const el = A.sound || (A.sound = Object.assign(document.createElement('audio'), { autoplay: true, playsInline: true }));
      if (!el.isConnected) document.body.appendChild(el);
      el.srcObject = e.streams[0] || new MediaStream([e.track]);
      el.play().catch(() => bar.needsTap(() => el.play()));       // browsers want a tap before sound
    };
    return p;
  }

  // This device's controllers as standard gamepads, every frame; sent when something changed (and now and then).
  const keys = new Set();
  addEventListener('keydown', e => keys.add(e.code));
  addEventListener('keyup', e => keys.delete(e.code));
  addEventListener('blur', () => keys.clear());
  const KEYS = {          // keyboard → standard gamepad buttons
    12: ['ArrowUp', 'KeyW'], 13: ['ArrowDown', 'KeyS'], 14: ['ArrowLeft', 'KeyA'], 15: ['ArrowRight', 'KeyD'],
    0: ['Space', 'KeyK'], 1: ['KeyG', 'KeyL'], 2: ['KeyF', 'KeyJ'], 3: ['KeyH', 'KeyI'],
    4: ['KeyQ'], 5: ['KeyE'], 8: ['ShiftLeft', 'ShiftRight', 'Tab'], 9: ['Enter', 'Escape']
  };
  let keyboardUsed = false;
  const touch = touchPad();
  let last = '', lastAt = 0;
  const loop = () => {
    requestAnimationFrame(loop);
    if (!session.connected) return;
    if (!greeted && A.mirror) { greeted = true; session.send(OP.HELLO, {}); }
    const pads = {};
    for (const p of navigator.getGamepads ? navigator.getGamepads() : []) {
      if (!p || !p.connected) continue;
      pads['pad' + p.index] = { b: Array.from({ length: 17 }, (_, i) => !!(p.buttons[i] && p.buttons[i].pressed)), a: [0, 1, 2, 3].map(i => Math.round((p.axes[i] || 0) * 100) / 100) };
    }
    touch.show(!Object.keys(pads).length);
    if (keys.size) keyboardUsed = true;
    if (keyboardUsed) pads.keys = { b: Array.from({ length: 17 }, (_, i) => (KEYS[i] || []).some(k => keys.has(k))), a: [0, 0, 0, 0] };
    if (touch.used) pads.touch = touch.state();
    const t = JSON.stringify(pads), now = performance.now();
    if (t === last && now - lastAt < 250) return;
    last = t; lastAt = now;
    session.send(OP.INPUT, t);
  };
  requestAnimationFrame(loop);
}

// An on-screen gamepad for guests on a touch screen with no controller: d-pad left, four buttons right, start.
function touchPad() {
  const can = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const down = new Set();
  let el = null, used = false;
  const build = () => {
    el = document.createElement('div');
    el.id = 'arcade-touch';
    const btn = (i, label, css) => `<div data-b="${i}" style="${css}">${label}</div>`;
    el.innerHTML =
      btn(12, '▲', 'left:13vmin;bottom:25vmin') + btn(13, '▼', 'left:13vmin;bottom:3vmin') +
      btn(14, '◀', 'left:2vmin;bottom:14vmin') + btn(15, '▶', 'left:24vmin;bottom:14vmin') +
      btn(0, 'A', 'right:13vmin;bottom:3vmin') + btn(1, 'B', 'right:2vmin;bottom:14vmin') +
      btn(2, 'X', 'right:24vmin;bottom:14vmin') + btn(3, 'Y', 'right:13vmin;bottom:25vmin') +
      btn(9, '☰', 'right:2vmin;top:2vmin;width:9vmin;height:9vmin;font-size:4vmin');
    el.querySelectorAll('[data-b]').forEach(b => {
      const set = on => e => { e.preventDefault(); used = true; on ? down.add(+b.dataset.b) : down.delete(+b.dataset.b); b.classList.toggle('down', on); };
      b.addEventListener('pointerdown', set(true));
      for (const n of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(n, set(false));
    });
    document.body.appendChild(el);
  };
  return {
    show(on) { if (!can) return; if (on && !el) build(); if (el) el.style.display = on ? '' : 'none'; if (!on) down.clear(); },
    get used() { return used; },
    state: () => ({ b: Array.from({ length: 17 }, (_, i) => down.has(i)), a: [0, 0, 0, 0] })
  };
}

// ---------------------------------------------------------------- the status line
function statusBar() {
  const css = document.createElement('style');
  css.textContent = `
    #arcade-bar { position: fixed; bottom: 8px; left: 50%; transform: translateX(-50%); z-index: 2147483000; display: flex; gap: 8px;
      align-items: center; padding: 4px 6px 4px 12px; border-radius: 18px; background: rgba(20,16,36,.78); color: #fff;
      font: 600 13px system-ui, sans-serif; white-space: nowrap; }
    #arcade-bar button { font: inherit; border: 0; border-radius: 14px; padding: 5px 12px; background: rgba(255,255,255,.2); color: #fff; cursor: pointer; }
    #arcade-bar.over { background: #8a2d3b; }
    #arcade-touch { position: fixed; inset: 0; pointer-events: none; z-index: 2147482000; }
    #arcade-touch div { position: absolute; width: 11vmin; height: 11vmin; border-radius: 50%; display: flex; align-items: center;
      justify-content: center; background: rgba(255,255,255,.16); border: 2px solid rgba(255,255,255,.45); color: #fff;
      font: 700 5vmin system-ui, sans-serif; pointer-events: auto; touch-action: none; user-select: none; -webkit-user-select: none; }
    #arcade-touch div.down { background: rgba(255,255,255,.45); }`;
  document.head.appendChild(css);
  const el = document.createElement('div');
  el.id = 'arcade-bar';
  el.innerHTML = '<span></span><button type="button" hidden></button><button type="button" hidden></button>';
  document.body.appendChild(el);
  const [text, extra, btn] = [el.querySelector('span'), ...el.querySelectorAll('button')];
  const lobby = `/arcade/lobby.html?game=${GAME}`;
  let over = false;
  return {
    say(t) { if (!over) text.textContent = t; },
    fail(t) { text.textContent = t; btn.textContent = 'Lobby'; btn.hidden = false; btn.onclick = () => (location.href = lobby); },
    show(st) {
      if (over) return;
      const s = session, others = [...new Set(st.players.filter(p => p.name !== s.arcade.name && !p.host).map(p => p.name))];
      const withWhom = others.length ? ` · with ${others.join(', ')}` : '';
      if (st.host_away) text.textContent = `Waiting for ${st.host}…`;
      else if (s.isHost) text.textContent = 'Hosting' + (withWhom || ' · waiting for players');
      else text.textContent = `${st.host}'s game` + withWhom;
      // Drop-in off: the host says when the game starts (the arcade can't tell); after that nobody new joins.
      extra.hidden = !(s.isHost && !st.drop_in);
      extra.textContent = st.started ? 'Reopen' : 'Start';
      extra.onclick = () => (st.started ? s.lobby() : s.start());
      btn.hidden = false;
      btn.textContent = s.isHost ? 'End' : 'Leave';
      btn.onclick = async () => {
        if (s.isHost) { if (!confirm('End the game for everyone?')) return; s.end(); } else await s.leave();
        location.href = lobby;
      };
    },
    needsTap(play) {
      extra.hidden = false; extra.textContent = '🔈 Sound';
      extra.onclick = () => { play(); extra.hidden = true; };
    },
    ended(reason) {
      over = true; el.classList.add('over');
      text.textContent = `Game over: ${reason}`;
      extra.hidden = true; btn.hidden = false; btn.textContent = 'Lobby'; btn.onclick = () => (location.href = lobby);
    }
  };
}
