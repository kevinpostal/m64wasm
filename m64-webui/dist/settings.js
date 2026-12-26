var N64WASMSETTINGS = {
    CLOUDSAVEURL: "",
    // Dedicated host[:port][/path]. The UI tries WebTransport first and
    // automatically falls back to a secure WebSocket.
    NETPLAY_SERVER_URL: "netplay.omegaware.ca",
    // Allow custom ROM uploads to relays that explicitly enable their
    // temporary, content-addressed ROM cache.
    // Direct invitation mode uses Trystero's decentralized Nostr signaling.
    // Pin the module so a deployment changes only when this setting changes.
    NETPLAY_SERVERLESS_MODULE_URL:
        "https://cdn.jsdelivr.net/npm/trystero@0.25.3/+esm",
    NETPLAY_SERVERLESS_APP_ID: "n64wasm-netplay-direct-v1",
    // Optional explicit Nostr relay WebSocket URLs. An empty list uses the
    // signaling relays selected by Trystero.
    NETPLAY_SERVERLESS_SIGNALING_RELAYS: [],
    NETPLAY_SERVERLESS_COMPRESSION: true,
    NETPLAY_MAX_DIRECT_ROM_BYTES: 64 * 1024 * 1024,
    SHOWADVANCED: false, //set this to true to enable importing of save files (eep, sra, fla)
    SHOWOPTIONS: false //set this to true to add options for reset and toggling fps
}
