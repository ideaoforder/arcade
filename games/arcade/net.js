// Arcade network client: the only code a game needs to play online. Served at /arcade/net.js.
//
//   import { arcade, sessionFromUrl } from "/arcade/net.js";
//   const me = await arcade();                       // signs in to Nakama as your invitee
//   const s = await me.join(sessionFromUrl());       // ?session=<id>&seats=2[&host=1], set by the lobby
//   s.isHost; s.players; s.state                     // see SESSION below
//   s.on("data", ({ op, from, data }) => …)          // game messages (op 1–99); `from` is a player
//   s.on("state", (state) => …)                      // settings / players / host away changed
//   s.on("ended", (reason) => …)
//   s.send(op, payload)                              // object → JSON, string or Uint8Array as-is
//   s.start(); s.lobby(); s.settings({ drop_in: false }); s.end(); s.leave()   // host only (but leave)
//
// Guests' messages go to the host; the host's go to every guest (the server enforces it).
// The socket reconnects and rejoins by itself (iPad switching apps, Wi-Fi blips).

import { Client } from "./nakama-js.js";

const SERVER_KEY = "family-games"; // NAKAMA_SERVER_KEY; not a secret, it ships in every game
export const OP = { SESSION: 100, SETTINGS: 101, START: 102, LOBBY: 103, END: 104, ENDED: 105 };

const https = location.protocol === "https:";
const port = location.port || (https ? "443" : "80");
const enc = new TextEncoder(), dec = new TextDecoder();

// The session the lobby sent us to, from the page's URL, or null when playing on your own.
export function sessionFromUrl(search = location.search) {
  const q = new URLSearchParams(search);
  const id = q.get("session");
  if (!id) return null;
  return { id, host: q.get("host") === "1", seats: Math.max(1, parseInt(q.get("seats") || "1", 10) || 1) };
}

// Who you are here (your invitee name), or null without an invite cookie.
export async function whoami() {
  const r = await fetch("/gate/me", { cache: "no-store" });
  return r.ok ? (await r.json()).name : null;
}

