# Netplay

Player 1 hosts the match. The other browsers receive N64 controller slots 2
through 4. Every browser emulates the game locally and executes the same
controller inputs in frame order, without rollback.

## Playing with a slow connection

**Three or four active players** use host pacing by default when everyone
has an updated browser. Choose a host whose device can sustain the game's
frame rate and whose connection is stable. Keep the host tab in the foreground.
The host sends the final controller values for all four ports every frame.
If one or two guests lag, the host handles each missing controller separately.

- The host keeps the configured input delay. A high guest ping no longer
  raises the delay for the whole room.
- If a guest misses a frame, the host holds their last buttons and stick
  position for up to three frames (50 ms at 60 FPS), then releases them.
  Late inputs can take effect on a later frame. During long stalls, some
  presses may be delayed or lost.
- A guest waiting on the network can fall behind. Once packets arrive, that
  browser can run one extra frame per refresh to catch up. Other players
  continue at the host's pace.
- Open **Netplay** to check the active mode. **Fallback frames** counts how
  often the host had to hold or release each guest's controls. **Stalls**
  counts frames this browser waited to run. A rising fallback count for one
  player can coexist with zero stalls for everyone else.

**Two active players** and rooms with an older browser use delayed lockstep.
The host can also choose lockstep for a larger match by turning off **Keep
playing through guest lag when hosting 3–4 players** under **Connection
settings** before creating the room. In lockstep every browser waits for
all occupied ports. The host may raise the delay at startup to accommodate
measured latency and jitter. The active player count matters even when a
room has spare slots.

## Connection modes

The emulation protocol is independent of the connection mechanism. The UI
offers both modes and they share compatibility checks, controller assignment,
input scheduling, state verification, and repair logic.

| Mode | Browser transport | Room coordinator | ROM path |
| --- | --- | --- | --- |
| Direct invitation | WebRTC data channels | Player 1's browser | Host to guests, peer-to-peer |
| Dedicated server | WebTransport with WebSocket fallback | Rust relay (recommended); Node reference relay is WebSocket-only | Existing device/catalog or optional relay cache |

The browser-side separation is deliberate: `netplay.js` owns the common
emulation session, `netplay-dedicated.js` is the WebTransport/WebSocket adapter, and
`netplay-serverless.js` owns WebRTC discovery, peer transfer, and the host's
local room coordinator. Changes to signaling or relay deployment should not
need changes to deterministic emulation.

## Direct invitation mode (static hosting)

Direct mode can be deployed as static files, including on GitHub Pages. It
does not require a netplay backend operated alongside the site. By default it
loads the pinned Trystero module configured in `dist/settings.js`; Trystero
uses decentralized Nostr relays for signaling and its default STUN servers for
ICE discovery. Game data, ROM data, and state snapshots use encrypted WebRTC
data channels between the players and do not pass through the signaling
relays.

This is serverless in the deployment sense, not service-free. Internet WebRTC
still needs signaling to exchange connection descriptions, and usually needs
STUN to discover public-facing address candidates. Some carrier, corporate,
VPN, or symmetric-NAT combinations cannot establish a direct route. Those
networks cannot use direct mode and must use the explicitly separate dedicated
netplay mode instead. Direct mode deliberately has no traffic-relay fallback:
if it connects, all ROM and gameplay traffic is peer-to-peer.

Discovery normally completes within a few seconds. The direct panel reports
how many signaling relay WebSockets are online and how long discovery has
been running. No connected signaling relays points to a firewall, VPN, browser
tracking protection, or relay availability problem. Connected relays with no
host after 15–30 seconds usually means the host tab closed or slept, the link
was truncated, or the two pages are running different deployments. A
“peer discovered; WebRTC failed” result means ICE could not establish a direct
path between those networks.
Deployments can optionally set `NETPLAY_SERVERLESS_SIGNALING_RELAYS` to an
array of explicit `wss://` Nostr relay URLs; the empty default lets Trystero
select its relay set.

To host a direct game:

1. Serve `dist/` over HTTPS. GitHub Pages supplies the secure context required
   by Web Crypto and WebRTC.
2. Load the host's ROM, open **Netplay**, choose **Direct WebRTC** and select
   the room size. Adjust the input delay under **Connection settings** if
   needed, then click **Host Direct Game**.
