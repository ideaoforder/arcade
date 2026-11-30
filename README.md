# Arcade

Nakama (multiplayer) + Postgres + Caddy (serves the games and proxies the API), in Docker Compose.

## Run it

```sh
./bin/gen-secrets          # writes .env with random secrets
docker compose up -d
open http://localhost:8080
```

- Open `http://<your-mac's-LAN-IP>:8080/nakama-test/` on two devices, use the same room code, and you'll see each other's dots move.
- Admin console: http://127.0.0.1:7351 (user `admin`, password in `.env`).
- Games are listed in `games.yml`. `bin/build-games` clones, builds, and installs each one into
  `games/<name>/` and regenerates the index page (`bin/build-games mr-mole` for just one).
  Point an entry at a local checkout with `path:` while you're developing. Built games are gitignored.
- Each game repo builds itself: an executable `.arcade/build <out_dir>` that leaves a playable game
  (with `index.html` at the top) in `<out_dir>`.
- Optional menu metadata, also in the game's `.arcade/`:
  - `cover.png` (or `.jpg` / `.webp` / `.svg`), shown 16:9
  - `game.yml` (or `.json`):

    ```yaml
    title: Benji & Luna
    tagline: Two cats take on Animal Control in a co-op beat 'em up.
    players: 1-4                 # anything: 1, "2-4", ...
    online: false                # true if it uses Nakama for network play
    controls: [gamepad, keyboard, touch]   # also: mouse
    color: "#3b2f6b"             # card color when there's no cover
    tags: [co-op, brawler]
    description: Longer text, for later.
    ```

  `bin/build-games` copies these to `games/_meta/` and writes `games/games.json` (every game, merged with
  `games.yml`) alongside the menu, so a fancier client-side menu can use it later.

**HTTPS at home** (Godot web builds refuse to run without HTTPS, except on `localhost`):
`bin/lan-https` switches the arcade to `https://<your Mac's LAN IP>:8443` using Caddy's own certificate
authority. It offers to trust that on the Mac and prints the one-time iPad steps (download
`http://<ip>:8080/ca.crt`, install the profile, then turn it on under Certificate Trust Settings).
`bin/lan-https off` goes back to plain HTTP. Re-run it if the Mac's IP changes.

**Public mode** (a VPS, later the NAS): set `SITE_ADDRESS=games.yourdomain.com` in `.env`, then
`docker compose -f docker-compose.yml -f docker-compose.public.yml up -d`. Caddy gets the certificate on its own.

## Invites

The arcade is invite-only. Every request (games, menu and Nakama) goes through the gatekeeper
(`gatekeeper/gatekeeper.rb`, plain Ruby, no gems), which Caddy asks before serving anything.

```sh
bin/gen-secrets            # adds GATE_SECRET (and anything else new) to an existing .env
bin/invite grandma         # prints grandma's link (+ a QR code if `brew install qrencode`)
bin/invite                 # lists invitees
bin/invite grandma --new   # new link; her old link and devices stop working
bin/revoke grandma         # cut her off
```

Opening the link sets a cookie on that device for a year, then goes to the menu. Without one you
get an "ask Mark for an invite link" page (`GATE_CONTACT` in `.env`). Links point at `ARCADE_URL`, or
`https://SITE_ADDRESS`, or `http://<LAN IP>:8080` in LAN mode. `GATE=off` lets everyone in.

**Access log:** `data/gate/access.log` has one JSON line per thing someone did: `join` (opened their
link), `menu`, `play` (with the game), `online` (connected to Nakama), `denied`, `bad-link`.
Repeats within 10 minutes are collapsed, so the log stays readable.

```sh
bin/access                 # everyone: last seen, devices, plays per game
bin/access grandma         # grandma's recent activity
bin/access --denied        # who's been turned away, by IP
bin/access -f              # live
```

Games can ask who's playing: `fetch("/gate/me")` returns `{"name": "grandma"}`.

**Nakama sign-in is the invite.** A game gets a 5-minute signed token from `/gate/token` and passes it to
Nakama's `authenticateCustom`. `nakama/modules/arcade.js` checks the signature (same `GATE_SECRET`) and signs
them in as user `grandma` (custom ID `arcade:grandma`), the same account every time and on every device.
Device, email and every other sign-in method are turned off.

`data/` holds the invite tokens, so it's gitignored. Back it up with the rest of the server.

## How the games connect

The games and the server share one origin: Caddy routes `/v2/*` and `/ws` to Nakama. Connect to the page's own host and port.
The server key is `NAKAMA_SERVER_KEY` (`family-games` by default).

### Lobby and `arcade/net.js`

Games with `online: true` in their `.arcade/game.yml` open a **lobby** from the menu
(`/arcade/lobby.html?game=<key>`): open sessions to join, a "Host a game" form (name, players, drop in,
invite only with a pick list of invitees from `/gate/people`), and "Players on this device". It opens the
game at `/<key>/?session=<id>&seats=<n>[&host=1]`.

Games talk to the server only through `/arcade/net.js` (no Nakama code in the game):

```js
const { arcade, sessionFromUrl } = await import("/arcade/net.js");   // dynamic: solo play needs no server
const me = await arcade();                    // signs in as your invitee
const s = await me.join(sessionFromUrl());    // null when not opened from the lobby
s.isHost; s.players; s.state                  // SESSION, below
s.on("data", ({ op, from, json }) => …); s.on("state", …); s.on("ended", reason => …)
s.send(op, objectOrStringOrBytes)             // ops 1–99; strings go as UTF-8
s.start(); s.lobby(); s.settings({ drop_in: false }); s.end(); s.leave()
```

