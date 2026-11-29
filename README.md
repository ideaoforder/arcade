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

Rooms are **named relayed matches**: `createMatch("couch")` puts everyone who uses that name in the same match.
The server only relays messages, so one client (the host) runs the real game.

### Phaser (`npm i @heroiclabs/nakama-js`)

```js
import { Client } from "@heroiclabs/nakama-js";
const https = location.protocol === "https:";
const client = new Client("family-games", location.hostname, location.port || (https ? "443" : "80"), https);
const { token } = await (await fetch("/gate/token")).json();   // needs the invite cookie
const session = await client.authenticateCustom(token, true);   // you're now Nakama user "grandma"
const socket = client.createSocket(https);
await socket.connect(session, true);
const match = await socket.createMatch(roomCode);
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
var match = await socket.create_match_async(room_code)
socket.received_match_state.connect(func(s): print(s.op_code, s.data))
socket.send_match_state_async(match.match_id, OP_INPUT, JSON.stringify(input))
```

For Godot's built-in `MultiplayerSpawner` / `MultiplayerSynchronizer` / RPCs, the addon includes a
`NakamaMultiplayerBridge` that plugs Nakama in as the `multiplayer_peer`.

## Later

- Server-side game logic: `nakama/modules/arcade.js` is the JS entry point (`runtime.js_entrypoint` in
  `nakama/config.yml`); Lua and Go modules in `nakama/modules/` load alongside it.
- Back up the `pgdata` volume. It holds accounts and any saved data.
