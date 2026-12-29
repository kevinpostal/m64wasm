# m64wasm

m64wasm adds online multiplayer to the N64Wasm Nintendo 64 emulator. Two to four players can play together from their own browsers using a keyboard, gamepad, or touch controls.

[Play m64wasm on GitHub Pages](https://waveplate.github.io/m64wasm/)

## Play with friends

Use **Load ROM** to open a game you provide, then open **Netplay** in the top right. You can also browse rooms before loading a game.

- **Direct WebRTC** lets you click **Host Direct Game** and share an invite link. The host's browser coordinates the room and can send the ROM directly to guests.
- **Online rooms** lets you browse open rooms, use **Quick Match**, or click **Create Room** and send an invite. Hosts can hide rooms, approve joins with **Do Not Disturb**, and choose whether to wait for every player slot to fill. Guests can use **Load & Join** when the game is available from their browser's local library, the catalog, or the relay's optional ROM cache.

Each browser runs the same game locally. In three- and four-player matches with updated browsers, the host can keep the game moving through guest lag. For each missing guest, the host briefly holds the last input, then releases the controls. Everyone uses the same inputs. Two-player matches and rooms with older clients wait for every player.

The host supplies the starting emulator state and save data, and the room can resynchronize from the host when players' states diverge. The browser keeps a local ROM library and named save states for later sessions. [Netplay guide](m64-webui/NETPLAY.md)

## Repository layout

- **`m64-webui/`** holds the browser client, emulator source, prebuilt WebAssembly, and Node.js reference relay. [Web UI guide](m64-webui/README.md)
- **`m64-netplayd/`** holds the Rust daemon for dedicated rooms and the optional temporary ROM cache. Browsers connect over WebTransport or fall back to secure WebSocket. [Daemon guide](m64-netplayd/README.md)

GitHub Pages serves the prebuilt `m64-webui/dist/` files from the `gh-pages` branch. Online rooms connect to the separate netplay relay.

## Local development

Serve the prebuilt web UI from the repository root.

```sh
python3 -m http.server 8000 --directory m64-webui/dist
```

Open `http://localhost:8000` and choose **Load ROM**. For dedicated relay development, start `netplayd` in a second terminal.

```sh
cargo run --locked --release --manifest-path m64-netplayd/Cargo.toml
```

The web UI defaults to `netplay.omegaware.ca`. To test against your own daemon, open **Netplay → Connection settings** and enter its TLS-enabled endpoint, such as `netplay.example/netplay`, in the **Netplay server** field. The netplay guide also covers rebuilding the emulator with Emscripten. [Daemon TLS setup](m64-netplayd/README.md#webtransport-deployment) · [Emulator build instructions](m64-webui/NETPLAY.md#build)

## Run tests

Use Node 24 and Rust for the regression suites, including the loopback tests:

```sh
npm ci --prefix tools/coverage
npm --prefix m64-webui/server/netplay install --no-package-lock
node --test m64-webui/test/*.test.js m64-webui/server/netplay/netplay-relay.test.js m64-webui/server/netplay/netplay-relay.unit.test.js
cargo test --locked --manifest-path m64-netplayd/Cargo.toml
```

The [WebAssembly workflow](.github/workflows/wasm.yml) runs Web UI regressions and builds the emulator from source with Emscripten 2.0.7 on pull requests and pushes to `main`.

Run the [repository-wide coverage workflow](.github/workflows/unit-coverage.yml) manually to audit additional targets. With Python 3.12, Clang/LLVM 18, CMake and Ninja, run the web and native collectors from the repository root:

```sh
export COVERAGE_DIR="$(mktemp -d)"
python3 -m unittest discover -s tools/coverage -p 'test_*.py'
python3 tools/coverage/run.py inventory
python3 tools/coverage/run.py collect web
python3 tools/coverage/run.py collect native
```

The full coverage audit also collects PHP, Rust, ISA, shader and script evidence. Run `python3 tools/coverage/run.py check` with all seven reports from the same revision in `$COVERAGE_DIR`. See `summary.md` for misses and unmeasured builds. Exit code 1 reports incomplete coverage. Exit code 2 reports missing or invalid evidence.

## Credits

m64wasm builds on Neil Barkhina's N64Wasm. [Upstream repository](https://github.com/nbarkhina/N64Wasm) · [Web UI license](m64-webui/LICENSE) · [Daemon license](m64-netplayd/LICENSE)