It reconnects and rejoins by itself (an iPad switching apps, Wi-Fi blips). Messages up to 64 KB
(`socket.max_message_size_bytes`); split anything bigger.

### Sessions

A **session** is one hosted game. The host's device runs the real game; everyone else sends input and
draws what the host sends back. The server (`nakama/modules/arcade.js`) only relays, but it knows the
host and the settings and enforces them.

| Setting | Default | |
|---|---|---|
| `name` | "mark's game" | shown in the lobby |
| `invite_only` + `invited` | off, `[]` | hidden from the lobby; only the host and the named invitees can join |
| `drop_in` | on | joining while a game is in progress is allowed |
| `seats` | 4 (max 8) | counts every local player: an iPad with two controllers takes two |

```js
const { match_id } = (await client.rpc(session, "session_create",
  { game: "benji-and-luna", name: "Sunday brawl", seats: 4, drop_in: true })).payload;
await socket.joinMatch(match_id, undefined, { seats: "2" });          // this device's players
const { sessions } = (await client.rpc(session, "session_list", { game: "benji-and-luna" })).payload;
// → [{ match_id, name, host, seats, seats_used, started, drop_in, invite_only, invited_me, mine, can_join }]
```

**Op codes 1–99 are the game's.** A guest's messages go only to the host; the host's go to every guest.
Identify senders by `presence.session_id` against the players list (below), not `presence.username`.

**Op codes 100+ are the arcade's** (JSON bodies):

| Op | Direction | |
|---|---|---|
| 100 `SESSION` | server → all | settings, `players: [{session_id, user_id, name, seats, host}]`, `seats_used`, `started`, `host_away`; sent on every change |
| 101 `SETTINGS` | host → server | any of `name`, `invite_only`, `invited`, `drop_in`, `seats` (ignored from guests) |
| 102 `START` / 103 `LOBBY` | host → server | game in progress / back at the title (drop-in only matters while started) |
| 104 `END` | host → server | end the session now |
| 105 `ENDED` | server → all | `{reason}`: host ended it, host left, everyone left |

A player who drops (Wi-Fi blip, app switch) can always rejoin, even with drop-in off or invite-only. If
the host drops, guests see `host_away` and nobody new can join; back within 30 s and play resumes,
otherwise the session ends. An empty session ends after 60 s.

`cd test && npm install && GATE_SECRET=<from .env> npm test` runs the end-to-end checks against your
local stack (~35 s).

### Phaser (`npm i @heroiclabs/nakama-js`)

```js
import { Client } from "@heroiclabs/nakama-js";
const https = location.protocol === "https:";
const client = new Client("family-games", location.hostname, location.port || (https ? "443" : "80"), https);
const { token } = await (await fetch("/gate/token")).json();   // needs the invite cookie
const session = await client.authenticateCustom(token, true);   // you're now Nakama user "grandma"
const socket = client.createSocket(https);
await socket.connect(session, true);
const { match_id } = (await client.rpc(session, "session_create", { game: "benji-and-luna", seats: 4 })).payload;
const match = await socket.joinMatch(match_id, undefined, { seats: "1" });
socket.onmatchdata = ({ op_code, data, presence }) => { /* apply input/state */ };
socket.sendMatchState(match.match_id, OP_INPUT, JSON.stringify(input));
```

`games/nakama-test/index.html` is a complete working version of this.

### Godot 4 (install the "Nakama" addon from the Asset Library)

```gdscript
var https := JavaScriptBridge.eval("location.protocol") == "https:"
var host: String = JavaScriptBridge.eval("location.hostname")
var port := int(JavaScriptBridge.eval("location.port || (location.protocol=='https:' ? 443 : 80)"))
var client := Nakama.create_client("family-games", host, port, "https" if https else "http")
var http := HTTPRequest.new()
add_child(http)
http.request("%s//%s/gate/token" % [JavaScriptBridge.eval("location.protocol"), JavaScriptBridge.eval("location.host")])
var gate = JSON.parse_string((await http.request_completed)[3].get_string_from_utf8())
var session = await client.authenticate_custom_async(gate.token, null, true)
var socket := Nakama.create_socket_from(client)
await socket.connect_async(session)
var created = await client.rpc_async(session, "session_create", JSON.stringify({"game": "mr-mole", "seats": 2}))
var match = await socket.join_match_async(JSON.parse_string(created.payload).match_id, {"seats": "1"})
socket.received_match_state.connect(func(s): print(s.op_code, s.data))
socket.send_match_state_async(match.match_id, OP_INPUT, JSON.stringify(input))
```

For Godot's built-in `MultiplayerSpawner` / `MultiplayerSynchronizer` / RPCs, the addon includes a
`NakamaMultiplayerBridge` that plugs Nakama in as the `multiplayer_peer`.

## Later

- Server-side game logic: `nakama/modules/arcade.js` is the JS entry point (`runtime.js_entrypoint` in
  `nakama/config.yml`); Lua and Go modules in `nakama/modules/` load alongside it.
- Back up the `pgdata` volume. It holds accounts and any saved data.
