use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{
        ConnectInfo, Path, State,
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{any, get},
};
use bytes::Bytes;
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Semaphore, mpsc};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;
use wtransport::{Endpoint, Identity, ServerConfig as WebTransportServerConfig, VarInt};

const PROTOCOL_VERSION: i64 = 7;
const MIN_PLAYERS: u8 = 2;
const MAX_PLAYERS: u8 = 4;
const MAX_JSON_BYTES: usize = 64 * 1024;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const WEBTRANSPORT_PREFACE: &[u8; 5] = b"N64W\x01";
const WEBTRANSPORT_TEXT_FRAME: u8 = 1;
const WEBTRANSPORT_BINARY_FRAME: u8 = 2;
const MAX_WEBTRANSPORT_PROBE_BYTES: usize = 512;

type ConnectionId = u64;
type RoomId = u64;

const CONTROL_TYPES: &[&str] = &[
    "hello",
    "peer_ready",
    "input",
    "state_hash",
    "checkpoint_digest",
    "checkpoint_confirm",
    "checkpoint_ready",
    "quality_report",
    "desync",
    "state_sync_ack",
    "state_transfer_start",
    "pause",
    "resume",
    "rom_ready",
    "room_restart",
    "error",
];

const HOST_ONLY_TYPES: &[&str] = &[
    "checkpoint_confirm",
    "desync",
    "pause",
    "resume",
    "room_restart",
];

const HOST_DIRECTED_TYPES: &[&str] = &[
    "state_hash",
    "state_sync_ack",
    "checkpoint_digest",
    "checkpoint_ready",
    "rom_ready",
];

const STALE_LOBBY_TYPES: &[&str] = &[
    "hello",
    "peer_ready",
    "input",
    "state_hash",
    "checkpoint_digest",
    "checkpoint_confirm",
    "checkpoint_ready",
    "desync",
    "state_sync_ack",
    "state_transfer_start",
    "pause",
    "resume",
];

#[derive(Debug, Parser)]
#[command(
    name = "netplayd",
    version,
    about = "N64Wasm dedicated netplay relay",
    long_about = "A bounded WebTransport/WebSocket netplay relay and temporary ROM cache for N64Wasm.",
    next_line_help = true
)]
struct Cli {
    /// Listener IP address.
    #[arg(
        long,
        env = "NETPLAY_HOST",
        default_value = "0.0.0.0",
        value_name = "IP"
    )]
    host: IpAddr,

    /// Listener TCP port.
    #[arg(
        long,
        env = "NETPLAY_PORT",
        default_value_t = 5500,
        value_name = "PORT"
    )]
    port: u16,

    /// UDP port for HTTP/3 WebTransport. Defaults to --port.
    #[arg(long, env = "NETPLAY_WEBTRANSPORT_PORT", value_name = "PORT")]
    webtransport_port: Option<u16>,

    /// PEM certificate chain for WebTransport TLS. Requires --webtransport-key.
    #[arg(long, env = "NETPLAY_WEBTRANSPORT_CERT", value_name = "FILE")]
    webtransport_cert: Option<PathBuf>,

    /// PEM private key for WebTransport TLS. Requires --webtransport-cert.
    #[arg(long, env = "NETPLAY_WEBTRANSPORT_KEY", value_name = "FILE")]
    webtransport_key: Option<PathBuf>,

    /// WebTransport/WebSocket path and prefix for auxiliary HTTP endpoints.
    #[arg(
        long,
        env = "NETPLAY_PATH",
        default_value = "/netplay",
        value_name = "PATH"
    )]
    path: String,

    /// Enable the dedicated-mode temporary ROM cache.
    #[arg(long, env = "NETPLAY_ROM_CACHE", value_parser = boolish_value)]
    rom_cache: bool,

    /// Maximum bytes accepted in one ROM upload.
    #[arg(
        long,
        env = "NETPLAY_MAX_ROM_BYTES",
        default_value_t = 64 * 1024 * 1024,
        value_name = "BYTES"
    )]
    max_rom_bytes: usize,

    /// Maximum total bytes retained in the in-memory ROM cache.
    #[arg(
        long,
        env = "NETPLAY_ROM_CACHE_BYTES",
        default_value_t = 256 * 1024 * 1024,
        value_name = "BYTES"
    )]
    rom_cache_bytes: usize,

    /// Remove ROMs after this many milliseconds without access.
    #[arg(
        long,
        env = "NETPLAY_ROM_CACHE_TTL_MS",
        default_value_t = 30 * 60 * 1000,
        value_name = "MILLISECONDS"
    )]
    rom_cache_ttl_ms: u64,

    /// Remove abandoned empty lobbies after this many milliseconds.
    #[arg(
        long,
        env = "NETPLAY_EMPTY_ROOM_TTL_MS",
        default_value_t = 10 * 60 * 1000,
        value_name = "MILLISECONDS"
    )]
    empty_room_ttl_ms: u64,

    /// Hard limit on simultaneous WebTransport and WebSocket connections.
    #[arg(
        long,
        env = "NETPLAY_MAX_CONNECTIONS",
        default_value_t = 4096,
        value_name = "COUNT"
    )]
    max_connections: usize,

    /// Per-client-IP connection limit; zero disables it.
    #[arg(
        long,
        env = "NETPLAY_MAX_CONNECTIONS_PER_IP",
        default_value_t = 0,
        value_name = "COUNT"
    )]
    max_connections_per_ip: usize,

    /// Trust Forwarded and X-Forwarded-For headers from the reverse proxy.
    #[arg(long, env = "NETPLAY_TRUST_PROXY", value_parser = boolish_value)]
    trust_proxy: bool,

    /// Hard limit on rooms retained by this relay shard.
    #[arg(
        long,
        env = "NETPLAY_MAX_ROOMS",
        default_value_t = 2048,
        value_name = "COUNT"
    )]
    max_rooms: usize,

    /// Bounded outgoing message queue length for each client.
    #[arg(
        long,
        env = "NETPLAY_CLIENT_QUEUE_CAPACITY",
        default_value_t = 256,
        value_name = "COUNT"
    )]
    client_queue_capacity: usize,

    /// Maximum WebSocket or framed WebTransport message size in bytes.
    #[arg(
        long,
        env = "NETPLAY_MAX_WEBSOCKET_MESSAGE_BYTES",
        default_value_t = 32 * 1024 * 1024,
        value_name = "BYTES"
    )]
    max_websocket_message_bytes: usize,

    /// Maximum number of ROM request bodies buffered concurrently.
    #[arg(
        long,
        env = "NETPLAY_MAX_CONCURRENT_ROM_UPLOADS",
        default_value_t = 4,
        value_name = "COUNT"
    )]
    max_concurrent_rom_uploads: usize,

    /// Tracing filter, for example "info" or "netplayd=debug".
    #[arg(
        long,
        env = "RUST_LOG",
        default_value = "info",
        value_name = "FILTER",
        value_parser = valid_log_filter
    )]
    log_filter: String,
}

#[derive(Clone, Debug)]
struct Config {
    listen: SocketAddr,
    webtransport_listen: SocketAddr,
    webtransport_identity: Option<(PathBuf, PathBuf)>,
    path: String,
    rom_cache_enabled: bool,
    max_rom_bytes: usize,
    max_rom_cache_bytes: usize,
    rom_cache_ttl: Duration,
    empty_room_ttl: Duration,
    max_connections: usize,
    max_connections_per_ip: usize,
    trust_proxy: bool,
    max_rooms: usize,
    client_queue_capacity: usize,
    max_websocket_message_bytes: usize,
    max_concurrent_rom_uploads: usize,
}

impl Config {
    fn from_cli(cli: &Cli) -> Result<Self, String> {
        let listen = SocketAddr::new(cli.host, cli.port);
        let webtransport_listen =
            SocketAddr::new(cli.host, cli.webtransport_port.unwrap_or(cli.port));
        let webtransport_identity = match (&cli.webtransport_cert, &cli.webtransport_key) {
            (Some(cert), Some(key)) => Some((cert.clone(), key.clone())),
            (None, None) => None,
            _ => {
                return Err(
                    "--webtransport-cert and --webtransport-key must be provided together".into(),
                );
            }
        };
        let mut path = cli.path.clone();
        if !path.starts_with('/') {
            path.insert(0, '/');
        }
        while path.len() > 1 && path.ends_with('/') {
            path.pop();
        }
        if path == "/" {
            return Err(
                "--path cannot be / because netplayd reserves that route for health checks".into(),
            );
        }
        let config = Self {
            listen,
            webtransport_listen,
            webtransport_identity,
            path,
            rom_cache_enabled: cli.rom_cache,
            max_rom_bytes: cli.max_rom_bytes,
            max_rom_cache_bytes: cli.rom_cache_bytes,
            rom_cache_ttl: Duration::from_millis(cli.rom_cache_ttl_ms),
            empty_room_ttl: Duration::from_millis(cli.empty_room_ttl_ms),
            max_connections: cli.max_connections,
            // Disabled by default because a reverse proxy otherwise makes every
            // browser appear to share the proxy's loopback address.
            max_connections_per_ip: cli.max_connections_per_ip,
            trust_proxy: cli.trust_proxy,
            max_rooms: cli.max_rooms,
            client_queue_capacity: cli.client_queue_capacity,
            max_websocket_message_bytes: cli.max_websocket_message_bytes,
            max_concurrent_rom_uploads: cli.max_concurrent_rom_uploads,
        };
        if config.max_connections == 0
            || config.max_rooms == 0
            || config.client_queue_capacity == 0
            || config.max_websocket_message_bytes == 0
            || config.max_rom_bytes == 0
            || config.max_rom_cache_bytes == 0
            || config.max_concurrent_rom_uploads == 0
        {
            return Err("netplay capacity limits must be greater than zero".into());
        }
        Ok(config)
    }
}

fn valid_log_filter(value: &str) -> Result<String, String> {
    EnvFilter::try_new(value)
        .map(|_| value.to_owned())
        .map_err(|error| error.to_string())
}

fn boolish_value(value: &str) -> Result<bool, String> {
    match value.to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" => Ok(false),
        _ => Err("expected one of: 1, 0, true, false, yes, no, on, off".into()),
    }
}

#[derive(Clone)]
struct AppState {
    inner: Arc<Inner>,
}

struct Inner {
    config: Config,
    relay: Mutex<RelayState>,
    upload_slots: Arc<Semaphore>,
}

impl AppState {
    fn new(config: Config) -> Self {
        Self {
            inner: Arc::new(Inner {
                upload_slots: Arc::new(Semaphore::new(config.max_concurrent_rom_uploads)),
                config,
                relay: Mutex::new(RelayState::default()),
            }),
        }
    }

    fn config(&self) -> &Config {
        &self.inner.config
    }

    fn request_ip(&self, address: SocketAddr, headers: &HeaderMap) -> IpAddr {
        if self.config().trust_proxy {
            forwarded_ip(headers).unwrap_or_else(|| address.ip())
        } else {
            address.ip()
        }
    }