3. Copy the generated private link to every guest. Its compact URL fragment
   contains a random room ID and signaling password. Fragments are not sent to
   the static web server, but Base64URL is encoding rather than encryption:
   anyone who receives the complete link can try to join, so share it privately.
4. Each guest opens the link. A matching ROM in that browser's IndexedDB cache
   is reused. Otherwise the host sends the ROM directly; the received bytes
   are SHA-256 verified against the host's room metadata before the emulator
   joins, and a verified copy is cached locally.
5. The chosen room size is a maximum. The game starts when a second player
   joins unless **Pause game until room is full** is enabled. If the
   current direct host leaves after players have joined, the remaining peers
   elect a replacement coordinator and return to the same lobby with their
   synchronized emulator state intact.

Direct mode never uploads a ROM to the configured dedicated netplay server.
The dedicated server's optional HTTP ROM cache is activated only while
creating or matchmaking a dedicated room.

ROMs and full state snapshots are gzip-compressed in browsers that support the
Compression Streams API, but only when compression makes the payload smaller.
Trystero then chunks and throttles the binary transfer for WebRTC. Input and
small control messages are sent without this extra compression. Set
`NETPLAY_SERVERLESS_COMPRESSION` to `false` to disable it, or change
`NETPLAY_MAX_DIRECT_ROM_BYTES` to adjust the default 64 MiB transfer limit.
The panel's state-byte diagnostic reports logical emulator packet bytes, not
post-compression bytes on the wire.

## Build

The project currently targets Emscripten 2.0.7. Activate that SDK, then rebuild
the WASM exports from the repository root.

```sh
source /path/to/emsdk/emsdk_env.sh
make -C m64-webui/code clean
make -C m64-webui/code
```

`make` writes `dist/n64wasm.js` and `dist/n64wasm.wasm`. A clean build is
important because the Makefile does not generate header dependency files.

Use Node.js 18 or newer to install and test the reference relay.

```sh
npm --prefix m64-webui/server/netplay install --no-package-lock
npm --prefix m64-webui/server/netplay test
```

Build and test the Rust relay in `m64-netplayd/`.

```sh
cd m64-netplayd
cargo test
cargo clippy --all-targets -- -D warnings
cargo build --release
# Static Linux deployment artifact (requires the musl target/toolchain):
./build-musl.sh
```

## Dedicated server mode

Start the Rust relay from the repository root.

```sh
NETPLAY_ROM_CACHE=1 cargo run --locked --release --manifest-path m64-netplayd/Cargo.toml
```

The Node.js reference relay is also available for protocol development.

```sh
NETPLAY_ROM_CACHE=1 npm --prefix m64-webui/server/netplay start
```

The relay's TCP listener accepts `ws://localhost:5500/netplay`. Set
`NETPLAY_PORT` to change its port, and put it behind a TLS reverse proxy for
browser use. The Rust relay can additionally listen for HTTP/3 on UDP when
`NETPLAY_WEBTRANSPORT_CERT` and `NETPLAY_WEBTRANSPORT_KEY` are set; see its
README for UDP routing and certificate setup. Configure `NETPLAY_SERVER_URL`
as plain `host[:port][/path]`, such as `netplay.example/netplay`; protocol
selection is automatic. The browser tries WebTransport over HTTPS first and
falls back to secure WebSocket if HTTP/3 is unavailable. This fallback also
keeps the Node reference relay usable. If `NETPLAY_SERVER_URL` is left blank, the
browser derives `your-site.example/netplay` from the page URL. Configure the
web server or reverse proxy to route `/netplay` to the relay when using that
same-origin fallback.
When ROM caching is enabled, the same proxy route must also pass normal HTTP
requests under `/netplay/roms/` to the relay.

The Rust implementation additionally enforces configurable connection, room,
message, queue, and upload limits. It remains one stateful shard: do not place
one room across multiple relay processes. Its health endpoint reports current
and maximum connections/rooms at `/healthz`. Capacity must be selected from a
realistic load test rather than the hard limit alone.

For local browser testing, use a TLS-capable endpoint or continue to use the
configured hosted relay; insecure `ws://` endpoints are not accepted by the
room UI. The adapter supplies the required HTTPS/WSS schemes and default port
443 internally; they are never needed in the endpoint field.

Dedicated gameplay remains reliable and ordered on both transports. Every
guest needs the full sequence of host frames or lockstep inputs.
WebTransport uses datagrams only for disposable latency probes, so their RTT
measurement is not delayed behind a large reliable state packet.
WebRTC direct mode continues to use WebSocket-based Nostr signaling, but its
game, ROM, and state traffic remains peer-to-peer rather than using those
signaling sockets.

