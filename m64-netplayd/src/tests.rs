use super::*;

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

mod unit {
    use super::*;
    use clap::CommandFactory;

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


    #[test]
    fn config_rejects_zero_capacity_limits() {
        for flag in [
            "--max-connections",
            "--max-rooms",
            "--client-queue-capacity",
            "--max-websocket-message-bytes",
            "--max-rom-bytes",
            "--rom-cache-bytes",
            "--max-concurrent-rom-uploads",
        ] {
            let cli = Cli::try_parse_from(["netplayd", flag, "0"]).unwrap();
            let error = Config::from_cli(&cli).expect_err(flag);
            assert_eq!(
                error, "netplay capacity limits must be greater than zero",
                "{flag}"
            );
        }
    }

    #[test]
    fn paths_tls_and_flags() {
        let mut cli = Cli::try_parse_from([
            "netplayd", "--path", "relay///", "--webtransport-port", "7777",
            "--webtransport-key", "key.pem", "--webtransport-cert", "cert.pem",
        ]).unwrap();
        let config = Config::from_cli(&cli).unwrap();
        assert_eq!(config.path, "/relay");
        assert_eq!(config.webtransport_listen.port(), 7777);
        assert_eq!(config.webtransport_identity, Some(("cert.pem".into(), "key.pem".into())));
        cli.webtransport_cert = None;
        assert!(Config::from_cli(&cli).unwrap_err().contains("provided together"));
        cli.webtransport_key = None;
        for reserved in ["/", "", "///"] {
            cli.path = reserved.into();
            assert!(Config::from_cli(&cli).unwrap_err().contains("health checks"));
        }
        assert!(boolish_value("YeS").unwrap());
        assert!(!boolish_value("OFF").unwrap());
        assert!(boolish_value("sometimes").is_err());
        assert!(valid_log_filter("netplayd=invalid").is_err());
    }

    fn ip() -> IpAddr {
        [127, 0, 0, 1].into()
    }

    fn connect(app: &AppState) -> (ConnectionId, mpsc::Receiver<Outbound>) {
        let (tx, rx) = mpsc::channel(app.config().client_queue_capacity);
        (app.register(ip(), tx).unwrap(), rx)
    }

    fn text(message: Outbound) -> Value {
        let Outbound::Text(raw) = message else { panic!("expected text") };
        serde_json::from_str(&raw).unwrap()
    }

    fn recv(rx: &mut mpsc::Receiver<Outbound>, kind: &str) -> Value {
        let message = text(rx.try_recv().unwrap());
        assert_eq!(message["type"], kind, "{message}");
        message
    }