class Emitter {
  #handlers = {};
  on(event, fn) { (this.#handlers[event] ||= []).push(fn); return () => this.off(event, fn); }
  off(event, fn) { this.#handlers[event] = (this.#handlers[event] || []).filter((f) => f !== fn); }
  emit(event, ...args) { for (const fn of this.#handlers[event] || []) { try { fn(...args); } catch (e) { console.error(e); } } }
}

// Signs in (token from the gatekeeper → Nakama) and returns your connection to the arcade.
export async function arcade() {
  const client = new Client(SERVER_KEY, location.hostname, port, https);
  const r = await fetch("/gate/token", { cache: "no-store" });
  if (!r.ok) throw new Error("Open your invite link on this device first.");
  const { name, token } = await r.json();
  const session = await client.authenticateCustom(token, true);
  return new Arcade(client, session, name);
}

class Arcade {
  constructor(client, session, name) {
    this.client = client;
    this.session = session;
    this.name = name;
    this.userId = session.user_id;
  }

  async #rpc(id, body) {
    if (this.session.isexpired(Date.now() / 1000 + 60)) await this.#refresh();
    return (await this.client.rpc(this.session, id, body)).payload;
  }

  async #refresh() {
    try { this.session = await this.client.sessionRefresh(this.session); }
    catch { this.session = (await arcade()).session; } // refresh token gone: sign in again
  }

  // Sessions you can see for a game: [{ match_id, name, host, seats, seats_used, started, drop_in,
  // invite_only, invited_me, mine, can_join }]
  async list(game) { return (await this.#rpc("session_list", { game })).sessions; }

  // Creates a session you host: { game, name?, invite_only?, invited?: [names], drop_in?, seats }.
  async create(opts) { return (await this.#rpc("session_create", opts)).match_id; }

  // Joins a session (yours or someone's) with this device's player count.
  async join({ id, seats = 1 }) {
    const s = new Session(this, id, seats);
    await s.connect();
    return s;
  }

  async socket() {
    if (this.session.isexpired(Date.now() / 1000 + 60)) await this.#refresh();
    const socket = this.client.createSocket(https, false);
    await socket.connect(this.session, true);
    return socket;
  }
}

// SESSION state (s.state): { game, name, host, invite_only, invited, drop_in, seats, seats_used,
// started, host_away, players: [{ session_id, user_id, name, seats, host }] }
class Session extends Emitter {
  constructor(arcade, matchId, seats) {
    super();
    this.arcade = arcade;
    this.matchId = matchId;
    this.seats = seats;
    this.state = null;
    this.ended = null;
    this.me = null;          // this device's session_id in the match
    this.connected = false;
    this.#onVisible = () => { if (document.visibilityState === "visible" && !this.connected && !this.ended) this.#reconnect(); };
  }

  #socket = null;
  #closing = false;
  #retry = 0;
  #onVisible;

  get isHost() { return !!this.state && this.state.host === this.arcade.name; }
  get players() { return this.state ? this.state.players : []; }
  player(sessionId) { return this.players.find((p) => p.session_id === sessionId) || null; }

  async connect() {
    const socket = await this.arcade.socket();
    socket.onmatchdata = (m) => this.#receive(m);
    socket.ondisconnect = () => {
      this.connected = false;
      if (this.#closing || this.ended) return;          // we left, or the session is over: nothing to reconnect to
      this.emit("disconnected");
      this.#reconnect();
    };
    const match = await socket.joinMatch(this.matchId, undefined, { seats: String(this.seats) });
    this.#socket = socket;
    this.me = match.self.session_id;
    this.connected = true;
    this.#retry = 0;
    document.addEventListener("visibilitychange", this.#onVisible);
    this.emit("connected");
  }

  async #reconnect() {
    if (this.#reconnecting) return;
    this.#reconnecting = true;
    while (!this.connected && !this.ended && !this.#closing) {
      const wait = Math.min(5000, 500 * 2 ** this.#retry++);
      await new Promise((r) => setTimeout(r, wait));
      try { await this.connect(); }
      catch (e) {
        const msg = String(e && (e.message || e));
        if (/ended|not found|invite only|in progress|no seats/i.test(msg)) { this.#finish(msg); break; }
      }
    }
    this.#reconnecting = false;
  }
  #reconnecting = false;

  #receive(m) {
    const op = m.op_code;
    if (op === OP.SESSION) {
      this.state = JSON.parse(text(m.data));
      this.emit("state", this.state);
    } else if (op === OP.ENDED) {
      this.#finish(JSON.parse(text(m.data)).reason);
    } else if (op < OP.SESSION) {
      // Senders by session_id: Nakama's relayed `username` is unreliable (see arcade.js).
      const from = this.player(m.presence && m.presence.session_id) || { session_id: m.presence && m.presence.session_id };
      this.emit("data", { op, from, data: m.data, text: () => text(m.data), json: () => JSON.parse(text(m.data)) });
    }
  }

  #finish(reason) {
    if (this.ended) return;
    this.ended = reason || "ended";
    this.connected = false;
    document.removeEventListener("visibilitychange", this.#onVisible);
    try { this.#socket && this.#socket.disconnect(false); } catch {}
    this.emit("ended", this.ended);
  }

  // Game messages: op 1–99. Objects go as JSON; strings as UTF-8 (nakama-js would btoa() them, which throws on
  // anything beyond Latin-1, like "·" or "♥"); Uint8Arrays as they are.
  send(op, payload) {
    if (!this.connected || op < 1 || op >= OP.SESSION) return false;
    const data = payload instanceof Uint8Array ? payload : enc.encode(typeof payload === "string" ? payload : JSON.stringify(payload));
    this.#socket.sendMatchState(this.matchId, op, data).catch((e) => console.warn("arcade: send failed", e));
    return true;
  }

  #control(op, body) {
    if (!this.connected) return;
    this.#socket.sendMatchState(this.matchId, op, enc.encode(JSON.stringify(body || {}))).catch((e) => console.warn("arcade: send failed", e));
  }
  settings(changes) { this.#control(OP.SETTINGS, changes); }
  start() { this.#control(OP.START); }
  lobby() { this.#control(OP.LOBBY); }
  end() { this.#control(OP.END); }

  async leave() {
    this.#closing = true;
    document.removeEventListener("visibilitychange", this.#onVisible);
    try { await this.#socket.leaveMatch(this.matchId); } catch {}
    try { this.#socket.disconnect(false); } catch {}
    this.connected = false;
  }
}

function text(data) {
  return typeof data === "string" ? data : dec.decode(data);
}

