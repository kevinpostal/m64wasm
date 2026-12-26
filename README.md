# m64wasm

m64wasm runs Nintendo 64 games in the browser with multiplayer for up to four players. Play through a direct WebRTC invitation or join a room on a dedicated relay.

[Play m64wasm at m64.omegaware.ca](https://m64.omegaware.ca/)

- [m64-webui](m64-webui/) contains the browser UI, emulator source, prebuilt WebAssembly, and Node.js reference relay.
- [m64-netplayd](m64-netplayd/) contains the Rust netplay daemon with WebTransport and WebSocket support.

## Run locally

From the repository root, serve the prebuilt web app.

```sh
python3 -m http.server 8000 --directory m64-webui/dist
```

Open `http://localhost:8000` and use **Load ROM** to select your own ROM. For dedicated multiplayer, run the relay and use its secure endpoint in the web UI.

```sh
cargo run --locked --release --manifest-path m64-netplayd/Cargo.toml
```

See the [netplay guide](m64-webui/NETPLAY.md) and [daemon README](m64-netplayd/README.md) for connecting players, setting up TLS, and rebuilding the emulator.

## Run tests

```sh
npm --prefix m64-webui/server/netplay install --no-package-lock
node --test m64-webui/test/*.test.js m64-webui/server/netplay/netplay-relay.test.js
cargo test --locked --manifest-path m64-netplayd/Cargo.toml
```