    fn register(
        &self,
        ip: IpAddr,
        sender: mpsc::Sender<Outbound>,
    ) -> Result<ConnectionId, &'static str> {
        let mut relay = self.inner.relay.lock();
        relay.expire(self.config());
        if relay.clients.len() >= self.config().max_connections {
            return Err("This netplay relay is at its connection limit.");
        }
        let ip_connections = relay.connections_by_ip.get(&ip).copied().unwrap_or(0);
        if self.config().max_connections_per_ip > 0
            && ip_connections >= self.config().max_connections_per_ip
        {
            return Err("This network has reached the relay's per-IP connection limit.");
        }
        let connection_id = relay.next_connection_id;
        relay.next_connection_id = relay.next_connection_id.saturating_add(1);
        relay.clients.insert(connection_id, Client { sender, ip });
        relay.peers.insert(connection_id, Peer::default());
        *relay.connections_by_ip.entry(ip).or_insert(0) += 1;
        Ok(connection_id)
    }

    fn registration_available(&self, ip: IpAddr) -> bool {
        let mut relay = self.inner.relay.lock();
        relay.expire(self.config());
        if relay.clients.len() >= self.config().max_connections {
            return false;
        }
        self.config().max_connections_per_ip == 0
            || relay.connections_by_ip.get(&ip).copied().unwrap_or(0)
                < self.config().max_connections_per_ip
    }

    fn process(&self, connection_id: ConnectionId, message: Incoming) {
        let mut relay = self.inner.relay.lock();
        relay.expire(self.config());
        let deliveries = match message {
            Incoming::Text(text) => relay.handle_text(connection_id, text, self.config()),
            Incoming::Binary(bytes) => relay.handle_binary(connection_id, bytes),
            Incoming::Ping(bytes) => vec![Delivery::one(connection_id, Outbound::Pong(bytes))],
        };
        // Enqueue the entire broadcast before processing another client. A
        // guest can send fresh input as soon as it receives the host's resume.
        Self::dispatch(&mut relay, deliveries);
    }

    fn disconnect(&self, connection_id: ConnectionId) {
        let mut relay = self.inner.relay.lock();
        let deliveries = relay.disconnect_client(connection_id);
        Self::dispatch(&mut relay, deliveries);
    }

    fn dispatch(relay: &mut RelayState, deliveries: Vec<Delivery>) {
        let mut pending: VecDeque<Delivery> = deliveries.into();
        while let Some(delivery) = pending.pop_front() {
            for connection_id in delivery.targets {
                let Some(client) = relay.clients.get(&connection_id) else {
                    continue;
                };
                if client.sender.try_send(delivery.payload.clone()).is_err() {
                    warn!(connection_id, "disconnecting slow or closed client");
                    let cleanup = relay.disconnect_client(connection_id);
                    pending.extend(cleanup);
                }
            }
        }
    }
}

#[derive(Default)]
struct RelayState {
    next_connection_id: ConnectionId,
    next_room_id: RoomId,
    next_join_request_id: u64,
    clients: HashMap<ConnectionId, Client>,
    connections_by_ip: HashMap<IpAddr, usize>,
    peers: HashMap<ConnectionId, Peer>,
    rooms: BTreeMap<RoomId, Room>,
    rom_cache: HashMap<String, RomEntry>,
    rom_cache_bytes: usize,
}

struct Client {
    sender: mpsc::Sender<Outbound>,
    ip: IpAddr,
}

#[derive(Clone, Copy, Default)]
struct Peer {
    room: Option<RoomId>,
    player: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RoomState {
    Lobby,
    Running,
}

struct Room {
    players: BTreeMap<u8, ConnectionId>,
    player_names: BTreeMap<u8, String>,
    match_key: String,
    name: String,
    hidden: bool,
    game_name: String,
    rom_hash: String,
    max_players: u8,
    input_delay: i64,
    wait_for_full: bool,
    approval_required: bool,
    pending_joins: BTreeMap<u64, PendingJoin>,
    empty_since: Option<Instant>,
    state: RoomState,
}

struct PendingJoin {
    connection_id: ConnectionId,
    message: Value,
}

struct RomEntry {
    bytes: Bytes,
    last_access: Instant,
}

enum Incoming {
    Text(String),
    Binary(Bytes),
    Ping(Bytes),
}

#[derive(Clone)]
enum Outbound {
    Text(String),
    Binary(Bytes),
    Pong(Bytes),
}

impl Outbound {
    fn websocket_message(&self) -> WsMessage {
        match self {
            Self::Text(text) => WsMessage::Text(text.clone().into()),
            Self::Binary(bytes) => WsMessage::Binary(bytes.clone()),
            Self::Pong(bytes) => WsMessage::Pong(bytes.clone()),
        }
    }
}

struct Delivery {
    targets: Vec<ConnectionId>,
    payload: Outbound,
}

impl Delivery {
    fn one(target: ConnectionId, payload: Outbound) -> Self {
        Self {
            targets: vec![target],
            payload,
        }
    }

    fn json_one(target: ConnectionId, value: Value) -> Self {
        Self::one(target, Outbound::Text(value.to_string()))
    }

    fn json_many(targets: Vec<ConnectionId>, value: Value) -> Self {
        Self {
            targets,
            payload: Outbound::Text(value.to_string()),
        }
    }
}

impl RelayState {
    fn expire(&mut self, config: &Config) {
        let now = Instant::now();
        self.rooms.retain(|_, room| {
            room.empty_since
                .is_none_or(|empty_since| now.duration_since(empty_since) <= config.empty_room_ttl)
        });
        let expired: Vec<String> = self
            .rom_cache
            .iter()
            .filter(|(_, entry)| now.duration_since(entry.last_access) > config.rom_cache_ttl)
            .map(|(hash, _)| hash.clone())
            .collect();
        for hash in expired {
            if let Some(entry) = self.rom_cache.remove(&hash) {
                self.rom_cache_bytes = self.rom_cache_bytes.saturating_sub(entry.bytes.len());
            }
        }
    }

    fn connected_players(room: &Room) -> Vec<u8> {
        room.players.keys().copied().collect()
    }

    fn room_summary(&self, room_id: RoomId) -> Value {
        let room = &self.rooms[&room_id];
        let player_slots = Self::connected_players(room);
        let player_list: Vec<Value> = player_slots
            .iter()
            .map(|player| {
                json!({
                    "player": player,
                    "name": room.player_names.get(player)
                        .cloned()
                        .unwrap_or_else(|| format!("Player_{player}"))
                })
            })
            .collect();
        json!({
            "room": room_id,
            "room_name": room.name,
            "hidden": room.hidden,
            "game_name": room.game_name,
            "rom_hash": room.rom_hash,
            "rom_available": self.rom_cache.contains_key(&room.rom_hash),
            "players": player_slots.len(),
            "player_slots": player_slots,
            "player_list": player_list,
            "max_players": room.max_players,
            "input_delay": room.input_delay,
            "wait_for_full": room.wait_for_full,
            "approval_required": room.approval_required,
            "status": if room.state == RoomState::Lobby { "lobby" } else { "running" }
        })
    }