`NETPLAY_ROM_CACHE=1` enables the optional temporary custom-ROM cache. It is
disabled by default so relay operators must opt in. Uploaded files are kept
only in memory, addressed and verified by SHA-256, limited to 64 MiB per ROM
and 256 MiB total, and expire after 30 minutes of inactivity. A ROM can be
downloaded only while a room referencing its hash exists. The limits can be
changed with `NETPLAY_MAX_ROM_BYTES`, `NETPLAY_ROM_CACHE_BYTES`, and
`NETPLAY_ROM_CACHE_TTL_MS`.

In a second terminal at the repository root, serve the prebuilt web app.

```sh
python3 -m http.server 8000 --directory m64-webui/dist
```

To test multiplayer, use the following steps.

1. Open `http://localhost:8000` in two to four windows or devices that
   can reach both the HTTP server and relay. Choose **Netplay** to browse
   rooms even before loading a ROM.
2. Use **Load ROM** to select your own ROM, or click **Load & Join** on a
   listed room. A catalog ROM is loaded from its configured URL. A custom ROM
   is downloaded from the temporary relay cache when available.
   Successfully loaded ROMs are also cached in IndexedDB on that
   device and reused for future launches and room joins. The loading overlay
   reports each startup phase and prevents duplicate launches.
3. After a game starts on a phone, use the floating **Netplay** button to open
   the same responsive controls used on desktop.
4. Choose a room size from 2–4. **Quick Match** joins the oldest compatible
   lobby or creates one if none exists. **Create Room** always creates a new
   lobby. The creator may give the room a name using letters, numbers, spaces,
   and underscores, choose a player name, and hide it from the public room
   list. Room changes are applied automatically, including capacity changes
   that do not exclude an occupied slot. Every participant gets a compact
   Base64URL invitation containing only the dedicated endpoint and room number.
   Opening it finds the room—including a hidden room—and
   uses the normal cached, catalog, or temporary-relay ROM loading flow. A
   player may also click **Join** beside any listed room. An empty host lobby
   does not pause the emulator: local play continues until the first remote
   player joins.
5. The selected room size is a maximum, not a required player count. A match
   starts with two players unless **Pause game until room is full** is enabled;
   there is no separate Start Game action. Joinable running rooms remain in the
   browser. A late join briefly pauses the current players, adds the new slot,
   and republishes the host's authoritative state before play resumes. Hosts
   can enable **Do not disturb** to hold new arrivals for explicit approval.
   Quick Match still respects the selected maximum capacity.
6. The browser shows every open game. A loaded ROM is compared with each room,
   while the relay still rejects an incompatible join. The peers verify ROM
   SHA-256, core build ID,
   graphics/core configuration,
   Expansion Pak/RDRAM size, active cheats, and input delay. Save memory is
   intentionally excluded from compatibility: every client
   always receives the host's copy as part of the initial state. The room's
   input delay is adopted before joining. If only the video plugin or active
   cheats differ, the browser offers to apply the room settings, reload, and
   continue through the same invitation automatically. Those adopted values
   are recorded as room-only overrides and the guest's prior plugin, cheats,
   and input-delay choices are restored when the guest leaves or the join
   fails. VBO is a local drawing optimization and is not part of deterministic
   room compatibility.
7. The host sends a complete binary emulator snapshot including EEPROM, SRAM,
   FlashRAM, and all four controller paks. Every client restores and verifies
   it before any peer begins netplay frame 0. The host also restores and
   verifies the same snapshot locally, ensuring every core starts from the same
   post-deserialization state. A differing client save is then written to that
   device's browser storage so future sessions start with the host's copy.
8. Use the first local controller, keyboard mapping, or mobile touch controls
   on each device. The relay assigns that input to the displayed N64 player
   slot. Initial delay frames are neutral. The normal input target is
   `current_frame + input_delay`.

Once joined, the room browser is replaced by four controller-port
cards showing slot, host/guest status, round-trip time, and jitter for every
player, with unused ports marked open or closed by the room capacity. A host
can move or swap players using
the port selector without latency refreshes closing the selector.
In dedicated mode this is measured through the relay; in direct mode it is
measured over the host connection. Green is good, yellow is fair, and red
indicates high latency or jitter. A catch-up status identifies the missing
network packet. The player does not need to press a button.
To leave, open **Netplay** and use the leave button twice; the second click
becomes available after a short safety delay and the prompt expires.

