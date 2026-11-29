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
const session = await client.authenticateDevice(deviceId, true);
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
var session = await client.authenticate_device_async(OS.get_unique_id())
var socket := Nakama.create_socket_from(client)
await socket.connect_async(session)
var match = await socket.create_match_async(room_code)
socket.received_match_state.connect(func(s): print(s.op_code, s.data))
socket.send_match_state_async(match.match_id, OP_INPUT, JSON.stringify(input))
```

For Godot's built-in `MultiplayerSpawner` / `MultiplayerSynchronizer` / RPCs, the addon includes a
`NakamaMultiplayerBridge` that plugs Nakama in as the `multiplayer_peer`.

## Later

- Server-side game logic: add TypeScript, Lua, or Go modules in `nakama/modules/`.
- Back up the `pgdata` volume. It holds accounts and any saved data.
