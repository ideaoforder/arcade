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

## Arcade-ready games

A game needs **no arcade code**. It's arcade-ready if it's a web page that runs from `index.html` with relative
paths (it's served at `/<key>/`). Optionally, its repo has an `.arcade/` folder:

| File | |
|---|---|
| `.arcade/game.yml` | `title`, `tagline`, `players: 1-4`, `controls`, `color`, `tags`, and `online` (below) |
| `.arcade/cover.png` | the menu card's picture (or `.jpg` / `.webp` / `.svg`) |
| `.arcade/build <out>` | only if it has a build step; otherwise the arcade copies it as is |

**Online play** is the arcade's job. For a game with `online:` set, `bin/build-games` adds one tag to the
*installed* copy's `<head>`, `<script src="/arcade/inject.js">`, which does nothing unless the lobby opened
the page with `?session=…` (so the same copy plays solo). In a session, one device hosts and runs the game:

- **Remote players are gamepads.** Each guest's controllers, keyboard (mapped to a standard pad) and
  on-screen pad (touch screens without a controller) show up in the host's `navigator.getGamepads()`, so
  any game that supports more than one gamepad gets remote players for free. Taps are held for two frames.
- **Sound** is everything the host's page plays through Web Audio, streamed to guests over WebRTC
  (`/arcade/ice.json` lists STUN/TURN servers; empty works on a LAN).
- **The picture**, by mode:
  - `online: mirror` (Phaser games): the host describes its Phaser scenes (images, sprites, text,
    shapes, graphics, tile sprites, containers, cameras) ~30 times a second, changes only; guests redraw
    them with smoothing. Sharp at any size, ~10–30 KB/s per guest.
  - `online: video` (any canvas game, e.g. Godot): *coming next*, the canvas streamed as video.
- `guest_hide: "#restart, #touch"` hides the game's own on-screen controls on guests (they'd do nothing).

The lobby (`/arcade/lobby.html?game=<key>`, from the menu) lists sessions you can join and hosts new
ones: name, players (defaults to the game's max), drop in, invite only (pick from `/gate/people`), and
"players on this device". With drop-in off, the host's status line has a **Start** button: the arcade can't
tell when a game begins, so the host says when to close the door.

`/arcade/net.js` (sign-in, sessions, messages, reconnects) is what `play.js` and the lobby use; a game
that wants its own netcode can use it too, but none has to.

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

## Later

- Server-side game logic: `nakama/modules/arcade.js` is the JS entry point (`runtime.js_entrypoint` in
  `nakama/config.yml`); Lua and Go modules in `nakama/modules/` load alongside it.
- Back up the `pgdata` volume. It holds accounts and any saved data.