Enable **Force arrow keys to analog stick directions** to make the physical
arrow keys submit full-strength N64 analog-stick input during netplay,
independently of the normal keyboard remapping. The choice is saved in the
browser.

During solo play, **Pause** or **Escape** pauses the emulator. Select
**Resume** to continue. On touch devices, open the in-game menu to pause.
Players cannot independently pause a synchronized match.
**Controls** opens the keyboard/gamepad remapper. **Save states** opens a
manager for named, per-ROM snapshots. These
compressed snapshots use IndexedDB rather than `localStorage`, whose small
quota cannot reliably hold N64 states; loading a local snapshot is disabled
for netplay guests. A host can load one while connected, in which case it is
sent as the new authoritative state to the entire room. Before a ROM is loaded,
the manager shows snapshots from every game and can launch a cached ROM
directly into the selected snapshot.

To move a save between devices, choose **Download** beside a named state.
Start the same ROM on the other device, open the save-state manager, and
choose **Upload state**. Select the downloaded `.n64wasm` file or a matching
m64wasm `savestate.gz`. An optional state name overrides the filename.
The browser checks the file and saves a new local copy. Choose **Load** when
ready to restore it. The import itself sends nothing to a server or other
players. Only import files you trust.

A custom ROM chosen with Browse or drag-and-drop is automatically uploaded to
a relay that has enabled its cache. The upload is content-addressed and the
relay independently verifies the SHA-256 digest. The room host can use
**Load ROM** to switch an existing dedicated or direct room to another game;
every participant loads the verified replacement before play restarts from
the host's authoritative state. Dedicated rooms use the temporary relay cache;
direct rooms transfer the replacement peer-to-peer.

Every successfully verified ROM is retained locally in the browser's IndexedDB
and looked up by SHA-256 or catalog URL before another download is attempted.
Choose **Game library** on the start screen or the current game title on
desktop to reopen a cached game without downloading it again. The app requests
persistent browser storage when supported. Private-browsing
rules, user-cleared site data, and browser storage pressure can still remove
this cache; the relay cache remains the fallback for the first load on another
device.

When serving the page over HTTPS, use a `wss://` relay endpoint or the browser
will block mixed content. ROM compatibility hashing uses Web Crypto, so a
browser on another machine also needs the page served from an HTTPS secure
context; plain HTTP is supported by browsers only for localhost development.

## Host-paced input protocol

The optional `host_frames` flag travels in the protocol-7 `hello` message
and stays out of matchmaking keys. The host enables the mode only when every
guest advertises support. A positive `input_epoch` in `resume` identifies
the new input window. Each restart or repair opens a fresh window so old
samples cannot alter the restored game.

- Guests send `input` with the epoch, their current frame and a packed
  controller sample. The coordinator assigns the sender's port. Updated
  relays send tagged guest samples only to the host. Older relays broadcast
  them, and other guests ignore them.
- The host schedules samples per port. Overdue samples can use the next
  available frame. Bursts are coalesced within two additional frames. The
  host ignores duplicate samples, samples ahead of its playhead and samples
  more than 60 frames old.
- Each host `input` contains the epoch, frame number, four packed `ports`
  and a `fallback` bit mask indexed from bit 0 for port 1. Each unsigned
  32-bit value contains buttons in the low 16 bits, followed by signed X
  and Y bytes. Guests apply only complete frames from player 1, including
  the host's decision for their own port.

## Deliberate desynchronization test

While all panels show `running`, invoke the test action from a non-host
client's developer console:

```js
myApp.netplay.corruptClientRdram()
```

The button flips one byte at client RDRAM offset `0x1000` at a frame boundary.
On the next completed frame, the expected flow is:

```text
desync at frame N
received authoritative state for frame M
resynchronization successful
```

Every peer pauses. The host serializes its current boundary state and normally
broadcasts only changed 4 KiB pages relative to the latest byte-identical
checkpoint. All clients reconstruct the complete state, recalculate the
hash, and acknowledge it. Every peer discards queued inputs from the old
timeline and starts a fresh input window at `M`.
The host resumes only after every client succeeds. If there is no mutually
confirmed checkpoint, or the page delta would be at least 90% as large as a
full snapshot, the host safely falls back to a complete state transfer.