    #[test]
    fn trusted_proxy_address_priority_and_fallback() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "192.0.2.1".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.2, 192.0.2.4".parse().unwrap());
        let addr = SocketAddr::new(ip(), 123);
        let mut config = test_config(false);
        assert_eq!(AppState::new(config.clone()).request_ip(addr, &headers), ip());
        config.trust_proxy = true;
        let app = AppState::new(config);
        for (forwarded, expected) in [
            ("proto=https; For=\"[2001:db8::2]:81\", for=192.0.2.5", "2001:db8::2"),
            ("for=[2001:db8::1]", "2001:db8::1"), ("for=192.0.2.3", "192.0.2.3"),
            ("for=unknown", "192.0.2.2"),
        ] {
            headers.insert(header::FORWARDED, forwarded.parse().unwrap());
            assert_eq!(app.request_ip(addr, &headers).to_string(), expected);
        }
        headers.insert("x-forwarded-for", "invalid".parse().unwrap());
        assert_eq!(app.request_ip(addr, &headers).to_string(), "192.0.2.1");
        assert_eq!(app.request_ip(addr, &HeaderMap::new()), ip());
    }

    #[test]
    fn registration_limits_and_cleanup() {
        let mut config = test_config(false);
        config.max_connections = 2;
        config.max_connections_per_ip = 1;
        let app = AppState::new(config);
        let (id, _rx) = connect(&app);
        let other = [192, 0, 2, 3].into();
        assert!(!app.registration_available(ip()));
        assert!(app.registration_available(other));
        let (tx, _rx) = mpsc::channel(1);
        assert!(app.register(ip(), tx.clone()).unwrap_err().contains("per-IP"));
        let id2 = app.register(other, tx.clone()).unwrap();
        assert!(!app.registration_available([192, 0, 2, 4].into()));
        assert!(app.register(ip(), tx).unwrap_err().contains("relay is at"));
        app.disconnect(id);
        app.disconnect(id);
        assert!(app.registration_available(ip()));
        assert!(!app.registration_available(other));
        app.disconnect(id2);
        assert!(app.inner.relay.lock().connections_by_ip.is_empty());
    }

    #[test]
    fn backpressure_drops_only_the_failed_client_and_delivers_cleanup() {
        let mut config = test_config(false);
        config.max_connections_per_ip = 0;
        config.client_queue_capacity = 3;
        let app = AppState::new(config);
        let (host, mut host_rx) = connect(&app);
        assert!(app.registration_available(ip()));
        let (guest, mut guest_rx) = connect(&app);
        app.process(host, Incoming::Text(create_message(json!({})).to_string()));
        recv(&mut host_rx, "room_join");
        recv(&mut host_rx, "room_update");
        app.process(guest, Incoming::Text(join(1).to_string()));
        recv(&mut host_rx, "room_update");
        recv(&mut host_rx, "room_started");
        app.process(host, Incoming::Binary(Bytes::from_static(b"state")));
        assert_eq!(recv(&mut host_rx, "pause")["reason"], "player_disconnected");
        assert_eq!(recv(&mut host_rx, "room_update")["player_slots"], json!([1]));
        recv(&mut guest_rx, "room_join");
        recv(&mut guest_rx, "room_update");
        recv(&mut guest_rx, "room_started");
        assert!(guest_rx.is_closed());
        app.process(guest, Incoming::Ping(Bytes::new()));
        app.process(host, Incoming::Ping(Bytes::from_static(b"ping")));
        assert!(matches!(host_rx.try_recv(), Ok(Outbound::Pong(b)) if b == "ping"));
        drop(host_rx);
        app.process(host, Incoming::Ping(Bytes::new()));
        assert!(app.inner.relay.lock().clients.is_empty());
    }

    fn join(room: RoomId) -> Value {
        json!({"type":"room_join", "protocol":7, "room":room, "match_key":"same-game-and-settings"})
    }

    // Examine recipients before dispatch, so an extra broadcast is a test failure.
    fn send(relay: &mut RelayState, id: ConnectionId, msg: Value) -> Vec<Delivery> {
        relay.handle_text(id, msg.to_string(), &test_config(false))
    }

    fn delivery(ds: &[Delivery], targets: &[ConnectionId], kind: &str) -> Value {
        let mut messages = ds.iter().map(|d| (&d.targets, text(d.payload.clone())))
            .filter(|(_, m)| m["type"] == kind);
        let (actual, m) = messages.next().unwrap_or_else(|| panic!("missing {kind}"));
        assert_eq!(actual, targets, "{kind}");
        assert!(messages.next().is_none(), "duplicate {kind}");
        m
    }

    fn error(ds: &[Delivery], id: ConnectionId, expected: &str) {
        assert_eq!(ds.len(), 1);
        let m = delivery(ds, &[id], "error");
        assert!(m["message"].as_str().unwrap().contains(expected), "{m}");
    }

    fn deny(relay: &mut RelayState, id: ConnectionId, msg: Value, expected: &str) {
        error(&send(relay, id, msg), id, expected);
    }

    #[test]
    fn malformed_messages_probes_and_prejoin_guards() {
        let r = &mut RelayState::default();
        for (s, why) in [(" ".repeat(65537), "too large"), ("{".into(), "Malformed")] {
            error(&r.handle_text(7, s, &test_config(false)), 7, why);
        }
        deny(r, 7, json!([]), "Unknown");
        for (kind, why) in [
            ("unknown", "Unknown"), ("latency_ping", "invalid"), ("room_list_request", "protocol"),
            ("room_info_request", "protocol"), ("room_join", "protocol"), ("player_move", "host"),
            ("join_decision", "host"), ("room_settings", "Join"), ("player_settings", "Join"),
            ("room_rom_change", "Join"), ("input", "not started"),
        ] {
            deny(r, 7, json!({"type":kind}), why);
        }
        error(&r.handle_binary(7, Bytes::new()), 7, "before");
        deny(r, 7, json!({"type":"latency_ping", "id":1}), "invalid");
        deny(r, 7, json!({"type":"latency_ping", "id":9007199254740992_i64, "sent_at":1}), "invalid");
        let ping = json!({"type":"latency_ping", "id":9007199254740991_i64, "sent_at":2.5});
        assert!(valid_latency_probe_datagram(ping.to_string().as_bytes()));
        let pong = delivery(&send(r, 7, ping), &[7], "latency_pong");
        assert_eq!(pong, json!({"type":"latency_pong", "id":9007199254740991_i64, "sent_at":2.5}));
        for bad in ["{".to_owned(), " ".repeat(513), "{}".into(),
            json!({"type":"latency_ping", "id":-1, "sent_at":42}).to_string(),
            json!({"type":"latency_ping", "id":0, "sent_at":"now"}).to_string()] {
            assert!(!valid_latency_probe_datagram(bad.as_bytes()));
        }
        assert!(r.rooms.is_empty());
    }

    #[test]
    fn invalid_creation_does_not_reserve_a_room() {
        let r = &mut RelayState::default();
        for (overrides, why) in [
            (json!({"match_key":""}), "key"), (json!({"matchmake":true, "match_key":"x".repeat(4097)}), "key"),
            (json!({"game_name":" "}), "game name"), (json!({"game_name":"x".repeat(121)}), "game name"),
            (json!({"max_players":1}), "size"), (json!({"max_players":5}), "size"),
            (json!({"input_delay":-1}), "delay"), (json!({"input_delay":31}), "delay"),
            (json!({"rom_hash":"g".repeat(64)}), "SHA-256"), (json!({"room_name":null}), "Room names"),
            (json!({"hidden":1}), "Hidden"), (json!({"wait_for_full":0}), "Wait-for-full"),
            (json!({"approval_required":"yes"}), "approval"), (json!({"player_name":"x".repeat(25)}), "Player"),
        ] {
            deny(r, 1, create_message(overrides), why);
        }
        for name in ["", " leading", "trailing ", "?", &"x".repeat(33)] {
            deny(r, 1, create_message(json!({"room_name":name})), "Room names");
        }
        assert!(r.rooms.is_empty());
        let mut valid = create_message(json!({"room_name":"_Room 2_", "player_name":" A_- 1 ",
            "match_key":"k".repeat(4096), "input_delay":30, "game_name":"g".repeat(120)}));
        valid.as_object_mut().unwrap().remove("max_players");
        let m = delivery(&send(r, 1, valid), &[1], "room_join");
        assert_eq!(m["max_players"], 4);
        assert_eq!(m["player_list"][0]["name"], "A_- 1");
        assert_eq!(m["room"], 1);
        let config = Config { max_rooms: 1, ..test_config(false) };
        error(&r.handle_text(2, create_message(json!({})).to_string(), &config), 2, "room limit");
    }

    #[test]
    fn room_discovery_and_join_errors() {
        let r = &mut RelayState::default();
        for kind in ["room_join", "room_info_request"] {
            for (room, why) in [(0, "positive"), (9007199254740992_u64, "positive"), (1, "exist")] {
                deny(r, 8, json!({"type":kind,"protocol":7,"room":room}), why);
            }
        }
        send(r, 1, create_message(json!({"hidden":true})));
        send(r, 2, create_message(json!({})));
        deny(r, 1, join(2), "already joined");
        deny(r, 8, json!({"type":"room_join","protocol":7,"room":2}), "compatibility");
        let list = json!({"type":"room_list_request","protocol":7,"match_key":"different"});
        let rooms = &delivery(&send(r, 8, list.clone()), &[8], "room_list")["rooms"];
        assert_eq!(rooms.as_array().unwrap().len(), 1);
        assert_eq!(rooms[0]["room"], 2);
        assert_eq!(rooms[0]["compatible"], false);
        let info = json!({"type":"room_info_request","protocol":7,"room":2});
        assert_eq!(delivery(&send(r, 8, info.clone()), &[8], "room_info")["match_key"], "same-game-and-settings");
        send(r, 3, join(2));
        deny(r, 8, join(2), "full");
        deny(r, 8, info, "not accepting");
        assert_eq!(delivery(&send(r, 8, list), &[8], "room_list")["rooms"], json!([]));
        assert_eq!(match_key_error("{}", "?"), "Room compatibility key differs.");
        assert_eq!(match_key_error("{}", r#"{"other":true}"#), "Room compatibility key differs.");
        let key = json!({"build_id":"é".repeat(100)}).to_string();
        assert_eq!(match_key_error(&key, "{}"), format!("emulator build (room \"{}..., this device missing)", "é".repeat(96)));
    }

    #[test]
    fn matchmaking_reuses_only_compatible_open_slots_and_preserves_empty_rooms_until_expiry() {
        let app = AppState::new(test_config(false));
        let (a, _a) = connect(&app);
        let (b, _b) = connect(&app);
        let (c, _c) = connect(&app);
        let (d, _d) = connect(&app);
        let (e, _e) = connect(&app);
        let (f, _f) = connect(&app);
        let mut relay = app.inner.relay.lock();
        let r = &mut *relay;
        let auto = create_message(json!({"matchmake":true}));
        send(r, a, create_message(json!({"match_key":"other"})));
        send(r, b, create_message(json!({"max_players":3})));
        assert_eq!(delivery(&send(r, c, auto.clone()), &[c], "room_join")["room"], 3);
        assert_eq!(delivery(&send(r, d, auto.clone()), &[c,d], "room_started")["room"], 3);
        assert_eq!(delivery(&send(r, e, auto.clone()), &[e], "room_join")["room"], 4);
        r.disconnect_client(e);
        assert_eq!(delivery(&send(r, f, auto), &[f], "room_join")["role"], "host");
        assert_eq!(r.peers[&f].room, Some(4));
        r.disconnect_client(b);
        let until = r.rooms[&2].empty_since.unwrap() + app.config().empty_room_ttl;
        r.expire_at(app.config(), until);
        let list = json!({"type":"room_list_request", "protocol":7});
        let visible = &delivery(&send(r, a, list), &[a], "room_list")["rooms"];
        assert_eq!(visible.as_array().unwrap().len(), 2);
        assert_eq!(visible[0]["room"], 1);
        assert_eq!(visible[1]["room"], 4);
        assert!(r.rooms.contains_key(&2));
        r.expire_at(app.config(), until + Duration::from_nanos(1));
        assert!(!r.rooms.contains_key(&2));
        assert_eq!(r.rooms.len(), 3);
    }

    #[test]
    fn approval_decline_disconnect_and_host_migration() {
        let app = AppState::new(test_config(false));
        let (host, _h) = connect(&app);
        let (client, _c) = connect(&app);
        let (guest, _g) = connect(&app);
        let (late, _l) = connect(&app);
        let mut relay = app.inner.relay.lock();
        let r = &mut *relay;
        send(r, host, create_message(json!({"approval_required":true, "max_players":4})));
        let pending = send(r, client, join(1));
        let request = delivery(&pending, &[host], "join_request");
        assert_eq!(request["player_name"], "Player_2");
        assert_eq!(request["request_id"], delivery(&pending, &[client], "join_pending")["request_id"]);
        deny(r, client, join(1), "already pending");
        let decide = |id:u64, approved| json!({"type":"join_decision","request_id":id,"approved":approved});
        for invalid in [decide(0, true), decide(9007199254740992, true), json!({"type":"join_decision","request_id":1})] {
            deny(r, host, invalid, "invalid");
        }
        let denied = send(r, host, decide(1, false));
        assert_eq!(denied.len(), 3);
        assert_eq!(delivery(&denied[..1], &[host], "join_resolved")["approved"], false);
        assert_eq!(delivery(&denied[1..], &[client], "join_resolved")["approved"], false);
        error(&denied[2..], client, "declined");
        deny(r, host, decide(1, true), "no longer pending");
        send(r, client, join(1));
        let approved = send(r, host, decide(2, true));
        assert_eq!(delivery(&approved, &[client], "room_join")["player"], 2);
        assert_eq!(delivery(&approved, &[host,client], "room_started")["room"], 1);
        deny(r, client, decide(2, true), "Only the host");
        send(r, guest, join(1));
        send(r, late, join(1));
        r.disconnect_client(late);
        deny(r, host, decide(4, true), "no longer pending");
        let swapped = send(r, host, json!({"type":"player_move", "player":1,"target":2}));
        assert_eq!(delivery(&swapped, &[client], "join_request")["request_id"], 3);
        deny(r, host, decide(3, true), "Only the host");
        let migrated = r.disconnect_client(client);
        assert_eq!(delivery(&migrated, &[host], "room_join")["role"], "host");
        assert_eq!(delivery(&migrated, &[host], "join_request")["request_id"], 3);
        let abandoned = r.disconnect_client(host);
        assert!(delivery(&abandoned, &[guest], "error")["message"].as_str().unwrap().contains("disconnected"));
        assert_eq!(delivery(&send(r, guest, join(1)), &[guest], "room_join")["role"], "host");
        assert!(r.rooms[&1].empty_since.is_none());
        deny(r, guest, decide(3, true), "no longer pending");
    }

    #[test]
    fn host_departure_restarts_only_when_the_remaining_players_meet_policy() {
        for wait in [false, true] {
            let app = AppState::new(test_config(false));
            let (host, _h) = connect(&app);
            let (second, _s) = connect(&app);
            let (third, _t) = connect(&app);
            let mut relay = app.inner.relay.lock();
            let r = &mut *relay;
            send(r, host, create_message(json!({"max_players":3, "wait_for_full":wait})));
            send(r, second, join(1));
            send(r, third, join(1));
            let events = r.disconnect_client(host);
            assert_eq!(delivery(&events, &[second, third], "pause")["reason"], "player_disconnected");
            let migrated = delivery(&events, &[second], "room_join");
            assert_eq!(migrated["role"], "host");
            assert_eq!(migrated["player"], 1);
            assert_eq!(delivery(&events, &[second, third], "room_update")["player_slots"], json!([1,3]));
            if wait {
                assert_eq!(events.len(), 3);
                drop(relay);
                let (replacement, _rx) = connect(&app);
                assert_ne!(replacement, host);
                let joined = send(&mut app.inner.relay.lock(), replacement, join(1));
                assert_eq!(delivery(&joined, &[second, replacement, third], "room_started")["status"], "running");
            } else {
                assert_eq!(events.len(), 4);
                assert_eq!(delivery(&events, &[second, third], "room_started")["player_slots"], json!([1,3]));
            }
        }
    }

    #[test]
    fn settings_and_slot_moves_preserve_player_identity_and_start_policy() {
        let r = &mut RelayState::default();
        send(r, 11, create_message(json!({"max_players":3,"wait_for_full":true})));
        let waiting = send(r, 12, join(1));
        assert_eq!(delivery(&waiting, &[11,12], "room_update")["status"], "lobby");
        let settings = json!({"type":"room_settings","room_name":"Lobby 2","hidden":true});
        deny(r, 12, settings.clone(), "host");
        deny(r, 11, json!({"type":"room_settings"}), "required");
        for (field, val, why) in [
            ("room_name", json!("-"), "Room names"), ("hidden", json!(1), "Hidden"),
            ("wait_for_full", json!(0), "policy"), ("approval_required", json!(null), "policy"),
            ("max_players", json!(1), "size"),
        ] {
            let mut invalid = settings.clone();
            invalid[field] = val;
            deny(r, 11, invalid, why);
            assert!(!r.rooms[&1].hidden);
        }
        deny(r, 12, json!({"type":"player_settings","player_name":"  "}), "invalid");
        let renamed = send(r, 12, json!({"type":"player_settings","player_name":" Kit "}));
        assert_eq!(delivery(&renamed, &[11,12], "room_update")["player_list"][1]["name"], "Kit");
        let mv = |player, target| json!({"type":"player_move", "player":player, "target":target});
        deny(r, 12, mv(2, 3), "host");
        for (from,to) in [(256,2), (0,2), (4,2), (2,0), (2,4), (2,2)] {
            deny(r, 11, mv(from,to), "invalid");
        }
        deny(r, 11, mv(3,2), "empty");
        deny(r, 11, mv(1,3), "connected");
        let moved = send(r, 11, mv(2,3));
        assert_eq!(moved.len(), 3);
        assert_eq!(delivery(&moved[1..2], &[12], "player_assignment")["player"], 3);
        let mut resized = settings.clone();
        resized["max_players"] = json!(2);
        deny(r, 11, resized.clone(), "exclude");
        let full = send(r, 13, join(1));
        assert_eq!(delivery(&full, &[11,13,12], "room_started")["player_slots"], json!([1,2,3]));
        let modified = send(r, 11, settings.clone());
        assert_eq!(delivery(&modified, &[11,13,12], "room_update")["status"], "running");
        resized["max_players"] = json!(4);
        resized["approval_required"] = json!(false);
        let paused = send(r, 11, resized.clone());
        assert_eq!(delivery(&paused, &[11,13,12], "pause")["reason"], "waiting_for_room");
        resized["wait_for_full"] = json!(false);
        let resumed = send(r, 11, resized.clone());
        assert_eq!(delivery(&resumed, &[11,13,12], "room_started")["status"], "running");
        assert_eq!(send(r, 11, settings).len(), 1);
        let swapped = send(r, 11, mv(3,1));
        assert_eq!(delivery(&swapped, &[11,13,12], "pause")["reason"], "players_moved");
        assert_eq!(delivery(&swapped, &[12,13,11], "room_started")["player_list"][0], json!({"player":1,"name":"Kit"}));
        deny(r, 11, resized.clone(), "host");
        assert_eq!(delivery(&send(r, 12, resized), &[12,13,11], "room_update")["hidden"], true);
    }

    #[test]
    fn host_rom_change_validates_all_fields_before_mutating() {
        let r = &mut RelayState::default();
        send(r, 1, create_message(json!({})));
        send(r, 2, join(1));
        let change = json!({"type":"room_rom_change", "game_name":" New ", "file_name":"new.z64",
            "rom_hash":"1".repeat(64), "match_key":"new-key"});
        deny(r, 2, change.clone(), "host");
        for (field,value) in [("game_name"," ".into()), ("game_name","x".repeat(121)),
            ("file_name",String::new()), ("file_name","x".repeat(181)), ("rom_hash","a".into()),
            ("match_key",String::new())] {
            let mut invalid = change.clone();
            invalid[field] = json!(value);
            deny(r, 1, invalid, "metadata");
            assert_eq!(r.rooms[&1].match_key, "same-game-and-settings");
        }
        let changed = delivery(&send(r, 1, change), &[1,2], "rom_change");
        assert_eq!(changed["file_name"], "new.z64");
        assert_eq!(changed["game_name"], "New");
        assert_eq!(r.rooms[&1].match_key, "new-key");
        assert!(!r.room_uses_rom(&"a".repeat(64)));
    }

    #[test]
    fn forwarding_enforces_authority_and_recipient_boundaries() {
        let app = AppState::new(test_config(false));
        let (h, _h) = connect(&app);
        let (a, _a) = connect(&app);
        let (b, _b) = connect(&app);
        let mut relay = app.inner.relay.lock();
        let r = &mut *relay;
        send(r, h, create_message(json!({"max_players":3})));
        assert!(send(r, h, json!({"type":"input"})).is_empty());
        deny(r, h, json!({"type":"error"}), "not started");
        error(&r.handle_binary(h, Bytes::new()), h, "before");
        assert_eq!(delivery(&send(r, h, json!({"type":"room_restart"})), &[], "room_restart")["player"], 1);
        send(r, a, join(1));
        let late = send(r, b, join(1));
        assert_eq!(delivery(&late, &[h,a], "pause")["reason"], "player_joining");
        assert_eq!(delivery(&late, &[h,a,b], "room_started")["players"], 3);
        for kind in ["pause", "resume", "checkpoint_confirm", "desync", "room_restart"] {
            deny(r, a, json!({"type":kind}), "host");
            assert_eq!(delivery(&send(r, h, json!({"type":kind})), &[a,b], kind)["player"], 1);
        }
        for kind in ["state_sync_ack", "checkpoint_digest", "checkpoint_ready"] {
            deny(r, h, json!({"type":kind}), "own");
            assert_eq!(delivery(&send(r, b, json!({"type":kind,"player":1})), &[h], kind)["player"], 3);
        }
        deny(r, a, json!({"type":"quality_report","rtt_ms":-1}), "quality");
        deny(r, a, json!({"type":"quality_report","rtt_ms":0,"jitter_ms":60001}), "quality");
        let quality = send(r, a, json!({"type":"quality_report","rtt_ms":0,"jitter_ms":60000}));
        assert_eq!(delivery(&quality, &[h,b], "quality_report")["jitter_ms"], 60000);
        deny(r, a, json!({"type":"input","player":1}), "assigned");
        let input = json!({"type":"input","player":2,"frame":14});
        assert_eq!(delivery(&send(r, a, input.clone()), &[h,b], "input"), input);
        let sample = json!({"type":"input","player":2,"frame":14,"input_epoch":1,"sample":42});
        assert_eq!(delivery(&send(r, a, sample.clone()), &[h], "input"), sample);
        let frame = json!({
            "type":"input","player":1,"frame":15,"input_epoch":1,
            "ports":[0,42,0,0],"fallback":4
        });
        assert_eq!(delivery(&send(r, h, frame.clone()), &[a,b], "input"), frame);
        error(&r.handle_binary(a, Bytes::new()), a, "host");
        let binary = r.handle_binary(h, Bytes::from_static(&[0,255]));
        assert_eq!(binary[0].targets, [a,b]);
        assert!(matches!(&binary[0].payload, Outbound::Binary(bytes) if bytes.as_ref() == [0,255]));
        let left = r.disconnect_client(b);
        assert_eq!(delivery(&left, &[h,a], "room_started")["player_slots"], json!([1,2]));
    }

    #[test]
    fn cache_refresh_eviction_and_exact_ttl() {
        let config = Config { max_rom_cache_bytes: 4, ..test_config(true) };
        let r = &mut RelayState::default();
        assert!(r.cache_rom("first".into(), Bytes::from_static(b"ab"), &config));
        assert!(r.cache_rom("second".into(), Bytes::from_static(b"cd"), &config));
        let old = Instant::now() - Duration::from_secs(1);
        r.rom_cache.get_mut("first").unwrap().last_access = old;
        r.rom_cache.get_mut("second").unwrap().last_access = old;
        assert!(r.cache_rom("first".into(), Bytes::from_static(b"ab"), &config));
        assert_eq!(r.rom_cache_bytes, 4);
        assert!(r.cache_rom("third".into(), Bytes::from_static(b"ef"), &config));
        assert!(!r.rom_cache.contains_key("second"));
        assert_eq!(r.rom_cache["first"].bytes, "ab");
        let until = r.rom_cache["third"].last_access + config.rom_cache_ttl;
        r.expire_at(&config, until);
        assert_eq!(r.rom_cache["third"].bytes, "ef");
        r.expire_at(&config, until + Duration::from_nanos(1));
        assert!(r.rom_cache.is_empty());
        assert_eq!(r.rom_cache_bytes, 0);
    }

    async fn request(app: &AppState, method: Method, hash: &str, data: &'static [u8], status: StatusCode) -> Bytes {
        let response = rom_handler(State(app.clone()), Path(hash.into()), method, Body::from(data)).await;
        assert_eq!(response.status(), status);
        let headers = response.headers();
        assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_METHODS], "GET, HEAD, PUT, OPTIONS");
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        if status == StatusCode::OK {
            assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
            assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
            assert_eq!(headers[header::CONTENT_LENGTH], "3");
        }
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        if status.is_client_error() || status.is_server_error() {
            assert!(serde_json::from_slice::<Value>(&bytes).unwrap()["error"].is_string());
        }
        bytes
    }

    #[tokio::test]
    async fn rom_validation_upload_limits_and_active_room_downloads() {
        let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let off = AppState::new(test_config(false));
        assert!(request(&off, Method::OPTIONS, hash, b"", StatusCode::NO_CONTENT).await.is_empty());
        request(&off, Method::GET, hash, b"", StatusCode::FORBIDDEN).await;
        let config = Config { max_rom_bytes: 3, max_concurrent_rom_uploads: 1, ..test_config(true) };
        let small = AppState::new(Config { max_rom_cache_bytes: 2, ..config.clone() });
        request(&small, Method::PUT, hash, b"abc", StatusCode::INSUFFICIENT_STORAGE).await;
        let app = AppState::new(config);
        request(&app, Method::GET, "abcd", b"", StatusCode::BAD_REQUEST).await;
        request(&app, Method::POST, hash, b"", StatusCode::METHOD_NOT_ALLOWED).await;
        let permit = app.inner.upload_slots.try_acquire().unwrap();
        request(&app, Method::PUT, hash, b"abc", StatusCode::SERVICE_UNAVAILABLE).await;
        drop(permit);
        request(&app, Method::PUT, hash, b"abcd", StatusCode::PAYLOAD_TOO_LARGE).await;
        request(&app, Method::PUT, hash, b"", StatusCode::BAD_REQUEST).await;
        request(&app, Method::PUT, hash, b"abd", StatusCode::UNPROCESSABLE_ENTITY).await;
        assert_eq!(app.inner.relay.lock().rom_cache_bytes, 0);
        let created = request(&app, Method::PUT, hash, b"abc", StatusCode::CREATED).await;
        assert_eq!(serde_json::from_slice::<Value>(&created).unwrap(),
            json!({"cached":true,"hash":hash,"bytes":3,"expires_in_seconds":60}));
        request(&app, Method::GET, hash, b"", StatusCode::NOT_FOUND).await;
        let (host, _rx) = connect(&app);
        app.process(host, Incoming::Text(create_message(json!({"rom_hash":hash})).to_string()));
        assert!(request(&app, Method::HEAD, hash, b"", StatusCode::OK).await.is_empty());
        assert_eq!(request(&app, Method::GET, hash, b"", StatusCode::OK).await, "abc");
        let now = Instant::now() + Duration::from_secs(61);
        app.inner.relay.lock().expire_at(app.config(), now);
        request(&app, Method::GET, hash, b"", StatusCode::NOT_FOUND).await;
    }

    #[tokio::test]
    async fn health_lists_only_occupied_rooms_with_space() {
        let app = AppState::new(test_config(true));
        let (a, _a) = connect(&app);
        let (b, _b) = connect(&app);
        let (c, _c) = connect(&app);
        let (d, _d) = connect(&app);
        for id in [a,b,c] {
            app.process(id, Incoming::Text(create_message(json!({})).to_string()));
        }
        app.process(d, Incoming::Text(join(1).to_string()));
        app.disconnect(c);
        let response = health_handler(State(app)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        let health: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(health["rooms"], 3);
        assert_eq!(health["connections"], 3);
        assert_eq!(health["available_rooms"].as_array().unwrap().len(), 1);
        assert_eq!(health["available_rooms"][0]["room"], 2);
        assert_eq!(health["rom_cache_enabled"], true);
    }

    impl FrameReader for &[u8] {
        async fn read_type(&mut self, byte: &mut [u8]) -> Result<Option<usize>, String> {
            if self.is_empty() { return Ok(None); }
            self.fill(byte).await?;
            Ok(Some(1))
        }

        async fn fill(&mut self, bytes: &mut [u8]) -> Result<(), String> {
            std::io::Read::read_exact(self, bytes).map_err(|_| "truncated".into())
        }
    }

    impl FrameWriter for &mut [u8] {
        async fn send_bytes(&mut self, bytes: &[u8]) -> Result<(), String> {
            std::io::Write::write_all(self, bytes).map_err(|_| "full".into())
        }
    }

    struct Offer<'a> {
        route: &'a str,
        response: &'a std::cell::Cell<u16>,
        handshake: tokio::sync::oneshot::Receiver<Result<(), String>>,
        closed: mpsc::UnboundedSender<(u32, Vec<u8>)>,
    }

    impl SessionOffer for Offer<'_> {
        type Connection = mpsc::UnboundedSender<(u32, Vec<u8>)>;

        fn path(&self) -> &str { self.route }
        fn ip(&self) -> IpAddr { ip() }

        async fn not_found(self) { self.response.set(404); }
        async fn too_many_requests(self) { self.response.set(429); }

        async fn accept(self) -> Result<Self::Connection, String> {
            self.response.set(200);
            self.handshake.await.unwrap()?;
            Ok(self.closed)
        }

        fn close(connection: &Self::Connection, code: u32, reason: &[u8]) {
            connection.send((code, reason.to_vec())).unwrap();
        }
    }

    #[tokio::test]
    async fn webtransport_rejects_before_accept_and_rechecks_capacity_after_handshake() {
        let app = AppState::new(Config { max_connections: 1, ..test_config(false) });
        let response = std::cell::Cell::new(0);
        let (closed, mut events) = mpsc::unbounded_channel();
        let offer = |route| {
            let (complete, handshake) = tokio::sync::oneshot::channel();
            (complete, Offer { route, response: &response, handshake, closed: closed.clone() })
        };
        let (occupied, existing) = connect(&app);
        for (path, status) in [("/wrong", 404), ("/netplay", 429)] {
            let (_, request) = offer(path);
            assert!(admit_session(&app, request).await.unwrap().is_none());
            assert_eq!(response.get(), status);
        }
        assert!(!existing.is_closed());
        app.disconnect(occupied);

        let (finish, request) = offer("/");
        finish.send(Err("handshake reset".into())).unwrap();
        assert!(matches!(admit_session(&app, request).await, Err(e) if e == "handshake reset"));
        assert!(app.registration_available(ip()));
        assert!(events.try_recv().is_err());

        response.set(0);
        let (finish, request) = offer("/netplay");
        let pending = admit_session(&app, request);
        tokio::pin!(pending);
        assert!(futures_util::poll!(&mut pending).is_pending());
        assert_eq!(response.get(), 200);
        let (other, other_rx) = connect(&app);
        finish.send(Ok(())).unwrap();
        assert!(pending.await.unwrap().is_none());
        let (code, reason) = events.try_recv().unwrap();
        assert_eq!(code, 2);
        assert_eq!(reason, b"This netplay relay is at its connection limit.");
        assert!(!other_rx.is_closed());
        app.disconnect(other);

        let (finish, request) = offer("/");
        finish.send(Ok(())).unwrap();
        let mut session = admit_session(&app, request).await.unwrap().unwrap();
        assert_eq!(session.ip, ip());
        assert!(!app.registration_available(ip()));
        app.process(session.connection_id, Incoming::Ping(Bytes::from_static(b"probe")));
        assert!(matches!(session.receiver.try_recv(), Ok(Outbound::Pong(b)) if b == "probe"));
        app.disconnect(session.connection_id);
        assert!(session.receiver.is_closed() && app.registration_available(ip()));
        assert!(events.try_recv().is_err());
    }

    #[tokio::test]
    async fn stream_accept_errors_release_registration_and_only_reject_wrong_preface() {
        let app = AppState::new(test_config(false));
        for (input, why, rejected) in [
            (Err("reset"), "reset", false),
            (Ok(((), &b"N64"[..])), "truncated", false),
            (Ok(((), &b"N64W\x02"[..])), "unsupported", true),
        ] {
            let (id, rx) = connect(&app);
            let mut closed = false;
            let result = accept_frames(&app, id, std::future::ready(input), || closed = true).await;
            assert!(result.unwrap_err().contains(why));
            assert_eq!(closed, rejected);
            assert!(rx.is_closed());
        }
        let (id, rx) = connect(&app);
        let accepted = std::future::ready(Ok::<_,String>(((), &b"N64W\x01more"[..])));
        let (_, rest) = accept_frames(&app, id, accepted, || panic!("rejected v1")).await.unwrap();
        assert_eq!(rest, b"more");
        assert!(!rx.is_closed());
    }

    #[tokio::test]
    async fn frame_wire_bytes_eof_limits_and_truncation() {
        let mut wire = [0; 14];
        let mut dest = &mut wire[..];
        write_webtransport_frame(&mut dest, &Outbound::Pong(Bytes::new())).await.unwrap();
        write_webtransport_frame(&mut dest, &Outbound::Text("é".into())).await.unwrap();
        let payload = Outbound::Binary(Bytes::from_static(&[0,255]));
        write_webtransport_frame(&mut dest, &payload).await.unwrap();
        assert_eq!(wire, [1,0,0,0,2,0xc3,0xa9,2,0,0,0,2,0,255]);
        for size in [4,6] {
            assert_eq!(write_webtransport_frame(&mut &mut wire[..size], &payload).await, Err("full".into()));
        }
        let mut src = &b"\x01\0\0\0\x02hi\x02\0\0\0\x02\0\xff"[..];
        assert!(matches!(read_webtransport_frame(&mut src, 2).await, Ok(Some(Incoming::Text(s))) if s == "hi"));
        assert!(matches!(read_webtransport_frame(&mut src, 2).await, Ok(Some(Incoming::Binary(b))) if b.as_ref() == [0,255]));
        assert!(matches!(read_webtransport_frame(&mut src, 2).await, Ok(None)));
        for (mut bytes, why) in [
            (&[1,0][..], "truncated"), (&[2,0,0,0,1], "truncated"),
            (&[1,0,0,0,3], "2-byte limit"), (&[1,0,0,0,1,255], "UTF-8"),
            (&[3,0,0,0,0], "unknown"),
        ] {
            assert!(matches!(read_webtransport_frame(&mut bytes, 2).await, Err(e) if e.contains(why)));
        }
    }

    #[tokio::test]
    async fn startup_validates_before_binding_and_reports_listener_address() {
        let mut cli = Cli::try_parse_from(["netplayd", "--host", "127.0.0.1", "--port", "6745"]).unwrap();
        let expected = SocketAddr::new(ip(), 6745);
        let (app, tls, bound) = prepare(&cli, |addr| async move { Ok(addr) }).await.unwrap();
        assert_eq!(app.config().listen, expected);
        assert_eq!(bound, expected);
        assert!(tls.is_none());
        let fail = |_| async { Err::<(),_>(std::io::Error::from(std::io::ErrorKind::AddrInUse)) };
        let (code, message) = prepare(&cli, fail).await.err().unwrap();
        assert_eq!(code, 1);
        assert!(message.contains("127.0.0.1:6745"));
        cli.path = "/".into();
        assert!(matches!(prepare(&cli, fail).await, Err((2, e)) if e.contains("health checks")));
        cli.path = "/relay".into();
        cli.webtransport_cert = Some(PathBuf::new());
        cli.webtransport_key = Some(PathBuf::new());
        assert!(matches!(prepare(&cli, fail).await, Err((2, e)) if e.contains("TLS identity")));
    }

    #[tokio::test]
    async fn supervisors_propagate_failure_and_drain_the_other_listener() {
        use std::future::{pending, ready};
        use tokio::sync::watch::Receiver;
        let drain = |mut stop: Receiver<bool>| async move {
            stop.changed().await.unwrap();
            assert!(*stop.borrow());
            Ok(())
        };
        type Listener = fn(Receiver<bool>) -> std::future::Ready<Result<(), String>>;
        let no_transport: Option<Listener> = None;
        let cancel = tokio::task::yield_now();
        assert_eq!(supervise(drain, no_transport, cancel).await, Ok(()));
        let stopped = |mut stop: Receiver<bool>| async move {
            stop.changed().await.unwrap();
            assert!(*stop.borrow());
            Ok(())
        };
        // Let both listeners start before driving completion or shutdown.
        let completed = |_| async {
            tokio::task::yield_now().await;
            Ok(())
        };
        assert_eq!(supervise(completed, Some(stopped), pending()).await, Ok(()));
        let failure = |_| ready(Err("bind failed".to_owned()));
        assert_eq!(supervise(drain, Some(failure), pending()).await, Err("bind failed".into()));
        let eof = |_| ready(Ok(()));
        let unexpected = supervise(drain, Some(eof), pending()).await.unwrap_err();
        assert!(unexpected.contains("stopped unexpectedly"));
        let shutdown_failure = |mut stop: Receiver<bool>| async move {
            stop.changed().await.unwrap();
            Err("close failed".into())
        };
        assert_eq!(
            supervise(drain, Some(shutdown_failure), tokio::task::yield_now()).await,
            Err("close failed".into())
        );
        let crashed = |mut stop: Receiver<bool>| async move {
            stop.changed().await.unwrap();
            panic!("transport task panicked during shutdown")
        };
        let failure = supervise(drain, Some(crashed), tokio::task::yield_now()).await.unwrap_err();
        assert!(failure.starts_with("WebTransport task failed:"));
    }

    #[tokio::test]
    async fn custom_route_serves_cache_preflight_and_rejects_plain_http_upgrade() {
        use axum::extract::Request;
        use std::convert::Infallible;

        async fn call(
            mut service: impl axum::ServiceExt<Request, Response = Response, Error = Infallible>,
            method: Method,
            path: &str,
        ) -> Response {
            std::future::poll_fn(|cx| service.poll_ready(cx)).await.unwrap();
            let request = Request::builder()
                .method(method)
                .uri(path)
                .extension(ConnectInfo(SocketAddr::new(ip(), 3456)))
                .body(Body::empty())
                .unwrap();
            service.call(request).await.unwrap()
        }

        let config = Config { path: "/custom".into(), ..test_config(false) };
        assert!(accepts_session_path(&config, "/"));
        assert!(accepts_session_path(&config, "/custom"));
        assert!(!accepts_session_path(&config, "/netplay"));
        let router = build_router(AppState::new(config));
        let preflight = call(router.clone(), Method::OPTIONS, "/custom/roms/abc").await;
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
        let plain = call(router.clone(), Method::GET, "/custom").await;
        assert_eq!(plain.status(), StatusCode::BAD_REQUEST);
        let health = call(router, Method::GET, "/healthz").await;
        let body = to_bytes(health.into_body(), 4096).await.unwrap();
        let info: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(info["webtransport_path"], "/custom");
        assert_eq!(info["connections"], 0);
    }

    #[tokio::test]
    async fn framed_stream_dispatch_stops_at_first_bad_frame_or_failed_write() {
        let app = AppState::new(test_config(false));
        let (id, mut rx) = connect(&app);
        let mut input = &b"\x01\0\0\0\x01{\x02\0\0\0\x01x\x03\0\0\0\0tail"[..];
        let error = receive_frames(&app, id, &mut input).await.unwrap_err();
        assert!(error.contains("unknown"));
        assert_eq!(input, b"tail");
        assert!(recv(&mut rx, "error")["message"].as_str().unwrap().contains("Malformed"));
        assert!(recv(&mut rx, "error")["message"].as_str().unwrap().contains("before"));
        assert_eq!(receive_frames(&app, id, &mut &b""[..]).await, Ok(()));

        let (tx, mut rx) = mpsc::channel(4);
        tx.try_send(Outbound::Pong(Bytes::new())).unwrap();
        for text in ["a", "b", "c"] {
            tx.try_send(Outbound::Text(text.into())).unwrap();
        }
        drop(tx);
        let mut first = [0; 6];
        send_frames(&mut &mut first[..], &mut rx).await;
        assert_eq!(&first, b"\x01\0\0\0\x01a");
        assert_eq!(rx.len(), 1);
        let mut last = [0; 6];
        send_frames(&mut &mut last[..], &mut rx).await;
        assert_eq!(&last, b"\x01\0\0\0\x01c");
    }

    #[tokio::test]
    async fn transport_reset_is_not_clean_eof() {
        struct Reset;
        impl FrameReader for Reset {
            async fn read_type(&mut self, _: &mut [u8]) -> Result<Option<usize>, String> {
                Err("connection reset".into())
            }

            async fn fill(&mut self, _: &mut [u8]) -> Result<(), String> {
                panic!("must not consume a header after reset")
            }
        }
        assert!(matches!(
            read_webtransport_frame(&mut Reset, 10).await,
            Err(e) if e == "connection reset"
        ));
    }

    // Immediate in-memory duplex: dropping the output receiver simulates a failed send.
    struct Socket {
        input: VecDeque<Result<WsMessage, ()>>,
        output: mpsc::UnboundedSender<WsMessage>,
    }

    use std::{pin::Pin, task::{Context, Poll}};

    impl futures_util::Stream for Socket {
        type Item = Result<WsMessage, ()>;

        fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Ready(self.input.pop_front())
        }
    }

    impl futures_util::Sink<WsMessage> for Socket {
        type Error = ();

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
            Poll::Ready(if self.output.is_closed() { Err(()) } else { Ok(()) })
        }

        fn start_send(self: Pin<&mut Self>, message: WsMessage) -> Result<(), ()> {
            self.output.send(message).map_err(|_| ())
        }

        fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
            self.poll_ready(cx)
        }

        fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
            self.poll_flush(cx)
        }
    }

    #[tokio::test]
    async fn websocket_replies_close_admission_and_io_failure_cleanup() {
        let app = AppState::new(Config { max_connections: 1, ..test_config(false) });
        let (output, mut rx) = mpsc::unbounded_channel();
        let input = VecDeque::from([
            Ok(WsMessage::Pong(Bytes::new())), Ok(WsMessage::Ping(Bytes::from_static(b"p"))),
            Ok(WsMessage::Text("{".into())), Ok(WsMessage::Binary(Bytes::new())),
            Ok(WsMessage::Close(None)), Ok(WsMessage::Ping(Bytes::new())),
        ]);
        handle_socket(Socket { input, output }, app.clone(), ip()).await;
        assert!(matches!(rx.try_recv(), Ok(WsMessage::Pong(bytes)) if bytes == "p"));
        assert!(matches!(rx.try_recv(), Ok(WsMessage::Text(s)) if s.contains("Malformed")));
        assert!(matches!(rx.try_recv(), Ok(WsMessage::Text(s)) if s.contains("before")));
        assert!(rx.try_recv().is_err());
        assert!(app.registration_available(ip()));
        let (id, _active) = connect(&app);
        let (output, mut rx) = mpsc::unbounded_channel();
        handle_socket(Socket { input: VecDeque::new(), output }, app.clone(), ip()).await;
        assert!(matches!(rx.try_recv(), Ok(WsMessage::Text(s)) if s.contains("connection limit")));
        assert!(matches!(rx.try_recv(), Ok(WsMessage::Close(None))));
        app.disconnect(id);
        let (output, mut eof_rx) = mpsc::unbounded_channel();
        handle_socket(Socket { input: VecDeque::new(), output }, app.clone(), ip()).await;
        assert_eq!(eof_rx.try_recv().unwrap_err(), mpsc::error::TryRecvError::Disconnected);
        assert!(app.registration_available(ip()));
        let (output, rx) = mpsc::unbounded_channel();
        drop(rx);
        let input = VecDeque::from([Ok(WsMessage::Ping(Bytes::new())), Err(())]);
        handle_socket(Socket { input, output }, app.clone(), ip()).await;
        assert!(app.inner.relay.lock().clients.is_empty());
        let binary = Outbound::Binary(Bytes::from_static(b"state"));
        assert!(matches!(binary.websocket_message(), WsMessage::Binary(b) if b == "state"));
    }
}

mod integration {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::task::JoinHandle;
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message as TestMessage,
    };

    type TestSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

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