    fn room_targets(&self, room_id: RoomId, except: Option<ConnectionId>) -> Vec<ConnectionId> {
        self.rooms
            .get(&room_id)
            .map(|room| {
                room.players
                    .values()
                    .copied()
                    .filter(|connection_id| Some(*connection_id) != except)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn publish_room_update(&self, room_id: RoomId) -> Delivery {
        let targets = self.room_targets(room_id, None);
        let mut summary = self.room_summary(room_id);
        summary["type"] = Value::String("room_update".into());
        Delivery::json_many(targets, summary)
    }

    fn start_room(&mut self, room_id: RoomId) -> Option<Delivery> {
        let room = self.rooms.get(&room_id)?;
        let player_count = room.players.len();
        if room.state != RoomState::Lobby
            || player_count < usize::from(MIN_PLAYERS)
            || (room.wait_for_full && player_count < usize::from(room.max_players))
        {
            return None;
        }
        self.rooms.get_mut(&room_id).unwrap().state = RoomState::Running;
        let mut started = self.room_summary(room_id);
        started["type"] = Value::String("room_started".into());
        Some(Delivery::json_many(
            self.room_targets(room_id, None),
            started,
        ))
    }

    fn error(connection_id: ConnectionId, message: impl Into<String>) -> Delivery {
        Delivery::json_one(
            connection_id,
            json!({ "type": "error", "message": message.into() }),
        )
    }

    fn handle_text(
        &mut self,
        connection_id: ConnectionId,
        text: String,
        config: &Config,
    ) -> Vec<Delivery> {
        if text.len() > MAX_JSON_BYTES {
            return vec![Self::error(connection_id, "JSON message is too large.")];
        }
        let Ok(message) = serde_json::from_str::<Value>(&text) else {
            return vec![Self::error(connection_id, "Malformed JSON message.")];
        };
        let Some(message_type) = message.get("type").and_then(Value::as_str) else {
            return vec![Self::error(connection_id, "Unknown message type.")];
        };
        match message_type {
            "room_list_request" => self.list_rooms(connection_id, &message),
            "room_info_request" => self.room_info(connection_id, &message),
            "latency_ping" => self.latency_ping(connection_id, &message),
            "room_join" => self.join_room(connection_id, &message, config),
            "room_settings" => self.update_room_settings(connection_id, &message),
            "join_decision" => self.decide_join(connection_id, &message),
            "player_settings" => self.update_player_settings(connection_id, &message),
            "player_move" => self.move_player(connection_id, &message),
            "room_rom_change" => self.change_room_rom(connection_id, &message),
            control if CONTROL_TYPES.contains(&control) => {
                self.forward_json(connection_id, message)
            }
            _ => vec![Self::error(connection_id, "Unknown message type.")],
        }
    }

    fn latency_ping(&self, connection_id: ConnectionId, message: &Value) -> Vec<Delivery> {
        let valid_id = message
            .get("id")
            .and_then(Value::as_i64)
            .is_some_and(|id| id.abs() <= MAX_SAFE_INTEGER);
        let valid_sent_at = message
            .get("sent_at")
            .and_then(Value::as_f64)
            .is_some_and(f64::is_finite);
        if !valid_id || !valid_sent_at {
            return vec![Self::error(connection_id, "Latency probe is invalid.")];
        }
        vec![Delivery::json_one(
            connection_id,
            json!({
                "type": "latency_pong",
                "id": message["id"],
                "sent_at": message["sent_at"]
            }),
        )]
    }

    fn list_rooms(&self, connection_id: ConnectionId, message: &Value) -> Vec<Delivery> {
        if message.get("protocol").and_then(Value::as_i64) != Some(PROTOCOL_VERSION) {
            return vec![Self::error(
                connection_id,
                "Unsupported netplay protocol version. Refresh the page so the browser and relay use the same release.",
            )];
        }
        let requested_key = valid_match_key(message.get("match_key"))
            .then(|| message["match_key"].as_str().unwrap());
        let mut rooms = Vec::new();
        for (&room_id, room) in &self.rooms {
            if room.hidden || room.players.is_empty() || next_player_slot(room).is_none() {
                continue;
            }
            let mut summary = self.room_summary(room_id);
            summary["match_key"] = Value::String(room.match_key.clone());
            if let Some(match_key) = requested_key {
                summary["compatible"] = Value::Bool(room.match_key == match_key);
            }
            rooms.push(summary);
        }
        vec![Delivery::json_one(
            connection_id,
            json!({ "type": "room_list", "rooms": rooms }),
        )]
    }

    fn room_info(&self, connection_id: ConnectionId, message: &Value) -> Vec<Delivery> {
        if message.get("protocol").and_then(Value::as_i64) != Some(PROTOCOL_VERSION) {
            return vec![Self::error(
                connection_id,
                "Unsupported netplay protocol version.",
            )];
        }
        let Some(room_id) = safe_positive_integer(message.get("room")) else {
            return vec![Self::error(
                connection_id,
                "Room ID must be a positive integer.",
            )];
        };
        let Some(room) = self.rooms.get(&room_id) else {
            return vec![Self::error(connection_id, "Room does not exist.")];
        };
        if next_player_slot(room).is_none() {
            return vec![Self::error(
                connection_id,
                "That room is not accepting players.",
            )];
        }
        let mut summary = self.room_summary(room_id);
        summary["match_key"] = Value::String(room.match_key.clone());
        summary["type"] = Value::String("room_info".into());
        vec![Delivery::json_one(connection_id, summary)]
    }

    fn join_room(
        &mut self,
        connection_id: ConnectionId,
        message: &Value,
        config: &Config,
    ) -> Vec<Delivery> {
        if message.get("protocol").and_then(Value::as_i64) != Some(PROTOCOL_VERSION) {
            return vec![Self::error(
                connection_id,
                "Unsupported netplay protocol version. Refresh the page so the browser and relay use the same release.",
            )];
        }
        if self
            .peers
            .get(&connection_id)
            .is_some_and(|peer| peer.room.is_some())
        {
            return vec![Self::error(
                connection_id,
                "This socket already joined a room.",
            )];
        }
        if message.get("player_name").is_some() && !valid_player_name(message.get("player_name")) {
            return vec![Self::error(connection_id, "Player name is invalid.")];
        }
        if message.get("matchmake").and_then(Value::as_bool) == Some(true) {
            if let Some(error) = validate_creation(message) {
                return vec![Self::error(connection_id, error)];
            }
            let max_players = valid_max_players(message.get("max_players")).unwrap_or(MAX_PLAYERS);
            let match_key = message["match_key"].as_str().unwrap();
            let available = self.rooms.iter().find_map(|(&room_id, room)| {
                (room.match_key == match_key
                    && room.max_players == max_players
                    && next_player_slot(room).is_some())
                .then_some((room_id, !room.players.is_empty()))
            });
            return match available {
                Some((room_id, true)) => {
                    self.request_or_add_client(connection_id, room_id, message)
                }
                Some((room_id, false)) => self.add_host(connection_id, room_id, message),
                None => self.create_room(connection_id, message, config),
            };
        }
        if message.get("create").and_then(Value::as_bool) == Some(true) {
            if let Some(error) = validate_creation(message) {
                return vec![Self::error(connection_id, error)];
            }
            return self.create_room(connection_id, message, config);
        }

        let Some(room_id) = safe_positive_integer(message.get("room")) else {
            return vec![Self::error(
                connection_id,
                "Room ID must be a positive integer.",
            )];
        };
        let Some(room) = self.rooms.get(&room_id) else {
            return vec![Self::error(connection_id, "Room does not exist.")];
        };
        let joining_key = message
            .get("match_key")
            .and_then(Value::as_str)
            .unwrap_or("");
        if room.match_key != joining_key {
            return vec![Self::error(
                connection_id,
                format!(
                    "Room compatibility does not match: {}",
                    match_key_error(&room.match_key, joining_key)
                ),
            )];
        }
        if room.players.is_empty() {
            self.add_host(connection_id, room_id, message)
        } else {
            self.request_or_add_client(connection_id, room_id, message)
        }
    }

    fn create_room(
        &mut self,
        connection_id: ConnectionId,
        message: &Value,
        config: &Config,
    ) -> Vec<Delivery> {
        if self.rooms.len() >= config.max_rooms {
            return vec![Self::error(
                connection_id,
                "This netplay relay is at its room limit.",
            )];
        }
        let room_id = self.next_room_id.max(1);
        self.next_room_id = room_id.saturating_add(1);
        let max_players = valid_max_players(message.get("max_players")).unwrap_or(MAX_PLAYERS);
        let room = Room {
            players: BTreeMap::from([(1, connection_id)]),
            player_names: BTreeMap::from([(1, player_name(message, 1))]),
            match_key: message["match_key"].as_str().unwrap().into(),
            name: message
                .get("room_name")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Room_{room_id}")),
            hidden: message.get("hidden").and_then(Value::as_bool) == Some(true),
            game_name: message["game_name"].as_str().unwrap().trim().into(),
            rom_hash: message["rom_hash"].as_str().unwrap().into(),
            max_players,
            input_delay: message["input_delay"].as_i64().unwrap(),
            wait_for_full: message
                .get("wait_for_full")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            approval_required: message
                .get("approval_required")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            pending_joins: BTreeMap::new(),
            empty_since: None,
            state: RoomState::Lobby,
        };
        self.rooms.insert(room_id, room);
        self.peers.insert(
            connection_id,
            Peer {
                room: Some(room_id),
                player: 1,
            },
        );
        let mut joined = self.room_summary(room_id);
        joined["type"] = Value::String("room_join".into());
        joined["role"] = Value::String("host".into());
        joined["player"] = Value::from(1);
        vec![
            Delivery::json_one(connection_id, joined),
            self.publish_room_update(room_id),
        ]
    }

    fn add_host(
        &mut self,
        connection_id: ConnectionId,
        room_id: RoomId,
        message: &Value,
    ) -> Vec<Delivery> {
        let room = self.rooms.get_mut(&room_id).unwrap();
        room.empty_since = None;
        room.players.insert(1, connection_id);
        room.player_names.insert(1, player_name(message, 1));
        self.peers.insert(
            connection_id,
            Peer {
                room: Some(room_id),
                player: 1,
            },
        );
        let mut joined = self.room_summary(room_id);
        joined["type"] = Value::String("room_join".into());
        joined["role"] = Value::String("host".into());
        joined["player"] = Value::from(1);
        vec![
            Delivery::json_one(connection_id, joined),
            self.publish_room_update(room_id),
        ]
    }

    fn request_or_add_client(
        &mut self,
        connection_id: ConnectionId,
        room_id: RoomId,
        message: &Value,
    ) -> Vec<Delivery> {
        if !self.rooms[&room_id].approval_required {
            return self.add_client(connection_id, room_id, message);
        }
        if self.rooms[&room_id]
            .pending_joins
            .values()
            .any(|pending| pending.connection_id == connection_id)
        {
            return vec![Self::error(
                connection_id,
                "A join request is already pending.",
            )];
        }
        let request_id = self.next_join_request_id.max(1);
        self.next_join_request_id = request_id.saturating_add(1);
        self.rooms.get_mut(&room_id).unwrap().pending_joins.insert(
            request_id,
            PendingJoin {
                connection_id,
                message: message.clone(),
            },
        );
        let mut pending = self.room_summary(room_id);
        pending["type"] = Value::String("join_pending".into());
        pending["request_id"] = Value::from(request_id);
        let host = self.rooms[&room_id].players.get(&1).copied();
        let requested_name = player_name(message, self.rooms[&room_id].players.len() as u8 + 1);
        let mut deliveries = vec![Delivery::json_one(connection_id, pending)];
        if let Some(host) = host {
            deliveries.push(Delivery::json_one(
                host,
                json!({
                    "type": "join_request",
                    "request_id": request_id,
                    "room": room_id,
                    "player_name": requested_name
                }),
            ));
        }
        deliveries
    }

    fn decide_join(&mut self, connection_id: ConnectionId, message: &Value) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(
                connection_id,
                "Only the host may approve players.",
            )];
        };
        if peer.player != 1 {
            return vec![Self::error(
                connection_id,
                "Only the host may approve players.",
            )];
        }
        let Some(request_id) = message
            .get("request_id")
            .and_then(Value::as_u64)
            .filter(|id| *id > 0 && *id <= MAX_SAFE_INTEGER as u64)
        else {
            return vec![Self::error(connection_id, "Join decision is invalid.")];
        };
        let Some(approved) = message.get("approved").and_then(Value::as_bool) else {
            return vec![Self::error(connection_id, "Join decision is invalid.")];
        };
        let Some(pending) = self
            .rooms
            .get_mut(&room_id)
            .and_then(|room| room.pending_joins.remove(&request_id))
        else {
            return vec![Self::error(
                connection_id,
                "That join request is no longer pending.",
            )];
        };
        let mut deliveries = vec![Delivery::json_one(
            connection_id,
            json!({
                "type": "join_resolved",
                "request_id": request_id,
                "approved": approved
            }),
        )];
        if !approved {
            deliveries.push(Delivery::json_one(
                pending.connection_id,
                json!({
                    "type": "join_resolved",
                    "request_id": request_id,
                    "approved": false,
                    "message": "The host declined your join request."
                }),
            ));
            deliveries.push(Self::error(
                pending.connection_id,
                "The host declined your join request.",
            ));
        } else if self.clients.contains_key(&pending.connection_id) {
            deliveries.extend(self.add_client(pending.connection_id, room_id, &pending.message));
        }
        deliveries
    }

    fn add_client(
        &mut self,
        connection_id: ConnectionId,
        room_id: RoomId,
        message: &Value,
    ) -> Vec<Delivery> {
        let Some(player) = self.rooms.get(&room_id).and_then(next_player_slot) else {
            return vec![Self::error(connection_id, "Room is full.")];
        };
        let was_running = self.rooms[&room_id].state == RoomState::Running;
        let previous_targets = self.room_targets(room_id, None);
        let room = self.rooms.get_mut(&room_id).unwrap();
        if was_running {
            room.state = RoomState::Lobby;
        }
        room.players.insert(player, connection_id);
        room.player_names
            .insert(player, player_name(message, player));
        self.peers.insert(
            connection_id,
            Peer {
                room: Some(room_id),
                player,
            },
        );
        let mut joined = self.room_summary(room_id);
        joined["type"] = Value::String("room_join".into());
        joined["role"] = Value::String("client".into());
        joined["player"] = Value::from(player);
        let mut deliveries = Vec::new();
        if was_running {
            deliveries.push(Delivery::json_many(
                previous_targets,
                json!({ "type": "pause", "reason": "player_joining" }),
            ));
        }
        deliveries.extend([
            Delivery::json_one(connection_id, joined),
            self.publish_room_update(room_id),
        ]);
        if let Some(started) = self.start_room(room_id) {
            deliveries.push(started);
        }
        deliveries
    }

