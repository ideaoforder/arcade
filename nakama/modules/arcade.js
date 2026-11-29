// Arcade server module (Nakama JS runtime). Loaded from nakama/modules/ at startup;
// Nakama's JS runtime loads exactly one file (runtime.js_entrypoint), so it's all here.
//
//   1. Identity: sign-in only as an arcade invitee.
//   2. Sessions: hosted game sessions with settings the server enforces (below).
//
// 1. Identity: players sign in to Nakama only as their arcade invitee. The game fetches
// /gate/token (gatekeeper, needs the invite cookie) and passes it to
// authenticateCustom(token, true). This hook checks the gatekeeper's signature and
// expiry, then signs them in as custom id "arcade:<name>" with username <name>.
// Every other sign-in method is turned off.
//
// Token: v1.<name>.<expires unix>.<hex HMAC-SHA256(GATE_SECRET, "nakama\n<name>\n<expires>")>

var NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
var UNAUTHENTICATED = 16;

function reject(message) {
  throw { message: message, code: UNAUTHENTICATED };
}

function toHex(buf) {
  var bytes = new Uint8Array(buf);
  var out = "";
  for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
  return out;
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function verifyGateToken(nk, secret, token) {
  var parts = String(token || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") reject("not an arcade token");
  var name = parts[1], expires = parts[2], sig = parts[3];
  if (!NAME.test(name) || !/^[0-9]+$/.test(expires)) reject("malformed arcade token");
  if (parseInt(expires, 10) < Math.floor(Date.now() / 1000)) reject("arcade token expired");
  var expected = toHex(nk.hmacSha256Hash("nakama\n" + name + "\n" + expires, secret));
  if (!sameString(sig, expected)) reject("bad arcade token");
  return name;
}

var beforeAuthenticateCustom = function (ctx, logger, nk, req) {
  var secret = ctx.env["GATE_SECRET"];
  if (!secret) {
    logger.error("GATE_SECRET is not set for the Nakama runtime; refusing all sign-ins");
    reject("server misconfigured");
  }
  var name = verifyGateToken(nk, secret, req.account && req.account.id);
  req.account.id = "arcade:" + name;
  req.username = name;
  req.create = true;
  return req;
};

var denySignIn = function () {
  reject("sign in through the arcade");
};

// ---------------------------------------------------------------------------
// 2. Sessions
//
// A session is one hosted game: the host's device runs the real game, everyone else
// sends input and draws what the host sends back. The server only relays, but it
// knows the host and the settings and enforces them:
//
//   name         shown in the lobby ("Mark's game")
//   invite_only  hidden from the lobby; only the host and `invited` names can join
//   invited      invitee names (as in bin/invite)
//   drop_in      joining while a game is in progress (after OP.START) is allowed
//   seats        players in the session, counting every local player on a device
//
// Create:  rpc session_create {game, name?, invite_only?, invited?, drop_in?, seats}
//          → {match_id}; then socket.joinMatch(match_id, null, {seats: "2"}).
// List:    rpc session_list {game} → sessions this player may see and join.
// Relay:   op codes 1–99 are the game's own. A guest's messages go to the host;
//          the host's go to every guest. Identify senders by presence.session_id and
//          the players list in OP.SESSION: Nakama 3.41's JS runtime fills a relayed
//          presence's username with its session id (user_id/session_id are correct).
// Control: op codes 100+ belong to the arcade (OP below), JSON bodies.
//
// The host leaving starts a grace period (HOST_GRACE_SEC); back in time and play
// resumes, otherwise the session ends. OP.END from the host ends it at once.

var SESSION_MODULE = "session";
var TICK_RATE = 30;              // relay adds at most one tick: ≤33 ms, ~16 ms on average
var HOST_GRACE_SEC = 30;         // an iPad switching apps shouldn't end everyone's run
var EMPTY_SEC = 60;              // nobody connected for this long → session ends
var PENDING_SEC = 10;            // a seat held for an accepted join that never arrives
var MAX_SEATS = 8;

var OP = {
  SESSION: 100,   // server → all: the session's state (settings, players, host away)
  SETTINGS: 101,  // host → server: change any of name, invite_only, invited, drop_in, seats
  START: 102,     // host → server: game in progress (drop_in now applies)
  LOBBY: 103,     // host → server: back at the title/lobby (anyone may join)
  END: 104,       // host → server: end the session now
  ENDED: 105      // server → all: the session is over, with a reason
};

function cleanName(v, fallback) {
  var s = String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
  return s || fallback;
}

function cleanInvited(list) {
  var out = [];
  if (!list || !list.length) return out;
  for (var i = 0; i < list.length && out.length < 32; i++) {
    var n = String(list[i]).toLowerCase();
    if (NAME.test(n) && out.indexOf(n) < 0) out.push(n);
  }
  return out;
}

function cleanSeats(v) {
  var n = parseInt(v, 10);
  return isNaN(n) ? 4 : Math.max(1, Math.min(MAX_SEATS, n));
}

function seatsUsed(state, tick) {
  var used = 0, k;
  for (k in state.players) used += state.players[k].seats;
  for (k in state.pending) {
    if (tick - state.pending[k].tick > PENDING_SEC * TICK_RATE) delete state.pending[k];
    else used += state.pending[k].seats;
  }
  return used;
}

function playerCount(state) {
  var n = 0;
  for (var k in state.players) n++;
  return n;
}

function hostPresence(state) {
  for (var k in state.players) if (state.players[k].presence.userId === state.hostId) return state.players[k].presence;
  return null;
}

function guestPresences(state) {
  var out = [];
  for (var k in state.players) if (state.players[k].presence.userId !== state.hostId) out.push(state.players[k].presence);
  return out;
}

function sessionView(state, tick) {
  var players = [];
  for (var k in state.players) {
    var p = state.players[k];
    players.push({ session_id: k, user_id: p.presence.userId, name: p.presence.username, seats: p.seats, host: p.presence.userId === state.hostId });
  }
  return {
    game: state.game, name: state.name, host: state.hostName,
    invite_only: state.inviteOnly, invited: state.invited, drop_in: state.dropIn,
    seats: state.seats, seats_used: seatsUsed(state, tick), started: state.started,
    host_away: state.hostAwayTick != null, players: players
  };
}

function label(state, tick) {
  var used = seatsUsed(state, tick);
  return JSON.stringify({
    game: state.game, name: state.name, host: state.hostName,
    listed: !state.inviteOnly, invited: state.invited,
    drop_in: state.dropIn, started: state.started,
    seats: state.seats, seats_used: used,
    open: used < state.seats && (state.dropIn || !state.started) && state.hostAwayTick == null
  });
}

// Sends the current state to everyone and refreshes the lobby label.
function publish(state, dispatcher, tick) {
  dispatcher.matchLabelUpdate(label(state, tick));
  dispatcher.broadcastMessage(OP.SESSION, JSON.stringify(sessionView(state, tick)), null, null, true);
}

function parseJson(data) {
  try {
    var text = typeof data === "string" ? data : String.fromCharCode.apply(null, new Uint8Array(data));
    return JSON.parse(decodeURIComponent(escape(text))); // UTF-8 bytes → string
  } catch (e) {
    return null;
  }
}

var sessionInit = function (ctx, logger, nk, params) {
  var state = {
    game: params.game, name: params.name, hostId: params.host_id, hostName: params.host_name,
    inviteOnly: params.invite_only === "true", invited: JSON.parse(params.invited || "[]"),
    dropIn: params.drop_in !== "false", seats: cleanSeats(params.seats),
    started: false, players: {}, pending: {}, members: {}, hostAwayTick: 0, emptySinceTick: 0, ended: false
  };
  // Until the host joins for the first time, treat them as "away" so an abandoned
  // session (created, never joined) times out like any other.
  return { state: state, tickRate: TICK_RATE, label: label(state, 0) };
};

var sessionJoinAttempt = function (ctx, logger, nk, dispatcher, tick, state, presence, metadata) {
  var isHost = presence.userId === state.hostId;
  var seats = Math.max(1, Math.min(MAX_SEATS, parseInt((metadata && metadata.seats) || "1", 10) || 1));
  var reject = function (why) { return { state: state, accept: false, rejectMessage: why }; };

  if (state.ended) return reject("session has ended");
  var returning = !!state.members[presence.userId]; // dropped and coming back: no invite/drop-in checks
  if (!isHost) {
    if (state.hostAwayTick != null) return reject("the host is away");
    if (!returning && state.inviteOnly && state.invited.indexOf(presence.username) < 0) return reject("invite only");
    if (!returning && state.started && !state.dropIn) return reject("game in progress");
    if (seatsUsed(state, tick) + seats > state.seats) return reject("no seats left");
  }
  state.pending[presence.sessionId] = { seats: seats, tick: tick };
  return { state: state, accept: true };
};

var sessionJoin = function (ctx, logger, nk, dispatcher, tick, state, presences) {
  presences.forEach(function (p) {
    var held = state.pending[p.sessionId];
    delete state.pending[p.sessionId];
    state.players[p.sessionId] = { presence: p, seats: held ? held.seats : 1 };
    state.members[p.userId] = true;
    if (p.userId === state.hostId) state.hostAwayTick = null;
  });
  state.emptySinceTick = null;
  publish(state, dispatcher, tick);
  return { state: state };
};

var sessionLeave = function (ctx, logger, nk, dispatcher, tick, state, presences) {
  presences.forEach(function (p) {
    delete state.players[p.sessionId];
    if (p.userId === state.hostId && !hostPresence(state)) state.hostAwayTick = tick;
  });
  if (playerCount(state) === 0) state.emptySinceTick = tick;
  if (!state.ended) publish(state, dispatcher, tick);
  return { state: state };
};

function endSession(state, dispatcher, reason) {
  state.ended = true;
  dispatcher.broadcastMessage(OP.ENDED, JSON.stringify({ reason: reason }), null, null, true);
  return null; // returning null from matchLoop stops the match
}

var sessionLoop = function (ctx, logger, nk, dispatcher, tick, state, messages) {
  var host = hostPresence(state);
  var changed = false;

  for (var i = 0; i < messages.length; i++) {
    var m = messages[i];
    var seated = state.players[m.sender.sessionId];
    if (!seated) continue;                      // not (or no longer) in this session
    var sender = seated.presence;               // the presence from join: has the right username
    var fromHost = sender.userId === state.hostId;

    if (m.opCode < OP.SESSION) {
      // Game traffic: guests → host, host → guests (or the presences it named).
      if (fromHost) {
        var guests = guestPresences(state);
        if (guests.length) dispatcher.broadcastMessage(m.opCode, m.data, guests, sender, m.reliable);
      } else if (host) {
        dispatcher.broadcastMessage(m.opCode, m.data, [host], sender, m.reliable);
      }
      continue;
    }
    if (!fromHost) continue; // only the host controls the session

    if (m.opCode === OP.END) return endSession(state, dispatcher, "host ended the session");
    if (m.opCode === OP.START) { state.started = true; changed = true; }
    if (m.opCode === OP.LOBBY) { state.started = false; changed = true; }
    if (m.opCode === OP.SETTINGS) {
      var s = parseJson(m.data) || {};
      if ("name" in s) state.name = cleanName(s.name, state.name);
      if ("invite_only" in s) state.inviteOnly = !!s.invite_only;
      if ("invited" in s) state.invited = cleanInvited(s.invited);
      if ("drop_in" in s) state.dropIn = !!s.drop_in;
      if ("seats" in s) state.seats = Math.max(cleanSeats(s.seats), seatsUsed(state, tick)); // never strand seated players
      changed = true;
    }
  }

  if (state.hostAwayTick != null && tick - state.hostAwayTick > HOST_GRACE_SEC * TICK_RATE) {
    return endSession(state, dispatcher, "the host left");
  }
  if (state.emptySinceTick != null && tick - state.emptySinceTick > EMPTY_SEC * TICK_RATE) {
    return endSession(state, dispatcher, "everyone left");
  }
  if (changed) publish(state, dispatcher, tick);
  return { state: state };
};

var sessionTerminate = function (ctx, logger, nk, dispatcher, tick, state, graceSeconds) {
  if (!state.ended) endSession(state, dispatcher, "server is restarting");
  return { state: state };
};

var sessionSignal = function (ctx, logger, nk, dispatcher, tick, state, data) {
  return { state: state, data: "" };
};

var rpcSessionCreate = function (ctx, logger, nk, payload) {
  if (!ctx.userId) throw { message: "sign in first", code: UNAUTHENTICATED };
  var req = JSON.parse(payload || "{}");
  var game = String(req.game || "");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(game)) throw { message: "game is required", code: 3 };

  var matchId = nk.matchCreate(SESSION_MODULE, {
    game: game,
    name: cleanName(req.name, ctx.username + "'s game"),
    host_id: ctx.userId,
    host_name: ctx.username,
    invite_only: String(!!req.invite_only),
    invited: JSON.stringify(cleanInvited(req.invited)),
    drop_in: String(req.drop_in !== false),
    seats: String(cleanSeats(req.seats))
  });
  return JSON.stringify({ match_id: matchId });
};

var rpcSessionList = function (ctx, logger, nk, payload) {
  if (!ctx.userId) throw { message: "sign in first", code: UNAUTHENTICATED };
  var req = JSON.parse(payload || "{}");
  var game = String(req.game || "");
  var query = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(game) ? "+label.game:" + game : "*";
  var matches = nk.matchList(100, true, null, 0, MAX_SEATS + 1, query) || [];

  var out = [];
  matches.forEach(function (m) {
    var l;
    try { l = JSON.parse(m.label); } catch (e) { return; }
    var mine = l.host === ctx.username;
    var invited = (l.invited || []).indexOf(ctx.username) >= 0;
    if (!l.listed && !invited && !mine) return; // invite-only sessions are invisible to everyone else
    out.push({
      match_id: m.matchId, game: l.game, name: l.name, host: l.host,
      seats: l.seats, seats_used: l.seats_used, started: l.started, drop_in: l.drop_in,
      invite_only: !l.listed, invited_me: invited, mine: mine, can_join: !!l.open || mine
    });
  });
  return JSON.stringify({ sessions: out });
};

function InitModule(ctx, logger, nk, initializer) {
  initializer.registerBeforeAuthenticateCustom(beforeAuthenticateCustom);

  initializer.registerBeforeAuthenticateDevice(denySignIn);
  initializer.registerBeforeAuthenticateEmail(denySignIn);
  initializer.registerBeforeAuthenticateApple(denySignIn);
  initializer.registerBeforeAuthenticateFacebook(denySignIn);
  initializer.registerBeforeAuthenticateFacebookInstantGame(denySignIn);
  initializer.registerBeforeAuthenticateGameCenter(denySignIn);
  initializer.registerBeforeAuthenticateGoogle(denySignIn);
  initializer.registerBeforeAuthenticateSteam(denySignIn);

  initializer.registerMatch(SESSION_MODULE, {
    matchInit: sessionInit,
    matchJoinAttempt: sessionJoinAttempt,
    matchJoin: sessionJoin,
    matchLeave: sessionLeave,
    matchLoop: sessionLoop,
    matchTerminate: sessionTerminate,
    matchSignal: sessionSignal
  });
  initializer.registerRpc("session_create", rpcSessionCreate);
  initializer.registerRpc("session_list", rpcSessionList);

  logger.info("arcade module loaded: invite sign-in, sessions");
}
