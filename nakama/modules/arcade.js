// Arcade server module (Nakama JS runtime). Loaded from nakama/modules/ at startup.
//
// Identity: players sign in to Nakama only as their arcade invitee. The game fetches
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

  logger.info("arcade module loaded: sign-in via arcade invite tokens only");
}