    fn update_room_settings(
        &mut self,
        connection_id: ConnectionId,
        message: &Value,
    ) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(connection_id, "Join a room first.")];
        };
        if peer.player != 1 {
            return vec![Self::error(
                connection_id,
                "Only the host may change room settings.",
            )];
        }
        let Some(name) = message.get("room_name").and_then(Value::as_str) else {
            return vec![Self::error(connection_id, "Room name is required.")];
        };
        if !valid_room_name(name) {
            return vec![Self::error(
                connection_id,
                "Room names may contain letters, numbers, spaces, and underscores.",
            )];
        }
        let Some(hidden) = message.get("hidden").and_then(Value::as_bool) else {
            return vec![Self::error(
                connection_id,
                "Hidden-room setting is invalid.",
            )];
        };
        let wait_for_full = match message.get("wait_for_full") {
            Some(value) => match value.as_bool() {
                Some(value) => value,
                None => {
                    return vec![Self::error(
                        connection_id,
                        "Room policy setting is invalid.",
                    )];
                }
            },
            None => self.rooms[&room_id].wait_for_full,
        };
        let approval_required = match message.get("approval_required") {
            Some(value) => match value.as_bool() {
                Some(value) => value,
                None => {
                    return vec![Self::error(
                        connection_id,
                        "Room policy setting is invalid.",
                    )];
                }
            },
            None => self.rooms[&room_id].approval_required,
        };
        let max_players = if message.get("max_players").is_none() {
            self.rooms[&room_id].max_players
        } else {
            let Some(max_players) = valid_max_players(message.get("max_players")) else {
                return vec![Self::error(
                    connection_id,
                    "Room size must be between 2 and 4 players.",
                )];
            };
            max_players
        };
        let highest_player = self.rooms[&room_id]
            .players
            .keys()
            .next_back()
            .copied()
            .unwrap_or(1);
        if max_players < highest_player {
            return vec![Self::error(
                connection_id,
                "Room size cannot exclude a connected player slot.",
            )];
        }
        let room = self.rooms.get_mut(&room_id).unwrap();
        let was_running = room.state == RoomState::Running;
        room.name = name.to_owned();
        room.hidden = hidden;
        room.max_players = max_players;
        room.wait_for_full = wait_for_full;
        room.approval_required = approval_required;
        let player_count = room.players.len();
        if was_running && wait_for_full && player_count < usize::from(max_players) {
            room.state = RoomState::Lobby;
        }
        let should_pause = was_running && wait_for_full && player_count < usize::from(max_players);
        let mut deliveries = Vec::new();
        if should_pause {
            deliveries.push(Delivery::json_many(
                self.room_targets(room_id, None),
                json!({ "type": "pause", "reason": "waiting_for_room" }),
            ));
        }
        deliveries.push(self.publish_room_update(room_id));
        if let Some(started) = self.start_room(room_id) {
            deliveries.push(started);
        }
        deliveries
    }

    fn update_player_settings(
        &mut self,
        connection_id: ConnectionId,
        message: &Value,
    ) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(connection_id, "Join a room first.")];
        };
        if !valid_player_name(message.get("player_name")) {
            return vec![Self::error(connection_id, "Player name is invalid.")];
        }
        let name = message["player_name"].as_str().unwrap().trim().to_owned();
        self.rooms
            .get_mut(&room_id)
            .unwrap()
            .player_names
            .insert(peer.player, name);
        vec![self.publish_room_update(room_id)]
    }

    fn move_player(&mut self, connection_id: ConnectionId, message: &Value) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(
                connection_id,
                "Only the host may move players.",
            )];
        };
        if peer.player != 1 {
            return vec![Self::error(
                connection_id,
                "Only the host may move players.",
            )];
        }
        let player = message
            .get("player")
            .and_then(Value::as_u64)
            .and_then(|value| u8::try_from(value).ok());
        let target = message
            .get("target")
            .and_then(Value::as_u64)
            .and_then(|value| u8::try_from(value).ok());
        let max_players = self.rooms[&room_id].max_players;
        let (Some(player), Some(target)) = (player, target) else {
            return vec![Self::error(connection_id, "Player slot move is invalid.")];
        };
        if player < 1
            || player > max_players
            || target < 1
            || target > max_players
            || player == target
        {
            return vec![Self::error(connection_id, "Player slot move is invalid.")];
        }
        let source_id = self.rooms[&room_id].players.get(&player).copied();
        let target_id = self.rooms[&room_id].players.get(&target).copied();
        let Some(source_id) = source_id else {
            return vec![Self::error(connection_id, "That player slot is empty.")];
        };
        if (player == 1 || target == 1) && target_id.is_none() {
            return vec![Self::error(
                connection_id,
                "Player 1 can only be swapped with another connected player.",
            )];
        }
        let source_name = self.rooms[&room_id]
            .player_names
            .get(&player)
            .cloned()
            .unwrap_or_else(|| format!("Player_{player}"));
        let target_name = target_id.map(|_| {
            self.rooms[&room_id]
                .player_names
                .get(&target)
                .cloned()
                .unwrap_or_else(|| format!("Player_{target}"))
        });
        let was_running = self.rooms[&room_id].state == RoomState::Running;
        let previous_targets = self.room_targets(room_id, None);
        {
            let room = self.rooms.get_mut(&room_id).unwrap();
            if was_running {
                room.state = RoomState::Lobby;
            }
            room.players.remove(&player);
            room.players.remove(&target);
            room.player_names.remove(&player);
            room.player_names.remove(&target);
            room.players.insert(target, source_id);
            room.player_names.insert(target, source_name);
            if let (Some(target_id), Some(target_name)) = (target_id, target_name) {
                room.players.insert(player, target_id);
                room.player_names.insert(player, target_name);
            }
        }
        self.peers.insert(
            source_id,
            Peer {
                room: Some(room_id),
                player: target,
            },
        );
        if let Some(target_id) = target_id {
            self.peers.insert(
                target_id,
                Peer {
                    room: Some(room_id),
                    player,
                },
            );
        }
        let mut deliveries = Vec::new();
        if was_running {
            deliveries.push(Delivery::json_many(
                previous_targets,
                json!({ "type": "pause", "reason": "players_moved" }),
            ));
        }
        for (&assigned_player, &target_id) in &self.rooms[&room_id].players {
            deliveries.push(Delivery::json_one(
                target_id,
                json!({
                    "type": "player_assignment",
                    "room": room_id,
                    "player": assigned_player,
                    "role": if assigned_player == 1 { "host" } else { "client" }
                }),
            ));
        }
        deliveries.push(self.publish_room_update(room_id));
        let pending: Vec<(u64, String)> = self.rooms[&room_id]
            .pending_joins
            .iter()
            .map(|(&request_id, pending)| {
                (
                    request_id,
                    player_name(
                        &pending.message,
                        self.rooms[&room_id].players.len() as u8 + 1,
                    ),
                )
            })
            .collect();
        let host = self.rooms[&room_id].players.get(&1).copied();
        if let Some(host) = host {
            for (request_id, requested_name) in pending {
                deliveries.push(Delivery::json_one(
                    host,
                    json!({
                        "type": "join_request",
                        "request_id": request_id,
                        "room": room_id,
                        "player_name": requested_name
                    }),
                ));
            }
        }
        if let Some(started) = self.start_room(room_id) {
            deliveries.push(started);
        }
        deliveries
    }

    fn change_room_rom(&mut self, connection_id: ConnectionId, message: &Value) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(connection_id, "Join a room first.")];
        };
        if peer.player != 1 {
            return vec![Self::error(
                connection_id,
                "Only the host may change the ROM.",
            )];
        }
        let game_name = message.get("game_name").and_then(Value::as_str);
        let file_name = message.get("file_name").and_then(Value::as_str);
        if !game_name.is_some_and(|name| !name.trim().is_empty() && name.len() <= 120)
            || !file_name.is_some_and(|name| !name.is_empty() && name.len() <= 180)
            || !valid_rom_hash(message.get("rom_hash"))
            || !valid_match_key(message.get("match_key"))
        {
            return vec![Self::error(connection_id, "New ROM metadata is invalid.")];
        }
        let room = self.rooms.get_mut(&room_id).unwrap();
        room.game_name = game_name.unwrap().trim().to_owned();
        room.rom_hash = message["rom_hash"].as_str().unwrap().to_owned();
        room.match_key = message["match_key"].as_str().unwrap().to_owned();
        let mut changed = self.room_summary(room_id);
        changed["type"] = Value::String("rom_change".into());
        changed["file_name"] = Value::String(file_name.unwrap().to_owned());
        vec![Delivery::json_many(
            self.room_targets(room_id, None),
            changed,
        )]
    }

    fn forward_json(&self, connection_id: ConnectionId, mut message: Value) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(connection_id, "The room has not started.")];
        };
        let Some(room) = self.rooms.get(&room_id) else {
            return vec![Self::error(connection_id, "The room has not started.")];
        };
        let message_type = message["type"].as_str().unwrap_or("").to_owned();
        let allowed_in_lobby =
            ["quality_report", "rom_ready", "room_restart"].contains(&message_type.as_str());
        if room.state != RoomState::Running && !allowed_in_lobby {
            if STALE_LOBBY_TYPES.contains(&message_type.as_str()) {
                return Vec::new();
            }
            return vec![Self::error(connection_id, "The room has not started.")];
        }
        if HOST_ONLY_TYPES.contains(&message_type.as_str()) && peer.player != 1 {
            return vec![Self::error(
                connection_id,
                format!("Only the host may send {message_type}."),
            )];
        }
        if message_type == "state_sync_ack" && peer.player == 1 {
            return vec![Self::error(
                connection_id,
                "The host cannot acknowledge its own state sync.",
            )];
        }
        if ["checkpoint_ready", "checkpoint_digest"].contains(&message_type.as_str())
            && peer.player == 1
        {
            return vec![Self::error(
                connection_id,
                "The host cannot acknowledge its own checkpoint.",
            )];
        }
        if message_type == "quality_report" {
            let valid = ["rtt_ms", "jitter_ms"].iter().all(|field| {
                message
                    .get(*field)
                    .and_then(Value::as_f64)
                    .is_some_and(|value| value.is_finite() && (0.0..=60_000.0).contains(&value))
            });
            if !valid {
                return vec![Self::error(
                    connection_id,
                    "Connection quality report is invalid.",
                )];
            }
        }
        if message_type == "input"
            && message
                .get("player")
                .and_then(Value::as_u64)
                .is_some_and(|player| player != u64::from(peer.player))
        {
            return vec![Self::error(
                connection_id,
                "Input player does not match the assigned player.",
            )];
        }
        let Some(object) = message.as_object_mut() else {
            return vec![Self::error(connection_id, "Malformed JSON message.")];
        };
        object.insert("player".into(), Value::from(peer.player));
        if peer.player != 1 && HOST_DIRECTED_TYPES.contains(&message_type.as_str()) {
            let host = room.players.get(&1).copied().into_iter().collect();
            return vec![Delivery::json_many(host, message)];
        }
        vec![Delivery::json_many(
            self.room_targets(room_id, Some(connection_id)),
            message,
        )]
    }

    fn handle_binary(&self, connection_id: ConnectionId, bytes: Bytes) -> Vec<Delivery> {
        let peer = self.peers.get(&connection_id).copied().unwrap_or_default();
        let Some(room_id) = peer.room else {
            return vec![Self::error(
                connection_id,
                "Cannot forward state data before the match starts.",
            )];
        };
        if self
            .rooms
            .get(&room_id)
            .is_none_or(|room| room.state != RoomState::Running)
        {
            return vec![Self::error(
                connection_id,
                "Cannot forward state data before the match starts.",
            )];
        }
        if peer.player != 1 {
            return vec![Self::error(
                connection_id,
                "Only the host may send authoritative state data.",
            )];
        }
        vec![Delivery {
            targets: self.room_targets(room_id, Some(connection_id)),
            payload: Outbound::Binary(bytes),
        }]
    }

    fn disconnect_client(&mut self, connection_id: ConnectionId) -> Vec<Delivery> {
        let Some(client) = self.clients.remove(&connection_id) else {
            return Vec::new();
        };
        if let Some(count) = self.connections_by_ip.get_mut(&client.ip) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.connections_by_ip.remove(&client.ip);
            }
        }
        let peer = self.peers.remove(&connection_id).unwrap_or_default();
        let Some(room_id) = peer.room else {
            for room in self.rooms.values_mut() {
                room.pending_joins
                    .retain(|_, pending| pending.connection_id != connection_id);
            }
            return Vec::new();
        };
        let Some(room) = self.rooms.get_mut(&room_id) else {
            return Vec::new();
        };
        let was_running = room.state == RoomState::Running;
        room.state = RoomState::Lobby;
        room.players.remove(&peer.player);
        room.player_names.remove(&peer.player);
        let mut replacement = None;
        if peer.player == 1 {
            replacement = room
                .players
                .iter()
                .next()
                .map(|(&player, &id)| (player, id));
            if let Some((old_player, replacement_id)) = replacement {
                room.players.remove(&old_player);
                room.players.insert(1, replacement_id);
                let replacement_name = room
                    .player_names
                    .remove(&old_player)
                    .unwrap_or_else(|| format!("Player_{old_player}"));
                room.player_names.insert(1, replacement_name);
            }
        }
        if room.players.is_empty() {
            room.empty_since = Some(Instant::now());
        }
        let mut deliveries = Vec::new();
        if was_running {
            deliveries.push(Delivery::json_many(
                self.room_targets(room_id, None),
                json!({ "type": "pause", "reason": "player_disconnected" }),
            ));
        }
        if let Some((_, replacement_id)) = replacement {
            self.peers.insert(
                replacement_id,
                Peer {
                    room: Some(room_id),
                    player: 1,
                },
            );
            let mut joined = self.room_summary(room_id);
            joined["type"] = Value::String("room_join".into());
            joined["role"] = Value::String("host".into());
            joined["player"] = Value::from(1);
            deliveries.push(Delivery::json_one(replacement_id, joined));
        }
        deliveries.push(self.publish_room_update(room_id));
        if self.rooms[&room_id].players.is_empty() {
            let pending: Vec<PendingJoin> = self
                .rooms
                .get_mut(&room_id)
                .unwrap()
                .pending_joins
                .split_off(&0)
                .into_values()
                .collect();
            for request in pending {
                deliveries.push(Self::error(
                    request.connection_id,
                    "The room host disconnected.",
                ));
            }
            return deliveries;
        }
        let host = self.rooms[&room_id].players.get(&1).copied();
        if let Some(host) = host {
            let pending_requests: Vec<(u64, String)> = self.rooms[&room_id]
                .pending_joins
                .iter()
                .map(|(&request_id, pending)| {
                    (
                        request_id,
                        player_name(
                            &pending.message,
                            self.rooms[&room_id].players.len() as u8 + 1,
                        ),
                    )
                })
                .collect();
            for (request_id, requested_name) in pending_requests {
                deliveries.push(Delivery::json_one(
                    host,
                    json!({
                        "type": "join_request",
                        "request_id": request_id,
                        "room": room_id,
                        "player_name": requested_name
                    }),
                ));
            }
        }
        if let Some(started) = self.start_room(room_id) {
            deliveries.push(started);
        }
        deliveries
    }

    fn room_uses_rom(&self, hash: &str) -> bool {
        self.rooms.values().any(|room| room.rom_hash == hash)
    }

    fn cache_rom(&mut self, hash: String, bytes: Bytes, config: &Config) -> bool {
        self.expire(config);
        if let Some(existing) = self.rom_cache.get_mut(&hash) {
            existing.last_access = Instant::now();
            return true;
        }
        while self.rom_cache_bytes.saturating_add(bytes.len()) > config.max_rom_cache_bytes
            && !self.rom_cache.is_empty()
        {
            let oldest = self
                .rom_cache
                .iter()
                .min_by_key(|(_, entry)| entry.last_access)
                .map(|(hash, _)| hash.clone())
                .unwrap();
            if let Some(removed) = self.rom_cache.remove(&oldest) {
                self.rom_cache_bytes = self.rom_cache_bytes.saturating_sub(removed.bytes.len());
            }
        }
        if self.rom_cache_bytes.saturating_add(bytes.len()) > config.max_rom_cache_bytes {
            return false;
        }
        self.rom_cache_bytes += bytes.len();
        self.rom_cache.insert(
            hash,
            RomEntry {
                bytes,
                last_access: Instant::now(),
            },
        );
        true
    }
}

