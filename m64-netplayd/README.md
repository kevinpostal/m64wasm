# netplayd

`netplayd` is the bounded Rust implementation of the dedicated netplay
protocol used by the [m64wasm web UI](../m64-webui/).
It speaks protocol version 7 and provides WebTransport rooms (with a secure
WebSocket fallback) with named player
rosters, host-editable maximum capacity, optional wait-until-full behavior,
late joins, and host-controlled Do Not Disturb approval, plus an optional
temporary-ROM HTTP cache.

The Rust relay adds production-oriented limits that the reference server does
not enforce:

- Maximum connections, rooms, transport message size, and concurrent ROM
  uploads.
- Optional per-client-IP connection limits.
- Bounded per-client outgoing queues. A slow client is disconnected instead
  of consuming unbounded server memory.
- Graceful process shutdown and structured logging.

It is still a single relay shard. Rooms live only in that process and an active
match ends if it restarts. Run multiple independent shards behind a matchmaker
when a single measured shard is no longer sufficient; every room and all of
its transport sessions must remain on the same shard.

## Build and run

```sh
cd m64-netplayd
cargo test
cargo build --release
NETPLAY_ROM_CACHE=1 ./target/release/netplayd
```

### Static musl build

For a self-contained Linux executable, install the musl target and toolchain,
then use the supplied build script:

```sh
rustup target add x86_64-unknown-linux-musl
# Debian/Ubuntu:
sudo apt install musl-tools

./build-musl.sh
file target/x86_64-unknown-linux-musl/release/netplayd
ldd target/x86_64-unknown-linux-musl/release/netplayd
```

The resulting stripped static PIE is written to
`target/x86_64-unknown-linux-musl/release/netplayd`. It does not
depend on the destination server's glibc version or shared Rust libraries.
`ldd` should report `statically linked`.

The default is x86-64. A different Linux musl target can be selected when its
Rust target and cross-linker are installed:

```sh
NETPLAY_RUST_MUSL_TARGET=aarch64-unknown-linux-musl ./build-musl.sh
```

## Command line

`netplayd --help` lists every listener, capacity, ROM-cache, proxy, and logging
option. Command-line values take precedence over their corresponding
environment variables. For example:

```sh
netplayd \
    --host 127.0.0.1 \
    --port 5500 \
    --path /netplay \
    --webtransport-port 5500 \
    --webtransport-cert /etc/letsencrypt/live/netplay.example/fullchain.pem \
    --webtransport-key /etc/letsencrypt/live/netplay.example/privkey.pem \
    --max-connections 4096 \
    --max-rooms 2048 \
    --rom-cache
```

The existing environment variables remain supported, which keeps the example
systemd `EnvironmentFile` deployment compatible.

The default listener is `0.0.0.0:5500`. Important endpoints are:

- WebSocket: `/netplay`
- WebTransport: `https://host:5500/netplay` (when TLS is configured)
- Health/capacity JSON: `/healthz`
- Temporary ROMs: `/netplay/roms/<lowercase-sha256>`

## Capacity configuration

| Variable | Default | Purpose |
| --- | ---: | --- |
| `NETPLAY_HOST` | `0.0.0.0` | Listener IP |
| `NETPLAY_PORT` | `5500` | Listener port |
| `NETPLAY_WEBTRANSPORT_PORT` | `NETPLAY_PORT` | HTTP/3 UDP listener port |
| `NETPLAY_WEBTRANSPORT_CERT` | unset | PEM certificate chain; enables WebTransport when paired with the key |
| `NETPLAY_WEBTRANSPORT_KEY` | unset | PEM private key for the WebTransport certificate |
| `NETPLAY_PATH` | `/netplay` | WebTransport, WebSocket, and auxiliary endpoint prefix |
| `NETPLAY_MAX_CONNECTIONS` | `4096` | Hard simultaneous transport limit |
| `NETPLAY_MAX_CONNECTIONS_PER_IP` | `0` | Per-client-IP limit; zero disables it |
| `NETPLAY_TRUST_PROXY` | `0` | Trust `Forwarded`/`X-Forwarded-For` for client limits |
| `NETPLAY_MAX_ROOMS` | `2048` | Hard in-memory room limit |
| `NETPLAY_CLIENT_QUEUE_CAPACITY` | `256` | Bounded outgoing messages per client |
| `NETPLAY_MAX_WEBSOCKET_MESSAGE_BYTES` | `33554432` | Maximum control/state message |
| `NETPLAY_MAX_CONCURRENT_ROM_UPLOADS` | `4` | Simultaneous buffered ROM uploads |
| `NETPLAY_ROM_CACHE` | disabled | Set to `1` to enable dedicated-mode ROM sharing |
| `NETPLAY_MAX_ROM_BYTES` | `67108864` | Per-ROM upload limit |
| `NETPLAY_ROM_CACHE_BYTES` | `268435456` | Total in-memory ROM cache limit |
| `NETPLAY_ROM_CACHE_TTL_MS` | `1800000` | ROM inactivity expiry |
| `NETPLAY_EMPTY_ROOM_TTL_MS` | `600000` | Empty lobby expiry |

Only enable `NETPLAY_TRUST_PROXY=1` when untrusted clients cannot connect to
the Rust listener directly. Otherwise a client can forge forwarding headers.
The nginx configuration must set `X-Forwarded-For` when this option is enabled.

The global connection limit is deterministic, but it is not a capacity claim.
Load-test the intended release and hardware with realistic 50/60 Hz input
traffic, four-player fan-out, slow clients, and simultaneous 16 MiB initial
state transfers before selecting the production value.

## WebTransport deployment

WebTransport is enabled only when both TLS file variables are present. The
daemon then binds the configured numeric port twice: TCP for HTTP/WebSocket
and UDP for HTTP/3. That is valid and lets one public endpoint support both
transports. The certificate name must match the browser URL and the daemon
user must be able to read the certificate and key.

Make the daemon's UDP listener reachable at the same public hostname and port
as the HTTPS service. If `netplayd` binds the public address directly, this
only means allowing that UDP port through the firewall. Behind NAT or a load
balancer, map public UDP 443 to `NETPLAY_WEBTRANSPORT_PORT` on the daemon while
the existing HTTPS/WebSocket proxy continues using TCP 443. This is transport-
layer UDP routing, not an HTTP or WebSocket proxy rule: traditional HTTP/1
reverse proxies cannot carry HTTP/3 WebTransport. If UDP is unavailable, the
Web UI automatically retries the hostname as `wss://`.

Configure the Web UI with only `host[:port][/path]`, for example
`netplay.example/netplay`. It automatically tries WebTransport first and then
secure WebSocket; the browser adapter supplies HTTPS, WSS, and default port 443
internally. WebTransport accepts both `/` and `NETPLAY_PATH`, allowing a bare
hostname to work without a path. Gameplay uses one reliable ordered
WebTransport stream. In host-paced matches, the relay routes guest `input`
samples tagged with `input_epoch` only to player 1. The host sends a complete
frame to every guest. Ordinary lockstep inputs still reach every other player.
The browsers negotiate this extension within protocol 7. Only
the disposable connection-quality probes use WebTransport datagrams, keeping
their RTT measurement independent of reliable-stream head-of-line delay.

## Verification

```sh
cargo fmt --check
cargo test
cargo clippy --all-targets -- -D warnings
cargo build --release
./build-musl.sh
```

The tests cover room creation/start, maximum-capacity and join-approval rules,
controller input forwarding, binary state forwarding, disconnect behavior, ROM
hashing/lifetime/CORS, compatibility messages, and command-line configuration.