Useful successful-session console messages include:

```text
connected
handshake successful
initial state loaded
frame 300 hash match
```

Hash matches are logged every 300 frames; input packets are not logged unless
`myApp.netplay.debugPackets` is set to `true`. Full deterministic-state hashes
are calculated and exchanged every 30 frames rather than every frame, reducing
the hot-loop hashing and control-message overhead while still detecting a
divergence within about half a second at 60 FPS.

## Fingerprint and diagnostics

`netplay_state_hash()` uses an in-tree xxHash64 implementation over direct,
canonical emulator state rather than the serialized-state fallback:

- all 8 MiB of N64 RDRAM;
- MIPS general-purpose and floating-point registers, PC, HI/LO, CP0/FCR
  registers, LLBit, next event, and VI timing state;
- RSP DMEM, IMEM, and RSP registers;
- EEPROM, SRAM, FlashRAM, and all four controller paks.

The overall, RDRAM, CPU, RSP, and cartridge-save hashes are available
separately. State-hash messages include the component hashes, and a mismatch
logs the host and affected player's components. The panel also exposes
save-memory authority, per-player connection quality, executed/stalled frames,
comparisons, mismatches, full-versus-delta repair counts, bytes avoided,
restore outcomes, and average/maximum input wait. Status, resync count, stalls,
and input delay remain in the room header. The longer diagnostic block is a
collapsible side panel beside the emulator and can be copied to the clipboard.

The initial authoritative snapshot uses the full output of
`retro_serialize()`, extended with cartridge save memory. During play, every
300 frames each browser independently caches the same serialized state and
hashes its exact bytes with SHA-256. The host confirms a delta base only when
all canonical state hashes and serialized byte hashes match. Repair states
become the next confirmed base after every client acknowledges them.
`retro_unserialize()` is guarded against use while a frame is active.

### Why the snapshot is about 16 MiB

An N64 has 4 MiB of base RDRAM, while the Expansion Pak adds another 4 MiB;
this emulator snapshots the full 8 MiB addressable RDRAM. A deterministic save
state is not just a RAM dump. The Mupen state format also includes two 4 MiB
TLB lookup tables, CPU/RSP and device registers, event state, and smaller
memories. Netplay appends 296,960 bytes of EEPROM, SRAM, FlashRAM, and all four
controller paks. The current fixed buffer is therefore
17,086,272 bytes (about 16.295 MiB).

## Current limitations

- Rooms support two, three, or four players. Capacity is the maximum. Hosts can
  change it during play; increasing it does not pause an open game unless
  **Pause game until room is full** is enabled. Late joins safely restart the
  authoritative-state handshake, and **Do not disturb** makes them subject to
  host approval.
- Host pacing depends on the host's browser and network. If the host stalls,
  everyone can still pause. Joins, departures, ROM changes and state repairs
  may also interrupt the room. Guests must rejoin if their backlog exceeds
  600 frames (about ten seconds at 60 FPS).
- Lockstep can stall the room on any missing input. Either mode can cause
  audio underruns on a device that falls behind.
- The first authoritative state is roughly 16.3 MiB. Dedicated mode sends it
  uncompressed in one binary WebSocket message. Direct mode compresses it when
  beneficial and lets Trystero chunk the WebRTC transfer. Repairs are page
  deltas when beneficial, but a heavily changed state may still require a full
  transfer.
- The host may have advanced beyond the originally mismatched boundary by the
  time the client hash arrives. Repair therefore uses the host's current safe
  frame boundary and labels the snapshot with that boundary.
- Controller ownership is fixed for the match: each browser samples its first
  local controller/keyboard/touch input and maps it to its assigned slot.
- Dedicated rooms survive departures before or during play. A running room
  returns to its lobby without discarding the remaining browser's emulator
  state. If the host leaves, the next connected player is promoted. An empty
  room remains claimable through its invitation for 10 minutes by default
  (`NETPLAY_EMPTY_ROOM_TTL_MS`), but empty rooms are never shown publicly.
- Direct rooms are private-link rooms and are not listed publicly. Host
  migration depends on the remaining browsers retaining their full-mesh
  WebRTC connections; if those peers cannot reach one another, the direct room
  cannot elect a replacement.
- Matchmaking and the room browser are first-come, first-served within a
  compatibility key. The relay deliberately has no authentication, built-in
  TLS termination, rate limiting, or production deployment hardening.