fn next_player_slot(room: &Room) -> Option<u8> {
    (2..=room.max_players).find(|player| !room.players.contains_key(player))
}

fn valid_match_key(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty() && value.len() <= 4096)
}

fn valid_max_players(value: Option<&Value>) -> Option<u8> {
    let value = value?.as_u64()?;
    (u64::from(MIN_PLAYERS)..=u64::from(MAX_PLAYERS))
        .contains(&value)
        .then_some(value as u8)
}

fn valid_rom_hash(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn valid_room_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b' ')
        && name
            .as_bytes()
            .first()
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        && name
            .as_bytes()
            .last()
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

fn valid_player_name(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|name| {
        let name = name.trim();
        !name.is_empty()
            && name.len() <= 24
            && name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' || byte == b' '
            })
    })
}

fn player_name(message: &Value, player: u8) -> String {
    message
        .get("player_name")
        .filter(|value| valid_player_name(Some(value)))
        .and_then(Value::as_str)
        .map(str::trim)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Player_{player}"))
}

fn safe_positive_integer(value: Option<&Value>) -> Option<u64> {
    value
        .and_then(Value::as_u64)
        .filter(|value| *value > 0 && *value <= MAX_SAFE_INTEGER as u64)
}

fn validate_creation(message: &Value) -> Option<&'static str> {
    if !valid_match_key(message.get("match_key")) {
        return Some("Creating a room requires a valid compatibility key.");
    }
    if !message
        .get("game_name")
        .and_then(Value::as_str)
        .is_some_and(|name| !name.trim().is_empty() && name.trim().len() <= 120)
    {
        return Some("Creating a room requires a game name.");
    }
    if message.get("max_players").is_some()
        && valid_max_players(message.get("max_players")).is_none()
    {
        return Some("Room size must be between 2 and 4 players.");
    }
    if !message
        .get("input_delay")
        .and_then(Value::as_i64)
        .is_some_and(|delay| (0..=30).contains(&delay))
    {
        return Some("Input delay must be an integer from 0 to 30.");
    }
    if !valid_rom_hash(message.get("rom_hash")) {
        return Some("Creating a room requires a valid ROM SHA-256 hash.");
    }
    if message
        .get("room_name")
        .is_some_and(|value| value.as_str().is_none_or(|name| !valid_room_name(name)))
    {
        return Some("Room names may contain letters, numbers, spaces, and underscores.");
    }
    if message
        .get("hidden")
        .is_some_and(|value| !value.is_boolean())
    {
        return Some("Hidden-room setting is invalid.");
    }
    if message
        .get("wait_for_full")
        .is_some_and(|value| !value.is_boolean())
    {
        return Some("Wait-for-full setting is invalid.");
    }
    if message
        .get("approval_required")
        .is_some_and(|value| !value.is_boolean())
    {
        return Some("Join-approval setting is invalid.");
    }
    None
}

fn match_key_error(room_key: &str, joining_key: &str) -> String {
    let Ok(room) = serde_json::from_str::<Value>(room_key) else {
        return "Room compatibility key differs.".into();
    };
    let Ok(joining) = serde_json::from_str::<Value>(joining_key) else {
        return "Room compatibility key differs.".into();
    };
    let fields: &[(&str, &[&str])] = &[
        ("netplay protocol", &["protocol"]),
        ("ROM SHA-256", &["rom_hash"]),
        ("emulator build", &["build_id"]),
        ("CPU core", &["config", "core"]),
        ("graphics plugin", &["config", "gfx_plugin"]),
        ("active cheats", &["config", "cheats"]),
        ("input delay", &["config", "input_delay"]),
        ("Expansion Pak setting", &["expansion_pak"]),
        ("RDRAM size", &["rdram_size"]),
    ];
    let differences: Vec<String> = fields
        .iter()
        .filter_map(|(label, path)| {
            let room_value = read_path(&room, path);
            let joining_value = read_path(&joining, path);
            (room_value != joining_value).then(|| {
                format!(
                    "{label} (room {}, this device {})",
                    format_compatibility_value(room_value),
                    format_compatibility_value(joining_value)
                )
            })
        })
        .collect();
    if differences.is_empty() {
        "Room compatibility key differs.".into()
    } else {
        differences.join("; ")
    }
}

fn read_path<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for component in path {
        current = current.get(*component)?;
    }
    Some(current)
}

fn format_compatibility_value(value: Option<&Value>) -> String {
    let text = value.map_or_else(|| "missing".into(), Value::to_string);
    if text.chars().count() <= 100 {
        text
    } else {
        text.chars().take(97).collect::<String>() + "..."
    }
}

async fn websocket_handler(
    ws: WebSocketUpgrade,
    State(app): State<AppState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let ip = app.request_ip(address, &headers);
    ws.max_message_size(app.config().max_websocket_message_bytes)
        .on_upgrade(move |socket| handle_socket(socket, app, ip))
}

fn forwarded_ip(headers: &HeaderMap) -> Option<IpAddr> {
    headers
        .get(header::FORWARDED)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value.split(',').next()?.split(';').find_map(|parameter| {
                let (name, value) = parameter.trim().split_once('=')?;
                if !name.eq_ignore_ascii_case("for") {
                    return None;
                }
                parse_forwarded_address(value)
            })
        })
        .or_else(|| {
            headers
                .get("x-forwarded-for")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(',').next())
                .and_then(|value| value.trim().parse().ok())
        })
        .or_else(|| {
            headers
                .get("x-real-ip")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse().ok())
        })
}

fn parse_forwarded_address(value: &str) -> Option<IpAddr> {
    let value = value.trim().trim_matches('"');
    if let Ok(ip) = value.parse() {
        return Some(ip);
    }
    if let Ok(address) = value.parse::<SocketAddr>() {
        return Some(address.ip());
    }
    value
        .strip_prefix('[')
        .and_then(|value| value.split_once(']'))
        .and_then(|(ip, _)| ip.parse().ok())
}

async fn handle_socket(socket: WebSocket, app: AppState, ip: IpAddr) {
    let (mut websocket_sender, mut websocket_receiver) = socket.split();
    let (sender, mut receiver) = mpsc::channel(app.config().client_queue_capacity);
    let connection_id = match app.register(ip, sender) {
        Ok(connection_id) => connection_id,
        Err(message) => {
            let _ = websocket_sender
                .send(WsMessage::Text(
                    json!({ "type": "error", "message": message })
                        .to_string()
                        .into(),
                ))
                .await;
            let _ = websocket_sender.send(WsMessage::Close(None)).await;
            return;
        }
    };
    info!(connection_id, %ip, "client connected");

    let writer_app = app.clone();
    let writer = tokio::spawn(async move {
        while let Some(message) = receiver.recv().await {
            if websocket_sender
                .send(message.websocket_message())
                .await
                .is_err()
            {
                break;
            }
        }
        writer_app.disconnect(connection_id);
    });

    while let Some(result) = websocket_receiver.next().await {
        let Ok(message) = result else {
            break;
        };
        match message {
            WsMessage::Text(text) => app.process(connection_id, Incoming::Text(text.to_string())),
            WsMessage::Binary(bytes) => app.process(connection_id, Incoming::Binary(bytes)),
            WsMessage::Ping(bytes) => app.process(connection_id, Incoming::Ping(bytes)),
            WsMessage::Pong(_) => {}
            WsMessage::Close(_) => break,
        }
    }
    app.disconnect(connection_id);
    let _ = writer.await;
    info!(connection_id, %ip, "client disconnected");
}

