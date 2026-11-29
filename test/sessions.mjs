// End-to-end checks for nakama/modules/arcade.js: sign-in, seats, relay, drop-in,
// invite-only, rejoining, host away/back/gone. Talks to Nakama directly on 127.0.0.1:7350
// (docker-compose.yml publishes it on localhost only) and signs its own tokens with GATE_SECRET.
// Takes ~35 s (it waits out the host grace period). Uses invitee names mark, grandma, dave.
import { Client } from "@heroiclabs/nakama-js";
import crypto from "node:crypto";
// Run against a local stack: cd test && npm install && GATE_SECRET=... npm test
const SECRET = process.env.GATE_SECRET || (() => { throw new Error("set GATE_SECRET (from .env)"); })();
const client = new Client(process.env.NAKAMA_SERVER_KEY || "family-games", "127.0.0.1", process.env.NAKAMA_PORT || "7350", false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dec = (d) => JSON.parse(typeof d === "string" ? d : new TextDecoder().decode(d));
let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "✔" : "✘"} ${msg}`); if (!cond) fails++; };

function token(name) {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const sig = crypto.createHmac("sha256", SECRET).update(`nakama\n${name}\n${exp}`).digest("hex");
  return `v1.${name}.${exp}.${sig}`;
}
async function player(name) {
  const session = await client.authenticateCustom(token(name), true);
  const socket = client.createSocket(false, false);
  await socket.connect(session, true);
  const p = { name, session, socket, got: [], states: [], ended: null };
  socket.onmatchdata = (m) => {
    if (m.op_code === 100) p.states.push(dec(m.data));
    else if (m.op_code === 105) p.ended = dec(m.data).reason;
    else p.got.push({ op: m.op_code, from: p.last()?.players.find((x) => x.session_id === m.presence?.session_id)?.name, data: dec(m.data) });
  };
  p.rpc = async (id, body) => (await client.rpc(session, id, body)).payload;
  p.join = async (matchId, seats = 1) => {
    try { p.match = await socket.joinMatch(matchId, undefined, { seats: String(seats) }); return "ok"; }
    catch (e) { return e.message || JSON.stringify(e); }
  };
  p.send = (op, obj) => socket.sendMatchState(p.match.match_id, op, JSON.stringify(obj ?? {}));
  p.last = () => p.states[p.states.length - 1];
  return p;
}

const mark = await player("mark"), grandma = await player("grandma"), dave = await player("dave");

// 1. create + host joins
const { match_id } = await mark.rpc("session_create", { game: "benji-and-luna", name: "Sunday brawl", seats: 3, drop_in: false });
ok(match_id, "mark creates a session");
ok(await mark.join(match_id, 1) === "ok", "host joins with 1 seat");
await sleep(200);
ok(mark.last()?.name === "Sunday brawl" && mark.last()?.players.length === 1, "host gets session state");

// 2. listing + seats
await sleep(400); let list = (await grandma.rpc("session_list", { game: "benji-and-luna" })).sessions;
ok(list.length === 1 && list[0].can_join && list[0].host === "mark", "grandma sees it in the lobby");
ok((await dave.rpc("session_list", { game: "mr-mole" })).sessions.length === 0, "other games' lobbies don't show it");
ok(await grandma.join(match_id, 2) === "ok", "grandma joins with 2 seats (a second controller)");
await sleep(200);
ok(mark.last()?.seats_used === 3, "3 of 3 seats used");
await sleep(400); list = (await dave.rpc("session_list", { game: "benji-and-luna" })).sessions;
ok(list.length === 1 && !list[0].can_join, "dave sees it as full");
ok(/no seats/.test(await dave.join(match_id)), "dave is turned away: no seats left");

// 3. relay direction
grandma.send(1, { input: "jump" }); mark.send(2, { snapshot: 42 });
await sleep(300);
ok(mark.got.some((g) => g.op === 1 && g.from === "grandma"), "guest input reaches the host");
ok(!grandma.got.some((g) => g.op === 1), "guest input isn't echoed to other guests");
ok(grandma.got.some((g) => g.op === 2 && g.data.snapshot === 42), "host snapshot reaches guests");
ok(!mark.got.some((g) => g.op === 2), "host doesn't get its own snapshot back");

// 4. guests can't change settings
grandma.send(101, { name: "grandma rules", seats: 8 }); await sleep(200);
ok(mark.last().name === "Sunday brawl" && mark.last().seats === 3, "guest settings changes are ignored");

// 5. started + drop-in
mark.send(102); mark.send(101, { seats: 4 }); await sleep(200);
ok(mark.last().started && mark.last().seats === 4, "host starts the game and opens a 4th seat");
ok(/in progress/.test(await dave.join(match_id)), "dave can't drop in (drop-in off)");
mark.send(101, { drop_in: true }); await sleep(200);
ok(await dave.join(match_id) === "ok", "host turns drop-in on; dave drops in");
await sleep(200);
mark.send(101, { drop_in: false, seats: 1 }); await sleep(200);
ok(mark.last().seats === 4, "seats can't drop below the players already seated");

// 6. returning player
await grandma.socket.leaveMatch(match_id); await sleep(200);
ok(await grandma.join(match_id, 2) === "ok", "grandma drops and rejoins mid-game (drop-in off, returning)");

// 7. invite-only
const priv = (await mark.rpc("session_create", { game: "benji-and-luna", name: "Just us", seats: 2, invite_only: true, invited: ["grandma"] })).match_id;
const markSock2 = await player("mark"); ok(await markSock2.join(priv) === "ok", "host joins the private session");
await sleep(200);
await sleep(400); list = (await dave.rpc("session_list", { game: "benji-and-luna" })).sessions;
ok(list.length === 1 && list[0].match_id === match_id, "dave can't see the invite-only session");
await sleep(400); list = (await grandma.rpc("session_list", { game: "benji-and-luna" })).sessions;
ok(list.some((s) => s.match_id === priv && s.invited_me && s.invite_only), "grandma sees it as invited");
ok(/invite only/.test(await dave.join(priv)), "dave is turned away by id too");
const g3 = await player("grandma"); ok(await g3.join(priv) === "ok", "grandma (invited) joins it");
await sleep(200); ok(markSock2.last()?.players.some((x) => x.name === "grandma"), "host sees grandma by name");

// 8. host away and back
await mark.socket.leaveMatch(match_id); await sleep(300);
ok(grandma.last().host_away === true, "guests see 'host away'");
ok(/host is away/.test(await (await player("dave")).join(match_id)), "nobody new joins while the host is away");
ok(await mark.join(match_id, 1) === "ok", "host comes back within the grace period");
await sleep(200);
ok(grandma.last().host_away === false && !grandma.ended, "play resumes");

// 9. host ends it
mark.send(104); await sleep(300);
ok(grandma.ended === "host ended the session" && dave.ended === "host ended the session", "host ends it; guests are told why");
ok(!(await grandma.rpc("session_list", { game: "benji-and-luna" })).sessions.some((s) => s.match_id === match_id), "ended session leaves the lobby");

// 10. host leaves for good (grace period)
await markSock2.socket.leaveMatch(priv);
const g2 = await player("grandma"); // grandma was invited; she should get ENDED after the grace
console.log("… waiting out the 30 s grace period");
const t0 = Date.now();
while (Date.now() - t0 < 40000 && (await g2.rpc("session_list", { game: "benji-and-luna" })).sessions.some((s) => s.match_id === priv)) await sleep(1000);
const gone = !(await g2.rpc("session_list", { game: "benji-and-luna" })).sessions.some((s) => s.match_id === priv);
ok(gone, `host gone for good → session ends after ~${Math.round((Date.now() - t0) / 1000)} s`);

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
