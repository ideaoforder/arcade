// Arcade adapter. bin/build-games puts <script src="/arcade/inject.js" data-online="…"> first in the <head> of every
// online game's installed index.html; the game itself has no arcade code. Without ?session=… in the URL (the lobby
// adds it) this does nothing at all, so the same copy plays solo.
//
// In a session, this device is the host or a guest:
//   host:  the game runs as always. Guests' controllers (and keyboards, and on-screen pads) appear to it as extra
//          gamepads, so they join like anyone on the couch. What it draws goes to guests (data-online="mirror",
//          Phaser games; see Capture), and so does what it plays (every Web Audio sound; see play.js).
//   guest: the game doesn't run. Its Phaser setup draws the host's picture instead (Mirror), and this device's
//          controllers go to the host.
// Networking, sound and the status line are in play.js, loaded once the page is up.
(() => {
  const q = new URLSearchParams(location.search);
  if (!q.get('session')) return;
  const tag = document.currentScript, mode = (tag && tag.dataset.online) || 'mirror';
  const role = q.get('host') === '1' ? 'host' : 'guest';
  const A = window.__arcade = {
    role, mode, game: null, mirror: null, audio: null,
    stats: { snaps: 0, bytes: 0, inputs: 0, sounds: 0 },
    hide: (tag && tag.dataset.hide) || ''
  };
  document.documentElement.classList.add('arcade-' + role);
  if (role === 'guest' && A.hide) {        // the game's own on-screen buttons do nothing on a guest
    const st = document.createElement('style');
    st.textContent = `${A.hide} { display: none !important; }`;
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------- frames (for holding taps)
  let frame = 0;
  const tick = () => { frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);

  // ---------------------------------------------------------------- host: remote players as gamepads
  // A remote pad looks like a standard-mapping Gamepad in a free slot. A press is held for at least two of this
  // page's frames, so a quick tap that arrives between two polls still counts.
  if (role === 'host' && navigator.getGamepads) {
    const real = navigator.getGamepads.bind(navigator), remote = new Map();   // key → { pad, state, until }
    const fire = (type, gamepad) => { const e = new Event(type); e.gamepad = gamepad; dispatchEvent(e); };
    navigator.getGamepads = () => {
      const list = Array.from(real() || []);
      for (const { pad, state, until } of remote.values()) {
        state.b.forEach((down, i) => {                       // pressed now, or pressed recently enough to still count
          const b = pad.buttons[i]; if (!b) return;
          b.pressed = b.touched = !!down || (until[i] || 0) > frame; b.value = b.pressed ? 1 : 0;
        });
        state.a.forEach((v, i) => { pad.axes[i] = v; });
        list[pad.index] = pad;
      }
      for (let i = 0; i < list.length; i++) if (list[i] === undefined) list[i] = null;
      return list;
    };
    // state: { b: [17 booleans, standard mapping], a: [4 axes] }, or null when that controller is gone.
    A.setPad = (key, name, state) => {
      let r = remote.get(key);
      if (!state) { if (r) { remote.delete(key); r.pad.connected = false; fire('gamepaddisconnected', r.pad); } return; }
      if (!r) {
        const used = Array.from(real() || []).map(p => !!(p && p.connected));
        for (const o of remote.values()) used[o.pad.index] = true;
        let index = 0; while (used[index]) index++;
        const pad = { id: `${name} (arcade)`, index, connected: true, mapping: 'standard', timestamp: performance.now(),
          buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })), axes: [0, 0, 0, 0], vibrationActuator: null };
        remote.set(key, r = { pad, state, until: [] });
        fire('gamepadconnected', pad);
      }
      state.b.forEach((down, i) => { if (down) r.until[i] = frame + 2; });   // a tap is seen for at least two frames
      r.state = state; r.pad.timestamp = performance.now();
    };
    A.padKeys = () => [...remote.keys()];
  }

  // ---------------------------------------------------------------- host: everything the page plays
  // Every Web Audio node connected to the speakers is also connected to a stream, which play.js sends to guests.
  if (role === 'host' && window.AudioNode) {
    const connect = AudioNode.prototype.connect, disconnect = AudioNode.prototype.disconnect;
    const tapOf = ctx => {
      if (typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext) return null;
      if (!ctx.__arcadeTap) { ctx.__arcadeTap = ctx.createMediaStreamDestination(); A.audio = ctx.__arcadeTap.stream; A.onAudio && A.onAudio(A.audio); }
      return ctx.__arcadeTap;
    };
    AudioNode.prototype.connect = function (dest, output, input) {
      const r = connect.apply(this, arguments);
      if (dest instanceof AudioDestinationNode) { const t = tapOf(this.context); if (t) connect.call(this, t, output || 0); }
      return r;
    };
    AudioNode.prototype.disconnect = function (dest) {
      const r = disconnect.apply(this, arguments);
      if (dest instanceof AudioDestinationNode && this.context.__arcadeTap) try { disconnect.call(this, this.context.__arcadeTap); } catch (e) {}
      return r;
    };
  }

  // ---------------------------------------------------------------- Phaser
  let P;
  Object.defineProperty(window, 'Phaser', {
    configurable: true,
    get: () => P,
    set: v => {
      P = v;
      Object.defineProperty(window, 'Phaser', { value: v, writable: true, configurable: true, enumerable: true });
      if (mode === 'mirror') hookPhaser(v);
    }
  });

  function hookPhaser(Phaser) {
    const textureUrls = {};               // host: key → URL the game loaded it from
    if (role === 'host') {
      const L = Phaser.Loader.LoaderPlugin.prototype, done = L.fileProcessComplete;
      L.fileProcessComplete = function (file) {
        if ((file.type === 'image' || file.type === 'spritesheet') && typeof file.url === 'string' && !/^blob:|^data:/.test(file.url))
          textureUrls[file.key] = new URL(file.url, location.href).href;
        return done.apply(this, arguments);
      };
      const C = Phaser.Cameras.Scene2D.Camera.prototype;
      A.cameraFx = [];
      for (const fn of ['shake', 'flash', 'fade', 'fadeIn', 'fadeOut']) {
        const orig = C[fn];
        C[fn] = function (...args) {
          const s = this.scene, key = s && s.sys.settings.key;
          if (key && this === s.cameras.main) A.cameraFx.push([key, fn, args.filter(a => typeof a !== 'function' && typeof a !== 'object')]);
          return orig.apply(this, args);
        };
      }
    }
    const { Capture, Mirror } = makeScreen(Phaser, textureUrls);
    const Base = Phaser.Game;
    Phaser.Game = class extends Base {
      constructor(config = {}) {
        // A guest draws the host's game instead of running its own: same size and settings, one scene.
        if (role === 'guest') config = { ...config, scene: [Mirror], physics: undefined };
        super(config);
        A.game = this;
        if (role === 'host') A.capture = new Capture(this);
        else this.events.once('ready', () => { A.mirror = this.scene.getScene('arcade-mirror'); A.onMirror && A.onMirror(A.mirror); });
        A.onGame && A.onGame(this);
      }
    };
  }

  // ---------------------------------------------------------------- the picture: capture (host) and mirror (guest)
  // One JSON snapshot ~30 times a second, changes only:
  //   { n, full?, sc: [[sceneKey, [scrollX, scrollY, zoom, bg], ids?]…], o: { id: {props} }, gone: [ids],
  //     tex: { key: {u: url or data URL, f: {frame: [x, y, w, h]}, m: filter} }, sty: { id: style }, fx: [[scene, fn, args]] }
  function makeScreen(Phaser, textureUrls) {
    const COMMON = [['x', 'x'], ['y', 'y'], ['sx', 'scaleX'], ['sy', 'scaleY'], ['r', 'rotation'], ['a', 'alpha'], ['v', 'visible'],
      ['bm', 'blendMode', (o, v) => o.setBlendMode(v)], ['sfx', 'scrollFactorX'], ['sfy', 'scrollFactorY']];
    const ORIGIN = [['ox', 'originX', (o, v) => o.setOrigin(v, o.originY)], ['oy', 'originY', (o, v) => o.setOrigin(o.originX, v)]];
    const FLIP = [['fx', 'flipX'], ['fy', 'flipY']];
    const TINT = [['ti', 'tintTopLeft', (o, v) => o.setTint(v)], ['tm', 'tintMode', (o, v) => o.setTintMode && o.setTintMode(v)]];
    const TEX = [['k', 'texture.key', null], ['f', 'frame.name', null]];
    const SHAPE = [['fc', 'fillColor', (o, v) => o.setFillStyle(v, o.fillAlpha)], ['fa', 'fillAlpha', (o, v) => o.setFillStyle(o.fillColor, v)],
      ['if', 'isFilled'], ['sc', 'strokeColor'], ['lw', 'lineWidth'], ['sa', 'strokeAlpha'], ['is', 'isStroked']];
    const SIZE = [['w', 'width', (o, v) => o.setSize(v, o.height)], ['h', 'height', (o, v) => o.setSize(o.width, v)]];
    const PROPS = {
      Image: [...COMMON, ...ORIGIN, ...FLIP, ...TINT, ...TEX],
      Sprite: [...COMMON, ...ORIGIN, ...FLIP, ...TINT, ...TEX],
      Text: [...COMMON, ...ORIGIN, ...FLIP, ...TINT, ['st', 'style'], ['tx', 'text', (o, v) => o.setText(v)], ['ls', 'lineSpacing', (o, v) => o.setLineSpacing(v)]],
      Rectangle: [...COMMON, ...ORIGIN, ...SIZE, ...SHAPE],
      Ellipse: [...COMMON, ...ORIGIN, ...SIZE, ...SHAPE],
      Arc: [...COMMON, ...ORIGIN, ...SHAPE, ['ra', 'radius', (o, v) => o.setRadius(v)], ['a0', 'startAngle', (o, v) => o.setStartAngle(v)], ['a1', 'endAngle', (o, v) => o.setEndAngle(v)]],
      Triangle: [...COMMON, ...ORIGIN, ...SHAPE, ['tri', 'geom', (o, v) => o.setTo(...v)]],
      Graphics: [...COMMON, ['cb', 'commandBuffer', (o, v) => { o.commandBuffer = v.slice(); }]],
      TileSprite: [...COMMON, ...ORIGIN, ...FLIP, ...TINT, ...TEX, ...SIZE, ['tpx', 'tilePositionX'], ['tpy', 'tilePositionY'], ['tsx', 'tileScaleX'], ['tsy', 'tileScaleY']],
      Container: [...COMMON]
    };
    // What a fresh copy already has, so new objects needn't send it (origins differ by type, so they always go).
    const DEFAULTS = { x: 0, y: 0, sx: 1, sy: 1, r: 0, a: 1, v: true, bm: 0, sfx: 1, sfy: 1, fx: false, fy: false, ti: 16777215, tm: 0,
      ls: 0, tpx: 0, tpy: 0, tsx: 1, tsy: 1, if: true, is: false, sa: 1, lw: 1, sc: 16777215, fa: 1 };
    const SMOOTH = ['x', 'y', 'r', 'a'];
    const round = v => Math.round(v * 100) / 100;
    const read = (o, prop) => {
      if (prop === 'texture.key') return o.texture ? o.texture.key : null;
      if (prop === 'frame.name') return o.frame ? o.frame.name : null;
      if (prop === 'style') return o.style.toJSON();
      if (prop === 'geom') return [o.geom.x1, o.geom.y1, o.geom.x2, o.geom.y2, o.geom.x3, o.geom.y3];
      const v = o[prop];
      return typeof v === 'number' ? round(v) : v;
    };
    const same = (a, b) => a === b || (typeof a === 'object' && a !== null && JSON.stringify(a) === JSON.stringify(b));

    class Capture {
      constructor(game) {
        this.game = game; this.ids = new WeakMap(); this.next = 1; this.seq = 0;
        this.sent = new Map(); this.order = {}; this.texSent = new Set(); this.styles = new Map(); this.texCache = {};
      }
      id(o) { let i = this.ids.get(o); if (!i) { i = this.next++; this.ids.set(o, i); } return i; }
      // full: everything again (a safety net every few seconds); textures too only when someone new needs them.
      reset(textures) { this.sent.clear(); this.order = {}; this.styles.clear(); if (textures) this.texSent.clear(); }
      styleId(style, out) {
        const json = JSON.stringify(style);
        let id = this.styles.get(json);
        if (!id) {
          id = this.styles.size + 1; this.styles.set(json, id);
          if (!this.base) { const s = this.game.scene.getScenes(true)[0], t = s.add.text(0, 0, ''); this.base = t.style.toJSON(); t.destroy(); }
          const diff = {};
          for (const k in style) if (JSON.stringify(style[k]) !== JSON.stringify(this.base[k])) diff[k] = style[k];
          (out.sty || (out.sty = {}))[id] = diff;
        }
        return id;
      }
      // How a guest gets a texture: the URL it was loaded from, or (made in the browser) a picture of it; its frames.
      texture(key) {
        if (this.texCache[key]) return this.texCache[key];
        const t = this.game.textures.get(key); if (!t || key === '__MISSING') return null;
        let u = textureUrls[key];
        if (!u) {
          const src = t.getSourceImage(); if (!src || !src.width) return null;
          const cv = document.createElement('canvas'); cv.width = src.width; cv.height = src.height;
          cv.getContext('2d').drawImage(src, 0, 0); u = cv.toDataURL('image/png');
        }
        const f = {};
        for (const name in t.frames) if (name !== '__BASE') { const fr = t.frames[name]; f[name] = [fr.cutX, fr.cutY, fr.cutWidth, fr.cutHeight]; }
        return (this.texCache[key] = { u, f, m: t.source[0] && t.source[0].scaleMode });
      }
      capture(full = false, textures = false) {
        if (full) this.reset(textures);
        const out = { n: ++this.seq, sc: [], o: {} }, seen = new Set(), tex = {};
        if (full) out.full = 1;
        const walk = (list, parent) => {
          const ids = [];
          for (const o of list) {
            const P = PROPS[o.type]; if (!P) continue;
            const id = this.id(o); ids.push(id); seen.add(id);
            const last = this.sent.get(id), now = last ? { ...last } : {}, rec = {};
            let changed = false;
            if (!last) { rec.t = o.type; if (parent) rec.p = parent; changed = true; }
            for (const [k, prop] of P) {
              const v = k === 'st' ? this.styleId(read(o, prop), out) : read(o, prop);
              if (last ? !same(v, last[k]) : DEFAULTS[k] !== v) { rec[k] = v; changed = true; }
              now[k] = v;
            }
            if (rec.k && !this.texSent.has(rec.k)) { const d = this.texture(rec.k); if (d) { tex[rec.k] = d; this.texSent.add(rec.k); } }
            if (o.type === 'Container') {
              const kids = walk(o.list, id), s = kids.join();
              if (!last || last.ch !== s) { rec.ch = kids; changed = true; }
              now.ch = s;
            }
            if (changed) { out.o[id] = rec; this.sent.set(id, now); }
          }
          return ids;
        };
        // Every scene that's drawn, in draw order: paused ones too (a pause menu shows over the game).
        for (const s of this.game.scene.scenes) {
          if (!s.sys.isVisible() || !(s.sys.isActive() || s.sys.isPaused())) continue;
          s.children.depthSort();
          const key = s.sys.settings.key, ids = walk(s.children.list, 0), cam = s.cameras.main;
          const entry = [key, [round(cam.scrollX), round(cam.scrollY), cam.zoom, cam.backgroundColor.alpha ? cam.backgroundColor.color : null]];
          const ord = ids.join();
          if (this.order[key] !== ord) { entry.push(ids); this.order[key] = ord; }
          out.sc.push(entry);
        }
        const gone = [];
        for (const id of this.sent.keys()) if (!seen.has(id)) { gone.push(id); this.sent.delete(id); }
        if (gone.length) out.gone = gone;
        if (Object.keys(tex).length) out.tex = tex;
        if (A.cameraFx && A.cameraFx.length) out.fx = A.cameraFx.splice(0);
        return out;
      }
    }

    // ----- guest
    class Layer extends Phaser.Scene {}            // one per host scene, so each has its own camera, as on the host
    const make = {
      Image: s => s.add.image(0, 0, '__DEFAULT'), Sprite: s => s.add.image(0, 0, '__DEFAULT'),
      Text: s => s.add.text(0, 0, ''),
      Rectangle: (s, r) => s.add.rectangle(0, 0, r.w || 1, r.h || 1), Ellipse: (s, r) => s.add.ellipse(0, 0, r.w || 1, r.h || 1),
      Arc: (s, r) => s.add.circle(0, 0, r.ra || 1), Triangle: (s, r) => s.add.triangle(0, 0, ...(r.tri || [0, 0, 0, 0, 0, 0])),
      Graphics: s => s.add.graphics(), TileSprite: (s, r) => s.add.tileSprite(0, 0, r.w || 1, r.h || 1, '__DEFAULT'),
      Container: s => s.add.container(0, 0)
    };

    class Mirror extends Phaser.Scene {
      constructor() {
        super('arcade-mirror');
        this.byId = new Map(); this.queue = []; this.interval = 33; this.lastAt = 0;
        this.waiting = new Map(); this.loading = new Set(); this.styles = {}; this.keys = [];
      }
      create() { this.cameras.main.setVisible(false); }
      layer(key) { const L = this.scene.get('arcade-' + key); return L && L.sys.isActive() ? L : null; }

      // Changes build on each other, so none may be skipped; and nothing means anything before a whole picture.
      receive(snap) {
        if (!snap.full && !this.synced) return;
        if (snap.full) { this.queue.length = 0; this.synced = true; }
        this.queue.push(snap);
        this.flush();
      }
      flush() {
        while (this.queue.length) {
          const snap = this.queue[0];
          let ready = true;
          for (const [key] of snap.sc) {                       // a layer per host scene, made when first needed
            if (!this.scene.get('arcade-' + key)) { this.scene.add('arcade-' + key, new Layer('arcade-' + key), true); this.keys.push(key); }
            if (!this.layer(key)) ready = false;
          }
          if (!ready) return;                                  // added scenes start next frame; update() tries again
          this.apply(this.queue.shift());
        }
      }

      apply(snap) {
        const now = performance.now();
        if (this.lastAt) this.interval = Math.min(100, Math.max(16, this.interval * 0.8 + (now - this.lastAt) * 0.2));
        this.lastAt = now;
        if (snap.full) this.clear();
        if (snap.tex) this.loadTextures(snap.tex);
        if (snap.sty) Object.assign(this.styles, snap.sty);
        const sceneOf = new Map();
        for (const [key, cam, ids] of snap.sc) {
          const L = this.layer(key);
          if (ids) for (const id of ids) sceneOf.set(id, L);
          const c = L.cameras.main;
          L.camFrom = L.camTarget ? [c.scrollX, c.scrollY] : cam;
          L.camTarget = cam;
        }
        let todo = Object.keys(snap.o).map(Number).filter(id => !this.byId.has(id)), progress = true;
        while (todo.length && progress) {                      // a container before its children
          progress = false;
          todo = todo.filter(id => {
            const r = snap.o[id], parent = r.p ? this.byId.get(r.p) : null, L = r.p ? parent && parent.scene : sceneOf.get(id);
            if (!L || !make[r.t]) return !!r.p && !parent;
            const o = make[r.t](L, r); o.__t = r.t; o.__smooth = {}; o.__v = true;
            this.byId.set(id, o); progress = true; return false;
          });
        }
        for (const id in snap.o) { const o = this.byId.get(+id); if (o) this.set(o, snap.o[id]); }
        for (const id of snap.gone || []) { const o = this.byId.get(id); if (o) { o.destroy(); this.byId.delete(id); } }
        for (const id in snap.o) {
          const ch = snap.o[id].ch, c = this.byId.get(+id);
          if (!ch || !c) continue;
          c.removeAll(false);
          for (const k of ch) { const o = this.byId.get(k); if (o) c.add(o); }
        }
        for (const [, , ids] of snap.sc) if (ids) ids.forEach((id, i) => { const o = this.byId.get(id); if (o && !o.parentContainer) o.setDepth(i); });
        for (const key of this.keys) { const L = this.layer(key); if (L) L.cameras.main.setVisible(snap.sc.some(e => e[0] === key)); }
        snap.sc.forEach(([key]) => this.scene.bringToTop('arcade-' + key));
        for (const [key, fn, args] of snap.fx || []) { const L = this.layer(key), c = L && L.cameras.main; if (c && c[fn]) c[fn](...args); }
      }

      set(o, r) {
        if ('k' in r || 'f' in r) this.setTexture(o, 'k' in r ? r.k : o.__k, 'f' in r ? r.f : o.__f);
        for (const [k, prop, setter] of PROPS[o.__t]) {
          if (!(k in r) || k === 'k' || k === 'f') continue;
          const v = r[k];
          if (k === 'v') { o.__v = v; o.setVisible(v && !o.__waiting); continue; }
          if (k === 'st') { o.setStyle(this.styles[v] || {}); continue; }
          if (SMOOTH.includes(k) && o.__seen) {                // glide from where it is now
            const cur = o[prop];
            if (k !== 'a' && Math.abs(v - cur) > 160) { o[prop] = v; delete o.__smooth[k]; }   // a jump, not a move
            else o.__smooth[k] = [cur, v, prop, performance.now()];
            continue;
          }
          if (setter) setter(o, v); else o[prop] = v;
        }
        o.__seen = true;
      }

      setTexture(o, key, frame) {
        o.__k = key; o.__f = frame;
        if (!key) return;
        if (!this.textures.exists(key) || this.loading.has(key)) {   // arrives with loadTextures; hidden till then
          o.__waiting = true; o.setVisible(false);
          if (!this.waiting.has(key)) this.waiting.set(key, new Set());
          this.waiting.get(key).add(o);
          return;
        }
        if (o.texture.key === key) { if (frame != null && o.frame.name != frame) o.setFrame(frame); }
        else o.setTexture(key, frame == null ? undefined : frame);
        if (o.__waiting) { o.__waiting = false; o.setVisible(o.__v); }
      }

      loadTextures(tex) {
        let any = false;
        for (const key in tex) {
          if (this.textures.exists(key) || this.loading.has(key)) continue;
          this.load.image(key, tex[key].u); this.loading.add(key); any = true;
        }
        if (!any) return;
        this.load.once('complete', () => {
          for (const key in tex) {
            if (!this.loading.has(key) || !this.textures.exists(key)) continue;
            const t = this.textures.get(key), d = tex[key];
            for (const name in d.f) { const [x, y, w, h] = d.f[name]; t.add(isNaN(name) ? name : +name, 0, x, y, w, h); }
            if (d.m != null) t.setFilter(d.m);
            this.loading.delete(key);
            for (const o of this.waiting.get(key) || []) if (o.active) this.setTexture(o, key, o.__f);
            this.waiting.delete(key);
          }
        });
        this.load.start();
      }

      clear() { for (const o of this.byId.values()) o.destroy(); this.byId.clear(); this.waiting.clear(); }

      update() {
        if (this.queue.length) this.flush();
        const now = performance.now(), t = Math.min(1, (now - this.lastAt) / this.interval);
        for (const o of this.byId.values()) {
          for (const k in o.__smooth) {
            const [a, b, prop, t0] = o.__smooth[k], u = Math.min(1, (now - t0) / this.interval);
            o[prop] = a + (b - a) * u;
            if (u >= 1) delete o.__smooth[k];
          }
        }
        for (const key of this.keys) {
          const L = this.layer(key); if (!L || !L.camTarget) continue;
          const to = L.camTarget, from = L.camFrom, c = L.cameras.main;
          const lerp = i => Math.abs(to[i] - from[i]) > 200 ? to[i] : from[i] + (to[i] - from[i]) * t;
          c.setScroll(lerp(0), lerp(1)); c.setZoom(to[2]);
          if (to[3] != null) c.setBackgroundColor(to[3]);
        }
      }
    }
    return { Capture, Mirror };
  }

  // Networking, sound and the status line.
  addEventListener('DOMContentLoaded', () => import('/arcade/play.js').catch(e => console.error('arcade:', e)));
})();