async fn run_webtransport(
    app: AppState,
    identity: Identity,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let listen = app.config().webtransport_listen;
    let config = WebTransportServerConfig::builder()
        .with_bind_address(listen)
        .with_identity(identity)
        .max_idle_timeout(Some(Duration::from_secs(30)))
        .map_err(|error| error.to_string())?
        .keep_alive_interval(Some(Duration::from_secs(10)))
        .build();
    let endpoint = Endpoint::server(config).map_err(|error| error.to_string())?;
    info!(address = %listen, path = %app.config().path, "WebTransport relay listening");

    loop {
        tokio::select! {
            _ = shutdown.changed() => break,
            incoming = endpoint.accept() => {
                let connection_app = app.clone();
                tokio::spawn(async move {
                    if let Err(error) = handle_webtransport_session(incoming, connection_app).await {
                        warn!(%error, "WebTransport session ended with an error");
                    }
                });
            }
        }
    }
    endpoint.close(VarInt::from_u32(0), b"server shutdown");
    Ok(())
}

async fn handle_webtransport_session(
    incoming: wtransport::endpoint::IncomingSession,
    app: AppState,
) -> Result<(), String> {
    let request = incoming.await.map_err(|error| error.to_string())?;
    if request.path() != app.config().path && request.path() != "/" {
        request.not_found().await;
        return Ok(());
    }
    let ip = request.remote_address().ip();
    if !app.registration_available(ip) {
        request.too_many_requests().await;
        return Ok(());
    }
    let connection = request.accept().await.map_err(|error| error.to_string())?;
    let (sender, mut receiver) = mpsc::channel(app.config().client_queue_capacity);
    let connection_id = match app.register(ip, sender) {
        Ok(connection_id) => connection_id,
        Err(message) => {
            connection.close(VarInt::from_u32(2), message.as_bytes());
            return Ok(());
        }
    };
    let (mut webtransport_sender, mut webtransport_receiver) = match connection.accept_bi().await {
        Ok(stream) => stream,
        Err(error) => {
            app.disconnect(connection_id);
            return Err(error.to_string());
        }
    };
    let mut preface = [0_u8; WEBTRANSPORT_PREFACE.len()];
    if let Err(error) = webtransport_receiver.read_exact(&mut preface).await {
        app.disconnect(connection_id);
        return Err(error.to_string());
    }
    if &preface != WEBTRANSPORT_PREFACE {
        app.disconnect(connection_id);
        connection.close(VarInt::from_u32(1), b"unsupported framing");
        return Err("client sent an unsupported WebTransport framing preface".into());
    }
    info!(connection_id, %ip, transport = "webtransport", "client connected");

    let datagram_connection = connection.clone();
    let datagram_echo = tokio::spawn(async move {
        while let Ok(datagram) = datagram_connection.receive_datagram().await {
            if valid_latency_probe_datagram(&datagram) {
                let _ = datagram_connection.send_datagram(datagram.payload());
            }
        }
    });

    let writer_app = app.clone();
    let writer_connection = connection.clone();
    let writer = tokio::spawn(async move {
        while let Some(message) = receiver.recv().await {
            if matches!(message, Outbound::Pong(_)) {
                continue;
            }
            if write_webtransport_frame(&mut webtransport_sender, &message)
                .await
                .is_err()
            {
                break;
            }
        }
        let _ = webtransport_sender.finish().await;
        writer_app.disconnect(connection_id);
        writer_connection.close(VarInt::from_u32(0), b"");
    });

    loop {
        match read_webtransport_frame(
            &mut webtransport_receiver,
            app.config().max_websocket_message_bytes,
        )
        .await
        {
            Ok(Some(message)) => app.process(connection_id, message),
            Ok(None) => break,
            Err(error) => {
                warn!(connection_id, %error, "invalid WebTransport frame");
                break;
            }
        }
    }
    app.disconnect(connection_id);
    connection.close(VarInt::from_u32(0), b"");
    let _ = writer.await;
    let _ = datagram_echo.await;
    info!(connection_id, %ip, transport = "webtransport", "client disconnected");
    Ok(())
}

fn valid_latency_probe_datagram(payload: &[u8]) -> bool {
    if payload.len() > MAX_WEBTRANSPORT_PROBE_BYTES {
        return false;
    }
    let Ok(message) = serde_json::from_slice::<Value>(payload) else {
        return false;
    };
    message.get("type").and_then(Value::as_str) == Some("latency_ping")
        && message
            .get("id")
            .and_then(Value::as_i64)
            .is_some_and(|id| (0..=MAX_SAFE_INTEGER).contains(&id))
        && message.get("sent_at").is_some_and(Value::is_number)
}

async fn write_webtransport_frame(
    stream: &mut wtransport::stream::SendStream,
    message: &Outbound,
) -> Result<(), String> {
    let (kind, payload): (u8, &[u8]) = match message {
        Outbound::Text(text) => (WEBTRANSPORT_TEXT_FRAME, text.as_bytes()),
        Outbound::Binary(bytes) => (WEBTRANSPORT_BINARY_FRAME, bytes),
        Outbound::Pong(_) => return Ok(()),
    };
    let length =
        u32::try_from(payload.len()).map_err(|_| "WebTransport frame is too large".to_owned())?;
    let mut header = [0_u8; 5];
    header[0] = kind;
    header[1..].copy_from_slice(&length.to_be_bytes());
    stream
        .write_all(&header)
        .await
        .map_err(|error| error.to_string())?;
    stream
        .write_all(payload)
        .await
        .map_err(|error| error.to_string())
}

async fn read_webtransport_frame(
    stream: &mut wtransport::stream::RecvStream,
    max_message_bytes: usize,
) -> Result<Option<Incoming>, String> {
    let mut header = [0_u8; 5];
    match stream.read(&mut header[..1]).await {
        Ok(Some(1)) => {}
        Ok(Some(_)) => return Err("failed to read WebTransport frame type".into()),
        Ok(None) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    }
    stream
        .read_exact(&mut header[1..])
        .await
        .map_err(|error| error.to_string())?;
    let length = u32::from_be_bytes(header[1..].try_into().unwrap()) as usize;
    if length > max_message_bytes {
        return Err(format!(
            "WebTransport frame exceeds the {max_message_bytes}-byte limit"
        ));
    }
    let mut payload = vec![0_u8; length];
    stream
        .read_exact(&mut payload)
        .await
        .map_err(|error| error.to_string())?;
    match header[0] {
        WEBTRANSPORT_TEXT_FRAME => String::from_utf8(payload)
            .map(Incoming::Text)
            .map(Some)
            .map_err(|_| "WebTransport text frame is not UTF-8".into()),
        WEBTRANSPORT_BINARY_FRAME => Ok(Some(Incoming::Binary(Bytes::from(payload)))),
        _ => Err("unknown WebTransport frame type".into()),
    }
}

async fn health_handler(State(app): State<AppState>) -> Response {
    let mut relay = app.inner.relay.lock();
    relay.expire(app.config());
    let available_rooms: Vec<Value> = relay
        .rooms
        .iter()
        .filter(|(_, room)| !room.players.is_empty() && next_player_slot(room).is_some())
        .map(|(&room_id, _)| relay.room_summary(room_id))
        .collect();
    json_response(
        StatusCode::OK,
        json!({
            "service": "n64wasm-netplay-relay-rust",
            "protocol": PROTOCOL_VERSION,
            "webtransport_enabled": app.config().webtransport_identity.is_some(),
            "webtransport_port": app.config().webtransport_listen.port(),
            "webtransport_path": app.config().path,
            "rom_cache_enabled": app.config().rom_cache_enabled,
            "connections": relay.clients.len(),
            "max_connections": app.config().max_connections,
            "rooms": relay.rooms.len(),
            "max_rooms": app.config().max_rooms,
            "available_rooms": available_rooms
        }),
    )
}

async fn rom_handler(
    State(app): State<AppState>,
    Path(hash): Path<String>,
    method: Method,
    body: Body,
) -> Response {
    if method == Method::OPTIONS {
        return empty_response(StatusCode::NO_CONTENT);
    }
    if !app.config().rom_cache_enabled {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Temporary ROM sharing is disabled on this relay." }),
        );
    }
    if !valid_rom_hash(Some(&Value::String(hash.clone()))) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "ROM URL must contain a lowercase SHA-256 hash." }),
        );
    }
    if method == Method::GET || method == Method::HEAD {
        let bytes = {
            let mut relay = app.inner.relay.lock();
            relay.expire(app.config());
            if !relay.room_uses_rom(&hash) {
                None
            } else {
                relay.rom_cache.get_mut(&hash).map(|entry| {
                    entry.last_access = Instant::now();
                    entry.bytes.clone()
                })
            }
        };
        let Some(bytes) = bytes else {
            return json_response(
                StatusCode::NOT_FOUND,
                json!({ "error": "This ROM is not available from an active room." }),
            );
        };
        return binary_response(StatusCode::OK, bytes, method == Method::HEAD);
    }
    if method != Method::PUT {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            json!({ "error": "Method not allowed." }),
        );
    }

    let Ok(_permit) = app.inner.upload_slots.clone().try_acquire_owned() else {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "Too many ROM uploads are already in progress." }),
        );
    };
    let bytes = match to_bytes(body, app.config().max_rom_bytes).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({ "error": "ROM exceeds this relay's upload limit." }),
            );
        }
    };
    if bytes.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "ROM body is empty." }),
        );
    }
    let actual_hash = format!("{:x}", Sha256::digest(&bytes));
    if actual_hash != hash {
        return json_response(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "error": "ROM contents do not match the URL hash." }),
        );
    }
    let byte_count = bytes.len();
    if !app
        .inner
        .relay
        .lock()
        .cache_rom(hash.clone(), bytes, app.config())
    {
        return json_response(
            StatusCode::INSUFFICIENT_STORAGE,
            json!({ "error": "The temporary ROM cache is full." }),
        );
    }
    json_response(
        StatusCode::CREATED,
        json!({
            "cached": true,
            "hash": hash,
            "bytes": byte_count,
            "expires_in_seconds": app.config().rom_cache_ttl.as_secs()
        }),
    )
}

fn with_cors(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, PUT, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("content-type"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn json_response(status: StatusCode, value: Value) -> Response {
    with_cors((status, Json(value)).into_response())
}

fn empty_response(status: StatusCode) -> Response {
    with_cors((status, Body::empty()).into_response())
}

fn binary_response(status: StatusCode, bytes: Bytes, head_only: bool) -> Response {
    let length = bytes.len();
    let mut response = Response::new(if head_only {
        Body::empty()
    } else {
        Body::from(bytes)
    });
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).unwrap(),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    with_cors(response)
}

fn build_router(app: AppState) -> Router {
    let websocket_path = app.config().path.clone();
    let rom_path = format!("{}/roms/{{hash}}", app.config().path);
    Router::new()
        .route("/", get(health_handler))
        .route("/healthz", get(health_handler))
        .route(&websocket_path, get(websocket_handler))
        .route(&rom_path, any(rom_handler))
        .fallback(health_handler)
        .with_state(app)
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::new(&cli.log_filter))
        .init();
    let config = Config::from_cli(&cli).unwrap_or_else(|error| {
        eprintln!("netplayd: {error}");
        std::process::exit(2);
    });
    let webtransport_identity = if let Some((cert, key)) = &config.webtransport_identity {
        Some(
            Identity::load_pemfiles(cert, key)
                .await
                .unwrap_or_else(|error| {
                    eprintln!("failed to load WebTransport TLS identity: {error}");
                    std::process::exit(2);
                }),
        )
    } else {
        None
    };
    let app = AppState::new(config.clone());
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .unwrap_or_else(|error| {
            eprintln!("failed to listen on {}: {error}", config.listen);
            std::process::exit(1);
        });
    info!(
        address = %config.listen,
        path = %config.path,
        max_connections = config.max_connections,
        max_rooms = config.max_rooms,
        webtransport = webtransport_identity.is_some(),
        "Rust HTTP/WebSocket netplay relay listening"
    );
    let (shutdown_sender, shutdown_receiver) = tokio::sync::watch::channel(false);
    let (webtransport_error_sender, mut webtransport_error_receiver) = mpsc::channel(1);
    let webtransport_task = webtransport_identity.map(|identity| {
        let task_app = app.clone();
        let task_shutdown = shutdown_receiver.clone();
        let error_sender = webtransport_error_sender.clone();
        tokio::spawn(async move {
            let result = run_webtransport(task_app, identity, task_shutdown).await;
            if let Err(error) = &result {
                let _ = error_sender.send(error.clone()).await;
            }
            result
        })
    });
    drop(webtransport_error_sender);
    let webtransport_enabled = webtransport_task.is_some();
    let http_server = std::future::IntoFuture::into_future(
        axum::serve(
            listener,
            build_router(app).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let mut shutdown = shutdown_receiver;
            let _ = shutdown.changed().await;
        }),
    );
    tokio::pin!(http_server);
    let webtransport_failure = async move {
        if webtransport_enabled {
            webtransport_error_receiver
                .recv()
                .await
                .unwrap_or_else(|| "WebTransport listener stopped unexpectedly".into())
        } else {
            std::future::pending::<String>().await
        }
    };
    tokio::pin!(webtransport_failure);

    let (http_completed, listener_error) = tokio::select! {
        result = &mut http_server => {
            result.unwrap();
            (true, None)
        },
        _ = shutdown_signal() => (false, None),
        error = &mut webtransport_failure => (false, Some(error)),
    };
    let _ = shutdown_sender.send(true);
    let task_error = if let Some(task) = webtransport_task {
        match task.await {
            Ok(Ok(())) => None,
            Ok(Err(error)) => Some(error),
            Err(error) => Some(format!("WebTransport task failed: {error}")),
        }
    } else {
        None
    };
    if !http_completed {
        http_server.await.unwrap();
    }
    if let Some(error) = listener_error.or(task_error) {
        eprintln!("WebTransport listener failed: {error}");
        std::process::exit(1);
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c().await.unwrap();
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .unwrap()
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;
    use futures_util::{SinkExt, StreamExt};
    use tokio::task::JoinHandle;
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message as TestMessage,
    };

    type TestSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    fn test_config(rom_cache_enabled: bool) -> Config {
        Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            webtransport_listen: "127.0.0.1:0".parse().unwrap(),
            webtransport_identity: None,
            path: "/netplay".into(),
            rom_cache_enabled,
            max_rom_bytes: 1024,
            max_rom_cache_bytes: 2048,
            rom_cache_ttl: Duration::from_secs(60),
            empty_room_ttl: Duration::from_secs(60),
            max_connections: 32,
            max_connections_per_ip: 32,
            trust_proxy: false,
            max_rooms: 16,
            client_queue_capacity: 32,
            max_websocket_message_bytes: 32 * 1024 * 1024,
            max_concurrent_rom_uploads: 2,
        }
    }

    async fn spawn_server(rom_cache_enabled: bool) -> (SocketAddr, JoinHandle<()>) {
        spawn_server_with_config(test_config(rom_cache_enabled)).await
    }

    async fn spawn_server_with_config(config: Config) -> (SocketAddr, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = AppState::new(config);
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                build_router(app).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        (address, server)
    }

    fn create_message(overrides: Value) -> Value {
        let mut message = json!({
            "type": "room_join",
            "create": true,
            "protocol": PROTOCOL_VERSION,
            "match_key": "same-game-and-settings",
            "game_name": "Mario Kart 64",
            "rom_hash": "a".repeat(64),
            "max_players": 2,
            "input_delay": 6
        });
        for (key, value) in overrides.as_object().unwrap() {
            message[key] = value.clone();
        }
        message
    }

    async fn send_json(socket: &mut TestSocket, value: Value) {
        socket
            .send(TestMessage::Text(value.to_string().into()))
            .await
            .unwrap();
    }

    async fn next_json(socket: &mut TestSocket) -> Value {
        loop {
            match socket.next().await.unwrap().unwrap() {
                TestMessage::Text(text) => return serde_json::from_str(&text).unwrap(),
                TestMessage::Ping(bytes) => socket.send(TestMessage::Pong(bytes)).await.unwrap(),
                other => panic!("expected JSON text message, got {other:?}"),
            }
        }
    }

    async fn next_type(socket: &mut TestSocket, expected: &str) -> Value {
        loop {
            let message = next_json(socket).await;
            if message["type"] == expected {
                return message;
            }
        }
    }

    #[test]
    fn validates_rom_hashes() {
        assert!(valid_rom_hash(Some(&Value::String("a".repeat(64)))));
        assert!(!valid_rom_hash(Some(&Value::String("A".repeat(64)))));
        assert!(!valid_rom_hash(Some(&Value::String("a".repeat(63)))));
    }

    #[test]
    fn compatibility_errors_identify_fields() {
        let room = json!({
            "protocol": 4,
            "rom_hash": "a",
            "config": { "input_delay": 4 }
        })
        .to_string();
        let joining = json!({
            "protocol": 4,
            "rom_hash": "b",
            "config": { "input_delay": 6 }
        })
        .to_string();
        let error = match_key_error(&room, &joining);
        assert!(error.contains("ROM SHA-256"));
        assert!(error.contains("input delay"));
    }

    #[test]
    fn cli_help_names_the_daemon_and_operational_flags() {
        Cli::command().debug_assert();
        let help = Cli::command().render_long_help().to_string();
        assert!(help.contains("Usage: netplayd"));
        assert!(help.contains("--max-connections"));
        assert!(help.contains("--rom-cache"));
    }

    #[test]
    fn cli_flags_override_defaults() {
        let cli = Cli::try_parse_from([
            "netplayd",
            "--host",
            "127.0.0.1",
            "--port",
            "6500",
            "--path",
            "relay/",
            "--rom-cache",
            "--max-connections",
            "123",
        ])
        .unwrap();
        let config = Config::from_cli(&cli).unwrap();
        assert_eq!(config.listen, "127.0.0.1:6500".parse().unwrap());
        assert_eq!(
            config.webtransport_listen,
            "127.0.0.1:6500".parse().unwrap()
        );
        assert_eq!(config.path, "/relay");
        assert!(config.rom_cache_enabled);
        assert_eq!(config.max_connections, 123);
    }

    #[test]
    fn webtransport_tls_flags_must_be_paired() {
        let cli =
            Cli::try_parse_from(["netplayd", "--webtransport-cert", "certificate.pem"]).unwrap();
        assert!(Config::from_cli(&cli).is_err());
    }

    #[tokio::test]
    async fn webtransport_framing_round_trips_text_and_binary() {
        let identity = Identity::self_signed(["localhost"]).unwrap();
        let certificate_hash = identity.certificate_chain().as_slice()[0].hash();
        let server_config = WebTransportServerConfig::builder()
            .with_bind_address("127.0.0.1:0".parse().unwrap())
            .with_identity(identity)
            .build();
        let endpoint = Endpoint::server(server_config).unwrap();
        let address = endpoint.local_addr().unwrap();
        let client_config = wtransport::ClientConfig::builder()
            .with_bind_default()
            .with_server_certificate_hashes([certificate_hash])
            .build();
        let client = Endpoint::client(client_config).unwrap();
        let server_task = tokio::spawn(async move {
            let request = endpoint.accept().await.await.unwrap();
            let connection = request.accept().await.unwrap();
            let (mut sender, mut receiver) = connection.accept_bi().await.unwrap();
            let mut preface = [0_u8; WEBTRANSPORT_PREFACE.len()];
            receiver.read_exact(&mut preface).await.unwrap();
            assert_eq!(&preface, WEBTRANSPORT_PREFACE);
            let text = read_webtransport_frame(&mut receiver, 1024)
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(text, Incoming::Text(value) if value == "hello"));
            write_webtransport_frame(
                &mut sender,
                &Outbound::Binary(Bytes::from_static(&[1, 2, 3])),
            )
            .await
            .unwrap();
            sender.finish().await.unwrap();
        });
        let connection = client
            .connect(format!("https://{address}/netplay"))
            .await
            .unwrap();
        let (mut sender, mut receiver) = connection.open_bi().await.unwrap().await.unwrap();
        sender.write_all(WEBTRANSPORT_PREFACE).await.unwrap();
        write_webtransport_frame(&mut sender, &Outbound::Text("hello".into()))
            .await
            .unwrap();
        let message = read_webtransport_frame(&mut receiver, 1024)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(message, Incoming::Binary(value) if value == Bytes::from_static(&[1, 2, 3]))
        );
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn webtransport_protocol_reaches_the_room_relay() {
        let identity = Identity::self_signed(["localhost"]).unwrap();
        let certificate_hash = identity.certificate_chain().as_slice()[0].hash();
        let server_config = WebTransportServerConfig::builder()
            .with_bind_address("127.0.0.1:0".parse().unwrap())
            .with_identity(identity)
            .build();
        let endpoint = Endpoint::server(server_config).unwrap();
        let address = endpoint.local_addr().unwrap();
        let app = AppState::new(test_config(false));
        let server_task = tokio::spawn(async move {
            let incoming = endpoint.accept().await;
            handle_webtransport_session(incoming, app).await.unwrap();
        });
        let client_config = wtransport::ClientConfig::builder()
            .with_bind_default()
            .with_server_certificate_hashes([certificate_hash])
            .build();
        let client = Endpoint::client(client_config).unwrap();
        let connection = client
            .connect(format!("https://{address}/netplay"))
            .await
            .unwrap();
        let (mut sender, mut receiver) = connection.open_bi().await.unwrap().await.unwrap();
        sender.write_all(WEBTRANSPORT_PREFACE).await.unwrap();
        write_webtransport_frame(
            &mut sender,
            &Outbound::Text(
                json!({
                    "type": "room_list_request",
                    "protocol": PROTOCOL_VERSION
                })
                .to_string(),
            ),
        )
        .await
        .unwrap();

        let response = read_webtransport_frame(&mut receiver, 1024)
            .await
            .unwrap()
            .unwrap();
        let Incoming::Text(response) = response else {
            panic!("expected a text room-list response");
        };
        let response: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(response["type"], "room_list");
        assert_eq!(response["rooms"], json!([]));
        let probe = json!({
            "type": "latency_ping",
            "id": 7,
            "sent_at": 12.5
        })
        .to_string();
        connection.send_datagram(probe.as_bytes()).unwrap();
        let echoed = tokio::time::timeout(Duration::from_secs(1), connection.receive_datagram())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&*echoed, probe.as_bytes());
        connection.close(VarInt::from_u32(0), b"test complete");
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn websocket_protocol_creates_starts_and_relays() {
        let (address, server) = spawn_server(false).await;
        let url = format!("ws://{address}/netplay");
        let (mut host, _) = connect_async(&url).await.unwrap();
        let (mut guest, _) = connect_async(&url).await.unwrap();

        send_json(
            &mut host,
            create_message(json!({
                "room_name": "Private Room",
                "player_name": "Alice",
                "hidden": true,
                "max_players": 3,
                "wait_for_full": true
            })),
        )
        .await;
        let host_join = next_json(&mut host).await;
        assert_eq!(host_join["role"], "host");
        assert_eq!(host_join["player"], 1);
        assert_eq!(host_join["room_name"], "Private Room");
        assert_eq!(host_join["player_list"][0]["name"], "Alice");
        assert_eq!(host_join["hidden"], true);
        next_type(&mut host, "room_update").await;

        send_json(
            &mut guest,
            json!({ "type": "room_list_request", "protocol": PROTOCOL_VERSION }),
        )
        .await;
        assert_eq!(next_type(&mut guest, "room_list").await["rooms"], json!([]));
        send_json(
            &mut guest,
            json!({ "type": "room_info_request", "protocol": PROTOCOL_VERSION, "room": 1 }),
        )
        .await;
        let room_info = next_type(&mut guest, "room_info").await;
        assert_eq!(room_info["room_name"], "Private Room");
        assert_eq!(room_info["match_key"], "same-game-and-settings");

        send_json(
            &mut guest,
            create_message(json!({
                "create": false,
                "room": 1,
                "player_name": "Bob",
                "max_players": null
            })),
        )
        .await;
        let guest_join = next_json(&mut guest).await;
        assert_eq!(guest_join["role"], "client");
        assert_eq!(guest_join["player"], 2);
        let roster = next_type(&mut host, "room_update").await;
        next_type(&mut guest, "room_update").await;
        assert_eq!(roster["player_list"][1]["name"], "Bob");

        send_json(
            &mut guest,
            json!({ "type": "player_settings", "player_name": "Bob Two" }),
        )
        .await;
        let renamed = next_type(&mut host, "room_update").await;
        next_type(&mut guest, "room_update").await;
        assert_eq!(renamed["player_list"][1]["name"], "Bob Two");

        send_json(
            &mut host,
            json!({
                "type": "room_settings",
                "room_name": "Private Room",
                "hidden": true,
                "max_players": 2
            }),
        )
        .await;
        assert_eq!(next_type(&mut host, "room_update").await["max_players"], 2);
        next_type(&mut guest, "room_update").await;
        assert_eq!(
            next_type(&mut host, "room_started").await["status"],
            "running"
        );
        next_type(&mut guest, "room_started").await;

        let input = json!({
            "type": "input",
            "frame": 6,
            "player": 2,
            "buttons": 32768,
            "stick_x": 12,
            "stick_y": -30
        });
        send_json(&mut guest, input.clone()).await;
        assert_eq!(next_json(&mut host).await, input);

        let state = Bytes::from_static(&[0x4e, 0x36, 0x34, 0x53, 4, 2, 3, 4]);
        host.send(TestMessage::Binary(state.clone())).await.unwrap();
        assert_eq!(
            guest.next().await.unwrap().unwrap(),
            TestMessage::Binary(state)
        );

        guest.close(None).await.unwrap();
        assert_eq!(
            next_type(&mut host, "pause").await["reason"],
            "player_disconnected"
        );
        let update = next_type(&mut host, "room_update").await;
        assert_eq!(update["status"], "lobby");
        assert_eq!(update["player_slots"], json!([1]));
        send_json(
            &mut host,
            json!({
                "type": "input", "frame": 7, "player": 1,
                "buttons": 0, "stick_x": 0, "stick_y": 0
            }),
        )
        .await;
        assert!(
            tokio::time::timeout(Duration::from_millis(50), host.next())
                .await
                .is_err()
        );

        let (mut replacement, _) = connect_async(&url).await.unwrap();
        send_json(
            &mut replacement,
            create_message(json!({ "create": false, "room": 1 })),
        )
        .await;
        assert_eq!(next_type(&mut replacement, "room_join").await["player"], 2);
        next_type(&mut host, "room_started").await;
        next_type(&mut replacement, "room_started").await;

        send_json(
            &mut host,
            json!({
                "type": "room_rom_change",
                "game_name": "Replacement Game",
                "file_name": "replacement.z64",
                "rom_hash": "b".repeat(64),
                "match_key": "replacement-game-and-settings"
            }),
        )
        .await;
        assert_eq!(
            next_type(&mut host, "rom_change").await["game_name"],
            "Replacement Game"
        );
        next_type(&mut replacement, "rom_change").await;
        send_json(
            &mut replacement,
            json!({ "type": "rom_ready", "rom_hash": "b".repeat(64) }),
        )
        .await;
        assert_eq!(next_type(&mut host, "rom_ready").await["player"], 2);
        send_json(
            &mut host,
            json!({ "type": "room_restart", "room": 1, "rom_hash": "b".repeat(64) }),
        )
        .await;
        assert_eq!(
            next_type(&mut replacement, "room_restart").await["player"],
            1
        );

        host.close(None).await.unwrap();
        next_type(&mut replacement, "pause").await;
        let promoted = next_type(&mut replacement, "room_join").await;
        assert_eq!(promoted["role"], "host");
        assert_eq!(promoted["player"], 1);
        server.abort();
    }

    #[tokio::test]
    async fn host_can_swap_player_one_and_transfer_authority() {
        let (address, server) = spawn_server(false).await;
        let url = format!("ws://{address}/netplay");
        let (mut host, _) = connect_async(&url).await.unwrap();
        let (mut guest, _) = connect_async(&url).await.unwrap();

        send_json(
            &mut host,
            create_message(json!({
                "player_name": "Original Host",
                "wait_for_full": false
            })),
        )
        .await;
        next_type(&mut host, "room_join").await;
        next_type(&mut host, "room_update").await;
        send_json(
            &mut guest,
            create_message(json!({
                "create": false,
                "room": 1,
                "player_name": "New Host",
                "max_players": null
            })),
        )
        .await;
        next_type(&mut guest, "room_join").await;
        next_type(&mut host, "room_started").await;
        next_type(&mut guest, "room_started").await;

        send_json(
            &mut host,
            json!({ "type": "player_move", "player": 1, "target": 2 }),
        )
        .await;
        next_type(&mut host, "pause").await;
        next_type(&mut guest, "pause").await;
        let old_assignment = next_type(&mut host, "player_assignment").await;
        let new_assignment = next_type(&mut guest, "player_assignment").await;
        assert_eq!(old_assignment["player"], 2);
        assert_eq!(old_assignment["role"], "client");
        assert_eq!(new_assignment["player"], 1);
        assert_eq!(new_assignment["role"], "host");
        next_type(&mut host, "room_started").await;
        next_type(&mut guest, "room_started").await;

        send_json(
            &mut guest,
            json!({ "type": "pause", "frame": 0, "reason": "new_host_test" }),
        )
        .await;
        assert_eq!(next_type(&mut host, "pause").await["player"], 1);
        send_json(
            &mut host,
            json!({ "type": "pause", "frame": 0, "reason": "old_host_test" }),
        )
        .await;
        assert!(
            next_type(&mut host, "error").await["message"]
                .as_str()
                .unwrap()
                .contains("Only the host")
        );

        host.close(None).await.unwrap();
        guest.close(None).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn capacity_is_a_maximum_and_do_not_disturb_approves_joins() {
        let (address, server) = spawn_server(false).await;
        let url = format!("ws://{address}/netplay");
        let (mut host, _) = connect_async(&url).await.unwrap();
        let (mut guest, _) = connect_async(&url).await.unwrap();

        send_json(
            &mut host,
            create_message(json!({
                "max_players": 4,
                "approval_required": true,
                "wait_for_full": false,
                "player_name": "Host"
            })),
        )
        .await;
        next_type(&mut host, "room_join").await;
        next_type(&mut host, "room_update").await;

        send_json(
            &mut guest,
            create_message(json!({
                "create": false,
                "room": 1,
                "max_players": null,
                "player_name": "Guest"
            })),
        )
        .await;
        let pending = next_type(&mut guest, "join_pending").await;
        let request = next_type(&mut host, "join_request").await;
        assert_eq!(request["player_name"], "Guest");
        send_json(
            &mut host,
            json!({
                "type": "join_decision",
                "request_id": pending["request_id"],
                "approved": true
            }),
        )
        .await;
        assert_eq!(
            next_type(&mut host, "join_resolved").await["approved"],
            true
        );
        assert_eq!(next_type(&mut guest, "room_join").await["player"], 2);
        next_type(&mut host, "room_update").await;
        next_type(&mut guest, "room_update").await;
        assert_eq!(next_type(&mut host, "room_started").await["players"], 2);
        next_type(&mut guest, "room_started").await;

        host.close(None).await.unwrap();
        guest.close(None).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn rom_cache_has_cors_and_requires_an_active_room() {
        let (address, server) = spawn_server(true).await;
        let http_url = format!("http://{address}/netplay/roms/");
        let bytes = Bytes::from_static(b"test-only-rom-bytes");
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let client = reqwest::Client::new();

        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("{http_url}{hash}"))
            .header("origin", "https://example.github.io")
            .header("access-control-request-method", "PUT")
            .send()
            .await
            .unwrap();
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            preflight.headers()["access-control-allow-origin"],
            HeaderValue::from_static("*")
        );

        let bad_upload = client
            .put(format!("{http_url}{}", "b".repeat(64)))
            .body(bytes.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(bad_upload.status(), StatusCode::UNPROCESSABLE_ENTITY);

        let upload = client
            .put(format!("{http_url}{hash}"))
            .body(bytes.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(upload.status(), StatusCode::CREATED);
        assert_eq!(
            client
                .get(format!("{http_url}{hash}"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );

        let websocket_url = format!("ws://{address}/netplay");
        let (mut host, _) = connect_async(websocket_url).await.unwrap();
        send_json(
            &mut host,
            create_message(json!({ "rom_hash": hash.clone() })),
        )
        .await;
        assert_eq!(next_json(&mut host).await["rom_available"], true);

        let download = client
            .get(format!("{http_url}{hash}"))
            .send()
            .await
            .unwrap();
        assert_eq!(download.status(), StatusCode::OK);
        assert_eq!(download.bytes().await.unwrap(), bytes);
        host.close(None).await.unwrap();
        server.abort();
    }
}
