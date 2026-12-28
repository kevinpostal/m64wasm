'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const {
    N64ServerlessHostSession,
    N64ServerlessNetplayTransport,
    n64ServerlessCompress,
    n64ServerlessDecompress
} = require('../dist/netplay-serverless');
const {
    N64DedicatedNetplayTransport
} = require('../dist/netplay-dedicated');

function hostHarness() {
    const local = [];
    const remote = [];
    const binary = [];
    const handoffs = [];
    const transport = {
        acceptedPeers: new Set(['guest-a', 'guest-b']),
        provider: { selfId: 'host-self' },
        deliverLocalJson: (message) => local.push(message),
        sendJsonToPeer: (peerId, message) =>
            remote.push({ peerId: peerId, message: message }),
        sendBinaryToPeers: (data, peerIds) =>
            binary.push({ data: data, peerIds: peerIds }),
        beginHostHandoff: (peerId, payload) =>
            handoffs.push({ peerId: peerId, payload: payload })
    };
    return {
        local: local,
        remote: remote,
        binary: binary,
        handoffs: handoffs,
        session: new N64ServerlessHostSession(transport, 4)
    };
}

function createDirectRoom(harness) {
    harness.session.handleHostData({
        type: 'room_join',
        create: true,
        protocol: 4,
        match_key: 'same-build-and-rom',
        game_name: 'Test Game',
        max_players: 2,
        input_delay: 6,
        rom_hash: 'a'.repeat(64)
    });
    harness.session.handlePeerData('guest-a', {
        type: 'room_join',
        protocol: 4,
        room: 1,
        match_key: 'same-build-and-rom'
    });
}

test('the direct host browser assigns slots and starts a full room', () => {
    const harness = hostHarness();

    createDirectRoom(harness);

    const hostJoin = harness.local.find((message) =>
        message.type === 'room_join');
    const guestJoin = harness.remote.find((entry) =>
        entry.message.type === 'room_join');
    assert.equal(hostJoin.role, 'host');
    assert.equal(hostJoin.player, 1);
    assert.equal(guestJoin.message.role, 'client');
    assert.equal(guestJoin.message.player, 2);
    assert.deepEqual(guestJoin.message.player_slots, [1, 2]);
    assert.ok(harness.local.some((message) =>
        message.type === 'room_started'));
    assert.ok(harness.remote.some((entry) =>
        entry.message.type === 'room_started'));
});

test('the direct host coordinator validates and routes gameplay traffic', () => {
    const harness = hostHarness();
    createDirectRoom(harness);
    harness.local.length = 0;
    harness.remote.length = 0;

    harness.session.handlePeerData('guest-a', {
        type: 'input', frame: 12, buttons: 3, stick_x: 4, stick_y: -5
    });
    assert.deepEqual(harness.local[0], {
        type: 'input', frame: 12, buttons: 3,
        stick_x: 4, stick_y: -5, player: 2
    });

    harness.session.handlePeerData('guest-a', {
        type: 'resume', frame: 12
    });
    assert.match(harness.remote.at(-1).message.message, /Only the host/);

    const state = new Uint8Array([1, 2, 3, 4]);
    harness.session.handleHostBinary(state);
    assert.deepEqual(harness.binary[0].peerIds, ['guest-a']);
    assert.strictEqual(harness.binary[0].data, state);
});

test('the direct host swaps guest slots and can transfer Player 1', () => {
    const harness = hostHarness();
    harness.session.handleHostData({
        type: 'room_join', create: true, protocol: 4,
        match_key: 'same-build-and-rom', game_name: 'Test Game',
        player_name: 'Host', max_players: 3, input_delay: 6,
        rom_hash: 'a'.repeat(64)
    });
    for (const [peerId, name] of [
        ['guest-a', 'Guest A'], ['guest-b', 'Guest B']
    ]) {
        harness.session.handlePeerData(peerId, {
            type: 'room_join', protocol: 4, room: 1,
            match_key: 'same-build-and-rom', player_name: name
        });
    }
    harness.local.length = 0;
    harness.remote.length = 0;

    harness.session.handleHostData({
        type: 'player_move', player: 2, target: 3
    });
    assert.equal(harness.session.peerPlayers.get('guest-a'), 3);
    assert.equal(harness.session.peerPlayers.get('guest-b'), 2);
    assert.deepEqual(harness.session.summary().player_list, [
        { player: 1, name: 'Host' },
        { player: 2, name: 'Guest B' },
        { player: 3, name: 'Guest A' }
    ]);
    assert.ok(harness.remote.some((entry) =>
        entry.peerId === 'guest-a' &&
        entry.message.type === 'player_assignment' &&
        entry.message.player === 3));

    harness.session.handleHostData({
        type: 'player_move', player: 1, target: 2
    });
    assert.equal(harness.handoffs.length, 1);
    assert.equal(harness.handoffs[0].peerId, 'guest-b');
    assert.deepEqual(
        harness.handoffs[0].payload.assignments
            .map((entry) => [entry.peer_id, entry.player]),
        [['host-self', 2], ['guest-b', 1], ['guest-a', 3]]);
});

test('a departing direct guest returns the surviving host to its lobby', () => {
    const harness = hostHarness();
    createDirectRoom(harness);
    harness.local.length = 0;
    harness.remote.length = 0;

    harness.session.handlePeerLeave('guest-a');

    assert.equal(harness.session.room.state, 'lobby');
    assert.deepEqual(harness.session.connectedPlayers(), [1]);
    assert.ok(harness.local.some((message) =>
        message.type === 'pause' &&
        message.reason === 'player_disconnected'));
    assert.ok(harness.local.some((message) =>
        message.type === 'room_update' && message.status === 'lobby'));
    harness.session.handleHostData({
        type: 'input', frame: 1, buttons: 0, stick_x: 0, stick_y: 0
    });
    assert.equal(harness.local.some((message) =>
        message.type === 'error'), false);
});

test('direct rooms publish player names and support automatic room resizing',
    () => {
        const harness = hostHarness();
        harness.session.handleHostData({
            type: 'room_join',
            create: true,
            protocol: 4,
            match_key: 'same-build-and-rom',
            game_name: 'Test Game',
            room_name: 'Weekend Racers',
            player_name: 'Alice',
            max_players: 3,
            input_delay: 6,
            rom_hash: 'a'.repeat(64)
        });
        harness.session.handlePeerData('guest-a', {
            type: 'room_join',
            protocol: 4,
            room: 1,
            match_key: 'same-build-and-rom',
            player_name: 'Bob'
        });
        assert.deepEqual(harness.session.summary().player_list, [
            { player: 1, name: 'Alice' },
            { player: 2, name: 'Bob' }
        ]);

        harness.session.handlePeerData('guest-a', {
            type: 'player_settings', player_name: 'Bob Two'
        });
        assert.equal(
            harness.session.summary().player_list[1].name, 'Bob Two');

        harness.session.handleHostData({
            type: 'room_settings',
            room_name: 'Weekend Crew',
            max_players: 2
        });
        assert.equal(harness.session.room.name, 'Weekend Crew');
        assert.equal(harness.session.room.maxPlayers, 2);
        assert.equal(harness.session.room.state, 'running');
    });

test('direct Do Not Disturb approves joins and capacity remains a maximum',
    () => {
        const harness = hostHarness();
        harness.session.handleHostData({
            type: 'room_join',
            create: true,
            protocol: 4,
            match_key: 'same-build-and-rom',
            game_name: 'Test Game',
            max_players: 4,
            input_delay: 6,
            rom_hash: 'a'.repeat(64),
            approval_required: true
        });
        harness.session.handlePeerData('guest-a', {
            type: 'room_join',
            protocol: 4,
            room: 1,
            match_key: 'same-build-and-rom',
            player_name: 'Guest A'
        });
        const request = harness.local.find((message) =>
            message.type === 'join_request');
        assert.equal(request.player_name, 'Guest A');
        assert.equal(harness.session.connectedPlayers().length, 1);

        harness.session.handleHostData({
            type: 'join_decision',
            request_id: request.request_id,
            approved: false
        });
        const declined = harness.remote.find((entry) =>
            entry.peerId === 'guest-a' &&
            entry.message.type === 'join_resolved');
        assert.equal(declined.message.approved, false);
        assert.match(declined.message.message, /declined/);

        harness.local.length = 0;
        harness.remote.length = 0;
        harness.session.handlePeerData('guest-a', {
            type: 'room_join',
            protocol: 4,
            room: 1,
            match_key: 'same-build-and-rom',
            player_name: 'Guest A'
        });
        const retry = harness.local.find((message) =>
            message.type === 'join_request');
        harness.session.handleHostData({
            type: 'join_decision',
            request_id: retry.request_id,
            approved: true
        });
        assert.deepEqual(harness.session.connectedPlayers(), [1, 2]);
        assert.equal(harness.session.room.state, 'running');

        harness.session.handleHostData({
            type: 'room_settings',
            room_name: 'Open Room',
            max_players: 4,
            wait_for_full: false,
            approval_required: false
        });
        harness.local.length = 0;
        harness.remote.length = 0;
        harness.session.handlePeerData('guest-b', {
            type: 'room_join',
            protocol: 4,
            room: 1,
            match_key: 'same-build-and-rom',
            player_name: 'Guest B'
        });
        assert.deepEqual(harness.session.connectedPlayers(), [1, 2, 3]);
        assert.ok(harness.local.some((message) =>
            message.type === 'pause' && message.reason === 'player_joining'));
        assert.ok(harness.local.some((message) =>
            message.type === 'room_started' && message.players === 3));
    });

test('a direct room switches ROMs and waits for every peer to load', () => {
    const harness = hostHarness();
    createDirectRoom(harness);
    harness.local.length = 0;
    harness.remote.length = 0;

    harness.session.handleHostData({
        type: 'room_rom_change',
        game_name: 'Replacement Game',
        file_name: 'replacement.z64',
        rom_hash: 'd'.repeat(64),
        rom_size: 4096,
        match_key: 'replacement-build-and-rom'
    });
    const changed = harness.remote.find((entry) =>
        entry.message.type === 'rom_change');
    assert.equal(changed.message.game_name, 'Replacement Game');
    assert.equal(changed.message.rom_size, 4096);

    harness.session.handlePeerData('guest-a', {
        type: 'rom_ready', rom_hash: 'd'.repeat(64)
    });
    assert.ok(harness.local.some((message) =>
        message.type === 'rom_ready' && message.player === 2));

    harness.session.handleHostData({
        type: 'room_restart', room: 1, rom_hash: 'd'.repeat(64)
    });
    assert.ok(harness.remote.some((entry) =>
        entry.message.type === 'room_restart' && entry.message.player === 1));
});

test('direct invitations keep room credentials in the URL fragment', async () => {
    const roomId = Buffer.alloc(12, 0x11).toString('base64url');
    const password = Buffer.alloc(16, 0x22).toString('base64url');
    const provider = {
        selfId: 'host_peer_1234567890',
        joinRoom() {
            throw new Error('creating an invitation must not open the room');
        }
    };
    const transport = await N64ServerlessNetplayTransport.createHost({
        provider: provider,
        appId: 'test-app',
        protocolVersion: 4,
        roomId: roomId,
        password: password
    });

    const invitation = transport.invitationUrl({
        href: 'https://example.test/dist/index.html?theme=dark'
    });
    const url = new URL(invitation);
    assert.equal(url.search, '?theme=dark');
    assert.match(url.hash, /^#\/invite\/[A-Za-z0-9_-]+$/);
    assert.equal(url.hash.includes('host_peer'), false);
    assert.ok(url.hash.length < 50);
    assert.deepEqual(
        N64ServerlessNetplayTransport.parseInvite(url),
        {
            roomId: roomId,
            password: password,
            hostId: ''
        });
});

test('direct host migration elects the same lowest peer ID', () => {
    function migrationTransport(selfId, peerIds) {
        const sent = [];
        const action = {
            send: (data, options) => {
                sent.push({ data: data, options: options });
                return Promise.resolve();
            }
        };
        const transport = new N64ServerlessNetplayTransport({
            role: 'client',
            provider: { selfId: selfId },
            protocolVersion: 4,
            roomId: 'migration-room',
            password: 'migration-password',
            appId: 'test-app'
        });
        transport.readyState = 1;
        transport.room = { leave: () => {} };
        transport.bootstrapAction = action;
        transport.controlAction = action;
        transport.knownPeers = new Set(peerIds);
        transport.lastJoinRequest = {
            type: 'room_join', protocol: 4, room: 1,
            match_key: 'same-migration-session'
        };
        transport.lastRoomSummary = {
            room: 1,
            room_name: 'Migration_Room',
            game_name: 'Migration Game',
            rom_hash: 'e'.repeat(64),
            rom_size: 4,
            max_players: 3,
            input_delay: 4
        };
        transport.romOffer = {
            rom_hash: 'e'.repeat(64), rom_size: 4
        };
        transport.romBytes = new Uint8Array([1, 2, 3, 4]);
        return { transport: transport, sent: sent };
    }

    const winner = migrationTransport('peer-a', ['peer-z']);
    const follower = migrationTransport('peer-z', ['peer-a']);
    winner.transport.electDirectHost();
    follower.transport.electDirectHost();

    assert.equal(winner.transport.role, 'host');
    assert.equal(winner.transport.hostId, 'peer-a');
    assert.equal(winner.transport.hostSession.room.state, 'lobby');
    assert.equal(follower.transport.role, 'client');
    assert.equal(follower.transport.hostId, 'peer-a');

    follower.transport.handleBootstrap(
        { type: 'host_hello', migrated: true },
        { peerId: 'peer-a' });
    assert.ok(follower.sent.some((entry) =>
        entry.data.type === 'room_join'));
    winner.transport.close();
    follower.transport.close();
});

test('scheme-less dedicated invitations preserve automatic transport selection',
    () => {
        const invitation = N64DedicatedNetplayTransport.invitationUrl({
            href: 'https://example.test/dist/index.html?theme=dark'
        }, 'relay.example/netplay', 42);
        const url = new URL(invitation);

        assert.equal(url.search, '?theme=dark');
        assert.equal(url.searchParams.has('server'), false);
        assert.equal(
            Buffer.from(url.hash.split('/').at(-1), 'base64url').toString(),
            't/relay.example/netplay/42');
        assert.deepEqual(
            N64DedicatedNetplayTransport.parseInvite(url),
            {
                serverUrl: 'https://relay.example/netplay',
                endpoint: 'relay.example/netplay',
                room: 42
            });
});

test('dedicated invitations reject unsafe endpoints and invalid room IDs',
    () => {
        assert.equal(N64DedicatedNetplayTransport.parseInvite({
            hash: '#netplay=dedicated&server=http%3A%2F%2Frelay.example&room=1'
        }), null);
        assert.equal(N64DedicatedNetplayTransport.parseInvite({
            hash: '#netplay=dedicated&server=wss%3A%2F%2Fuser%3Apass%40relay.example&room=1'
        }), null);
        assert.equal(N64DedicatedNetplayTransport.parseInvite({
            hash: '#netplay=dedicated&server=wss%3A%2F%2Frelay.example&room=0'
        }), null);
        const injected = Buffer.from(
            'relay.example/<img_src=x_onerror=alert(1)>/1')
            .toString('base64url');
        assert.equal(N64DedicatedNetplayTransport.parseInvite({
            hash: '#/invite/' + injected
        }), null);
    });

test('dedicated invitations reject malformed payloads and unsafe room IDs',
    () => {
        const parse = (payload) => N64DedicatedNetplayTransport.parseInvite({
            hash: '#/invite/' + payload
        });
        const encode = (text) => Buffer.from(text).toString('base64url');
        for (const payload of [
            'abc', '____', 'A'.repeat(769),
            encode('t/relay.example/netplay/9007199254740992'),
            encode('t/relay.example/netplay/01'),
            encode('t/relay.example')
        ]) {
            assert.equal(parse(payload), null, payload);
        }
        assert.deepEqual(parse(encode('t/relay.example/netplay/9007199254740991')), {
            serverUrl: 'https://relay.example/netplay',
            endpoint: 'relay.example/netplay',
            room: Number.MAX_SAFE_INTEGER
        });

        // A syntactically valid endpoint on either side of the encoded limit.
        const endpoint = 'relay.example/'.padEnd(572, 'a');
        assert.deepEqual(parse(encode('t/' + endpoint + '/1')), {
            serverUrl: 'https://' + endpoint, endpoint: endpoint, room: 1
        });
        assert.equal(parse(encode('t/' + endpoint + 'a/1')), null);
    });

test('dedicated WebSocket invites retain protocol across legacy formats', () => {
    const expected = {
        serverUrl: 'wss://relay.example/netplay',
        endpoint: 'relay.example/netplay',
        room: 7
    };
    for (const prefix of ['', 'd/']) {
        const payload = Buffer.from(prefix + 'relay.example/netplay/7')
            .toString('base64url');
        assert.deepEqual(N64DedicatedNetplayTransport.parseInvite({
            hash: '#/invite/' + payload
        }), expected);
    }
    const hash = '#netplay=dedicated&server=wss%3A%2F%2Frelay.example%2Fnetplay';
    assert.deepEqual(N64DedicatedNetplayTransport.parseInvite({
        hash: hash + '&room=7'
    }), expected);
    for (const fragment of [hash, hash + '&room=9007199254740992', '#other'])
        assert.equal(N64DedicatedNetplayTransport.parseInvite({ hash: fragment }), null);
    assert.equal(N64DedicatedNetplayTransport.parseInvite(null), null);
});

test('dedicated endpoints use configured hosts and reject unsafe overrides', () => {
    const Transport = N64DedicatedNetplayTransport;
    const location = { host: 'game.example:8080', href: 'https://game.example/' };
    assert.equal(Transport.defaultUrl({
        NETPLAY_SERVER_URL: ' wss://Relay.Example/netplay/ '
    }, location), 'relay.example/netplay');
    assert.equal(Transport.defaultUrl({ NETPLAY_SERVER_URL: ' ' }, location),
        'game.example:8080/netplay');
    assert.equal(Transport.defaultUrl({}, {}), 'localhost:5500/netplay');

    for (const endpoint of [
        '', 'ws://relay.example', 'relay.example:0', 'relay.example:65536',
        'relay.example/path?token=x', 'relay.example/#room'
    ]) {
        assert.throws(() => new Transport(endpoint), /secure endpoint/);
        assert.throws(() => Transport.invitationUrl(location, endpoint, 1),
            /Cannot create an invitation/);
        assert.equal(Transport.displayServerUrl(endpoint), '');
        assert.equal(Transport.endpointWithoutScheme(endpoint), '');
        assert.equal(Transport.webTransportUrl(endpoint), '');
        assert.equal(Transport.websocketUrl(endpoint), '');
    }
    for (const room of [0, 1.5, Number.MAX_SAFE_INTEGER + 1])
        assert.throws(() => Transport.invitationUrl(location, 'relay.example', room),
            /Cannot create an invitation/);
});

test('direct payload compression round-trips without changing bytes', async () => {
    const source = new Uint8Array(128 * 1024);
    source.fill(0x42);

    const compressed = await n64ServerlessCompress(source);
    const restored = await n64ServerlessDecompress(
        compressed.bytes, compressed.encoding, source.byteLength);

    assert.deepEqual(restored, source);
    if (typeof CompressionStream !== 'undefined') {
        assert.equal(compressed.encoding, 'gzip');
        assert.ok(compressed.bytes.byteLength < source.byteLength);
    }
});

test('two serverless transports exchange a ROM and room protocol peer-to-peer', async () => {
    class FakeRoom {
        constructor(network, peerId, roomId) {
            this.network = network;
            this.peerId = peerId;
            this.roomId = roomId;
            this.actions = new Map();
            network.rooms.push(this);
        }

        makeAction(name) {
            const action = {
                onMessage: null,
                onReceiveProgress: null,
                send: (data, options) => {
                    const settings = options || {};
                    const requested = settings.target === undefined ? null :
                        (Array.isArray(settings.target) ?
                            settings.target : [settings.target]);
                    const targets = this.network.rooms.filter((room) =>
                        room.roomId === this.roomId &&
                        room.peerId !== this.peerId &&
                        (!requested || requested.includes(room.peerId)));
                    for (const target of targets) {
                        const receiver = target.actions.get(name);
                        const context = {
                            peerId: this.peerId,
                            metadata: settings.metadata
                        };
                        if (settings.onProgress)
                            settings.onProgress(1, { peerId: target.peerId });
                        if (receiver && receiver.onReceiveProgress)
                            receiver.onReceiveProgress(1, context);
                        if (receiver && receiver.onMessage)
                            receiver.onMessage(data, context);
                    }
                    return Promise.resolve();
                }
            };
            this.actions.set(name, action);
            return action;
        }

        leave() {
            const peers = this.network.rooms.filter((room) =>
                room !== this && room.roomId === this.roomId);
            this.network.rooms = this.network.rooms.filter(
                (room) => room !== this);
            for (const peer of peers)
                if (peer.onPeerLeave)
                    peer.onPeerLeave(this.peerId);
        }
    }

    const network = {
        rooms: [],
        configs: [],
        provider(peerId) {
            return {
                selfId: peerId,
                getRelaySockets: () => ({
                    'wss://relay.test': { readyState: 1 }
                }),
                joinRoom: (config, roomId) => {
                    this.configs.push(config);
                    return new FakeRoom(this, peerId, roomId);
                }
            };
        },
        connect() {
            for (const room of this.rooms)
                for (const peer of this.rooms)
                    if (peer !== room && peer.roomId === room.roomId &&
                        room.onPeerJoin)
                        room.onPeerJoin(peer.peerId);
        }
    };
    const rom = new Uint8Array([9, 8, 7, 6, 5]);
    const offer = {
        protocol: 4,
        game_name: 'Peer Game',
        file_name: 'peer.z64',
        rom_hash: 'b'.repeat(64),
        rom_size: rom.byteLength,
        input_delay: 4,
        max_players: 2
    };
    const hostMessages = [];
    const guestMessages = [];
    const offers = [];
    const guestSignaling = [];
    let receivedRom = null;
    let host;
    let guest;
    host = await N64ServerlessNetplayTransport.createHost({
        provider: network.provider('host_peer_123456'),
        appId: 'test-app',
        protocolVersion: 4,
        roomId: 'shared_room_123456789',
        password: 'shared_password_123456789012345',
        maxPlayers: 2,
        romOffer: offer,
        romBytes: rom,
        compression: false,
        signalingRelays: ['wss://relay.test'],
        onmessage: (event) => {
            const message = JSON.parse(event.data);
            hostMessages.push(message);
            if (message.type === 'room_started')
                host.send(JSON.stringify({ type: 'hello' }));
        }
    });
    guest = await N64ServerlessNetplayTransport.createClient({
        provider: network.provider('guest_peer_12345'),
        appId: 'test-app',
        protocolVersion: 4,
        roomId: host.roomId,
        password: host.password,
        hostId: host.hostId,
        compression: false,
        onmessage: (event) => {
            const message = JSON.parse(event.data);
            guestMessages.push(message);
            if (message.type === 'room_started')
                guest.send(JSON.stringify({ type: 'hello' }));
        },
        onsignalingstatus: (report) => guestSignaling.push(report),
        onromoffer: (metadata) => offers.push(metadata),
        onrom: (bytes) => { receivedRom = bytes; }
    });

    host.open();
    guest.open();
    assert.deepEqual(network.configs[0].relayConfig, {
        urls: ['wss://relay.test'],
        redundancy: 1
    });
    network.connect();
    await Promise.resolve();
    assert.equal(offers.length, 1);
    assert.ok(guestSignaling.some((report) =>
        report.stage === 'peer_connected' && report.relays_open === 1));

    guest.requestRom();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(receivedRom, rom);

    host.send(JSON.stringify({
        type: 'room_join',
        create: true,
        protocol: 4,
        match_key: 'same-session',
        game_name: 'Peer Game',
        max_players: 2,
        input_delay: 4,
        rom_hash: offer.rom_hash
    }));
    guest.send(JSON.stringify({
        type: 'room_join',
        protocol: 4,
        room: 1,
        match_key: 'same-session'
    }));
    await Promise.resolve();

    assert.ok(hostMessages.some((message) =>
        message.type === 'room_started'));
    assert.ok(guestMessages.some((message) =>
        message.type === 'room_join' && message.player === 2));
    assert.ok(guestMessages.some((message) =>
        message.type === 'room_started'));
    assert.ok(hostMessages.findIndex((message) =>
        message.type === 'room_started') <
        hostMessages.findIndex((message) => message.type === 'hello'));
    assert.ok(guestMessages.findIndex((message) =>
        message.type === 'room_started') <
        guestMessages.findIndex((message) => message.type === 'hello'));

    const replacement = new Uint8Array([1, 3, 3, 7]);
    const replacementOffer = {
        protocol: 4,
        game_name: 'Replacement Game',
        file_name: 'replacement.z64',
        rom_hash: 'd'.repeat(64),
        rom_size: replacement.byteLength,
        input_delay: 4,
        max_players: 2,
        match_key: 'replacement-session'
    };
    host.updateRom(replacementOffer, replacement);
    host.send(JSON.stringify(Object.assign({
        type: 'room_rom_change'
    }, replacementOffer)));
    await Promise.resolve();
    assert.ok(guestMessages.some((message) =>
        message.type === 'rom_change' &&
        message.rom_hash === replacementOffer.rom_hash));
    guest.requestRom();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(receivedRom, replacement);
    guest.send(JSON.stringify({
        type: 'rom_ready', rom_hash: replacementOffer.rom_hash
    }));
    await Promise.resolve();
    assert.ok(hostMessages.some((message) =>
        message.type === 'rom_ready' && message.player === 2));
    host.send(JSON.stringify({
        type: 'room_restart', room: 1,
        rom_hash: replacementOffer.rom_hash
    }));
    await Promise.resolve();
    assert.ok(guestMessages.some((message) =>
        message.type === 'room_restart'));

    host.send(JSON.stringify({
        type: 'player_move', player: 1, target: 2
    }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(host.role, 'client');
    assert.equal(host.hostId, 'guest_peer_12345');
    assert.equal(guest.role, 'host');
    assert.equal(guest.hostId, 'guest_peer_12345');
    assert.ok(hostMessages.some((message) =>
        message.type === 'player_assignment' && message.player === 2));
    assert.ok(guestMessages.some((message) =>
        message.type === 'player_assignment' && message.player === 1));
    assert.equal(guest.hostSession.room.romHash,
        replacementOffer.rom_hash);
    assert.equal(guest.romOffer.protocol, 4);
    assert.equal(guest.romOffer.rom_hash, replacementOffer.rom_hash);

    guest.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(host.role, 'host');
    assert.equal(host.readyState, 1);
    assert.equal(host.hostSession.room.state, 'lobby');
    assert.ok(hostMessages.some((message) =>
        message.type === 'room_join' && message.role === 'host' &&
        message.player === 1));
    host.close();
});

test('the dedicated transport exposes only the shared socket contract', () => {
    class FakeWebSocket {
        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.binaryType = '';
            this.sent = [];
        }

        send(data) {
            this.sent.push(data);
        }

        close() {
            this.readyState = 3;
        }
    }

    const transport = new N64DedicatedNetplayTransport(
        'wss://relay.example/netplay', FakeWebSocket);
    const messages = [];
    const errors = [];
    const closes = [];
    let opened = false;
    transport.onopen = () => { opened = true; };
    transport.onmessage = (event) => messages.push(event.data);
    transport.onerror = (event) => errors.push(event.message);
    transport.onclose = (event) => closes.push(event.code);
    assert.throws(() => transport.send('early'), /not open/);
    transport.socket.readyState = 1;
    transport.socket.onopen({ type: 'open' });
    transport.send('hello');

    assert.equal(opened, true);
    assert.equal(transport.mode, 'dedicated');
    assert.equal(transport.readyState, 1);
    assert.deepEqual(transport.socket.sent, ['hello']);
    assert.equal(transport.socket.binaryType, 'arraybuffer');
    const invitation = new URL(transport.invitationUrl({
        href: 'https://game.example/'
    }, 5));
    assert.deepEqual(N64DedicatedNetplayTransport.parseInvite(invitation), {
        serverUrl: 'wss://relay.example/netplay',
        endpoint: 'relay.example/netplay',
        room: 5
    });
    transport.socket.onmessage({ data: 'reply' });
    transport.socket.onerror({ message: 'lost connection' });
    transport.close();
    assert.equal(transport.socket.readyState, 3);
    assert.throws(() => transport.send('late'), /not open/);
    transport.socket.onclose({ code: 1006 });
    transport.socket.onclose({ code: 1000 });
    assert.deepEqual(messages, ['reply']);
    assert.deepEqual(errors, ['lost connection']);
    assert.deepEqual(closes, [1006]);
    assert.equal(transport.readyState, 3);
});

function dedicatedStream() {
    let input;
    const readable = new ReadableStream({
        start(controller) { input = controller; }
    });
    const writes = [];
    const writer = {
        write: async (bytes) => writes.push(Uint8Array.from(bytes)),
        close: async () => {}
    };
    return { input, readable, writes, writer, writable: { getWriter: () => writer } };
}

function dedicatedHarness({ ready = Promise.resolve(), datagrams, WebSocket } = {}) {
    const stream = dedicatedStream();
    const sessions = [];
    const closed = Promise.withResolvers();
    class FakeWebTransport {
        constructor(url) {
            this.url = url;
            this.ready = ready;
            this.closed = closed.promise;
            this.datagrams = datagrams;
            this.closeCalls = [];
            sessions.push(this);
        }

        async createBidirectionalStream() {
            return stream;
        }

        close(details) {
            this.closeCalls.push(details);
        }
    }

    const transport = new N64DedicatedNetplayTransport(
        'relay.example/netplay', {
            WebTransport: FakeWebTransport,
            WebSocket: WebSocket || class {
                constructor() {
                    throw new Error('WebSocket fallback was not expected');
                }
            }
        });
    const opens = [];
    const messages = [];
    const errors = [];
    const closes = [];
    transport.onopen = (event) => opens.push(event);
    transport.onmessage = (event) => messages.push(event.data);
    transport.onerror = (event) => errors.push(event);
    transport.onclose = (event) => closes.push(event);
    return { transport, sessions, stream, closed, opens, messages, errors, closes };
}

test('dedicated HTTPS endpoints use framed WebTransport messages', async () => {
    const datagrams = dedicatedStream();
    const { transport, sessions, stream, opens } = dedicatedHarness({ datagrams });
    const writes = stream.writes;
    const datagramWrites = datagrams.writes;
    await nextTurn();

    assert.deepEqual(opens, [{ type: 'open', transport: 'webtransport' }]);
    assert.equal(transport.transportName, 'webtransport');
    assert.equal(sessions[0].url, 'https://relay.example:443/netplay');
    assert.deepEqual(writes[0],
        new Uint8Array([0x4e, 0x36, 0x34, 0x57, 0x01]));
    transport.send('hello');
    await transport.writeQueue;
    assert.equal(writes[1][0], 1);
    assert.equal(new DataView(writes[1].buffer).getUint32(1), 5);
    assert.equal(new TextDecoder().decode(writes[1].subarray(5)), 'hello');
    transport.send(JSON.stringify({
        type: 'latency_ping', id: 1, sent_at: 10
    }));
    await transport.datagramWriteQueue;
    assert.equal(JSON.parse(new TextDecoder().decode(datagramWrites[0])).type,
        'latency_ping');
    assert.equal(writes.length, 2);
    transport.close(7, 'done');
    assert.deepEqual(sessions[0].closeCalls,
        [{ closeCode: 7, reason: 'done' }]);
});

test('dedicated binary writes preserve view boundaries and drain in order',
    async () => {
        const { transport, stream } = dedicatedHarness();
        await nextTurn();
        assert.throws(() => transport.send({ data: 'wrong type' }), TypeError);
        const pending = Promise.withResolvers();
        const writes = [];
        stream.writer.write = (bytes) => {
            writes.push(bytes);
            return pending.promise;
        };
        stream.writer.close = () => writes.push('closed');
        const bytes = new Uint8Array([0xaa, 0x12, 0x34, 0xbb]);
        transport.send(bytes.subarray(1, 3));
        transport.send(new Uint8Array([0x56]).buffer);
        transport.close();
        await nextTurn();
        const first = new Uint8Array([2, 0, 0, 0, 2, 0x12, 0x34]);
        assert.deepEqual(writes, [first]);
        pending.resolve();
        await nextTurn();
        assert.deepEqual(writes, [
            first, new Uint8Array([2, 0, 0, 0, 1, 0x56]), 'closed'
        ]);
    });

test('dedicated writer rejection reports one error and closes only once',
    async () => {
        const { transport, sessions, stream, closed, errors, closes } =
            dedicatedHarness();
        await nextTurn();
        const failure = new Error('stream reset');
        stream.writer.write = async () => { throw failure; };
        transport.send('update');
        await transport.writeQueue;
        assert.deepEqual(errors, [{ error: failure, message: 'stream reset' }]);
        assert.equal(transport.readyState, 3);
        assert.deepEqual(closes, [{
            type: 'close', code: 0, reason: 'stream reset', wasClean: true
        }]);
        transport.close(1, 'cleanup');
        closed.resolve({ closeCode: 2, reason: 'late close' });
        stream.input.error(new Error('late read error'));
        await nextTurn();
        assert.equal(errors.length, 1);
        assert.equal(closes.length, 1);
        assert.deepEqual(sessions[0].closeCalls,
            [{ closeCode: 0, reason: 'stream reset' }]);
        assert.throws(() => transport.send('late'), /not open/);
    });

test('dedicated stream reassembles split headers and coalesced messages',
    async () => {
        const { transport, stream, messages, errors, closes } = dedicatedHarness();
        await nextTurn();
        stream.input.enqueue(new Uint8Array([1, 0, 0]).buffer);
        stream.input.enqueue(new Uint8Array([0, 2, 0xc3]));
        await nextTurn();
        assert.deepEqual(messages, []);
        stream.input.enqueue(new Uint8Array([0xa9, 2, 0, 0, 0, 2, 0xaa, 0xff]));
        stream.input.close();
        await nextTurn();
        assert.deepEqual(messages, ['é', new Uint8Array([0xaa, 0xff]).buffer]);
        assert.deepEqual(errors, []);
        assert.deepEqual(closes, []);
        assert.equal(stream.readable.locked, false);
        transport.close();
    });

test('dedicated stream rejects invalid frames before delivering data', async () => {
    for (const [frame, reason] of [
        [[1, 2, 0, 0, 1], /exceeds the client limit/],
        [[3, 0, 0, 0, 0], /Unknown WebTransport message type/],
        [[2, 0, 0, 0, 2, 1], /ended inside a message/],
        [[1, 0, 0, 0, 1, 0xff], /utf-8/i]
    ]) {
        const { stream, messages, errors, closes } = dedicatedHarness();
        await nextTurn();
        stream.input.enqueue(new Uint8Array(frame));
        stream.input.close();
        await nextTurn();
        assert.deepEqual(messages, []);
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, reason);
        assert.equal(closes.length, 1);
        assert.equal(closes[0].reason, errors[0].message);
        assert.equal(stream.readable.locked, false);
    }
});

test('dedicated datagram loss does not block reliable traffic or later pings',
    async () => {
        const datagrams = dedicatedStream();
        const { transport, stream, messages, errors, closes } =
            dedicatedHarness({ datagrams });
        await nextTurn();
        const ping = '{"type":"latency_ping","id":0}';
        const large = ping.padEnd(513);
        const encode = (text) => new TextEncoder().encode(text);
        for (const invalid of [
            large, 'not json', 'null', '{"type":"room_join"}',
            '{"type":"latency_ping","id":-1}',
            '{"type":"latency_ping","id":1.5}'
        ])
            datagrams.input.enqueue(encode(invalid));
        datagrams.input.enqueue(encode(ping).buffer);
        await nextTurn();
        assert.deepEqual(messages, ['{"type":"latency_pong","id":0}']);
        datagrams.input.error(new Error('datagram reader stopped'));

        const blocked = Promise.withResolvers();
        const sent = [];
        datagrams.writer.write = (bytes) => {
            sent.push(new TextDecoder().decode(bytes));
            if (sent.length === 1)
                return blocked.promise;
        };
        const next = '{"type":"latency_ping","id":1}';
        transport.send(ping);
        transport.send(next);
        transport.send(large);
        transport.send('{"type":"room_join"}');
        await transport.writeQueue;
        assert.deepEqual(sent, [ping]);
        assert.deepEqual(stream.writes.slice(1).map((frame) =>
            new TextDecoder().decode(frame.subarray(5))), [large, '{"type":"room_join"}']);
        blocked.reject(new Error('datagram lost'));
        await transport.datagramWriteQueue;
        assert.deepEqual(sent, [ping, next]);
        assert.deepEqual(errors, []);
        assert.deepEqual(closes, []);
        assert.equal(datagrams.readable.locked, false);
        transport.close();
    });

test('dedicated close cancels deferred connection and pending readiness',
    async () => {
        const early = dedicatedHarness();
        early.transport.close();
        await nextTurn();
        assert.deepEqual(early.sessions, []);
        assert.equal(early.closes.length, 1);

        for (const outcome of ['resolve', 'reject']) {
            const ready = Promise.withResolvers();
            const { transport, sessions, stream, opens, errors, closes } =
                dedicatedHarness({ ready: ready.promise });
            await nextTurn();
            transport.close(9, 'cancel');
            ready[outcome](new Error('cancelled'));
            await nextTurn();
            assert.deepEqual(sessions[0].closeCalls,
                [{ closeCode: 9, reason: 'cancel' }]);
            assert.deepEqual(stream.writes, []);
            assert.deepEqual(opens, []);
            assert.deepEqual(errors, []);
            assert.equal(closes.length, 1);
            assert.equal(transport.readyState, 3);
            assert.equal(transport.socket, null);
        }
    });

test('dedicated readiness timeout falls back once despite late readiness',
    async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const ready = Promise.withResolvers();
        const urls = [];
        class FakeWebSocket {
            constructor(url) { urls.push(url); }
        }
        const { transport, sessions, stream, opens, errors } = dedicatedHarness({
            ready: ready.promise, WebSocket: FakeWebSocket
        });
        await nextTurn();
        t.mock.timers.tick(3000);
        await nextTurn();
        assert.deepEqual(urls, ['wss://relay.example/netplay']);
        assert.deepEqual(sessions[0].closeCalls,
            [{ closeCode: 0, reason: 'falling back to WebSocket' }]);
        ready.resolve();
        transport.socket.onopen({ type: 'open' });
        await nextTurn();
        assert.deepEqual(opens, [{ type: 'open' }]);
        assert.deepEqual(errors, []);
        assert.deepEqual(stream.writes, []);
        assert.equal(transport.transportName, 'websocket');
    });

test('dedicated setup reports a failed fallback but throws on direct failure',
    async () => {
        const failure = new Error('socket unavailable');
        class FailedSocket {
            constructor() { throw failure; }
        }
        assert.throws(() => new N64DedicatedNetplayTransport(
            'wss://relay.example', FailedSocket), /socket unavailable/);
        const { transport, stream, sessions, opens, errors, closes } =
            dedicatedHarness({ WebSocket: FailedSocket });
        stream.writer.write = async () => { throw new Error('preface rejected'); };
        await nextTurn();
        assert.deepEqual(opens, []);
        assert.deepEqual(errors, [{ error: failure, message: failure.message }]);
        assert.deepEqual(closes, [{
            type: 'close', code: 0, reason: failure.message, wasClean: false
        }]);
        assert.equal(sessions[0].closeCalls.length, 1);
        assert.equal(transport.readyState, 3);
    });

test('dedicated remote shutdown propagates the reason and prevents sends',
    async () => {
        for (const [details, code, reason] of [
            [{ closeCode: 8, reason: 'server shutdown' }, 8, 'server shutdown'],
            [new Error('session lost'), 0, 'session lost']
        ]) {
            const { transport, closed, closes } = dedicatedHarness();
            await nextTurn();
            if (details instanceof Error)
                closed.reject(details);
            else
                closed.resolve(details);
            await nextTurn();
            transport.close();
            assert.deepEqual(closes.map((event) => [event.code, event.reason]),
                [[code, reason]]);
            assert.throws(() => transport.send('late'), /not open/);
        }
    });

test('WebTransport invitations keep protocol details out of the endpoint', () => {
    const invitation = N64DedicatedNetplayTransport.invitationUrl({
        href: 'https://example.test/dist/index.html'
    }, 'https://relay.example:5500/netplay', 9);
    const parsed = N64DedicatedNetplayTransport.parseInvite(
        new URL(invitation));

    assert.equal(parsed.serverUrl, 'https://relay.example:5500/netplay');
    assert.equal(parsed.endpoint, 'relay.example:5500/netplay');
    assert.equal(parsed.room, 9);
});

test('failed WebTransport setup falls back to the matching secure WebSocket',
    async () => {
        class FailedWebTransport {
            constructor() {
                this.ready = Promise.reject(new Error('UDP unavailable'));
            }

            close() {}
        }
        class FakeWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = 0;
                this.binaryType = '';
            }

            close() {}
        }

        const transport = new N64DedicatedNetplayTransport(
            'relay.example:5500/netplay', {
                WebTransport: FailedWebTransport,
                WebSocket: FakeWebSocket
            });
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(transport.transportName, 'websocket');
        assert.equal(transport.socket.url,
            'wss://relay.example:5500/netplay');
    });

test('echoed WebTransport latency datagrams become latency pongs', async () => {
    const session = {};
    const probe = new TextEncoder().encode(JSON.stringify({
        type: 'latency_ping', id: 11, sent_at: 25
    }));
    const reads = [
        { done: false, value: probe },
        { done: true, value: undefined }
    ];
    const transport = Object.create(N64DedicatedNetplayTransport.prototype);
    transport.session = session;
    transport.readyState = 1;
    const messages = [];
    transport.onmessage = (event) => messages.push(JSON.parse(event.data));

    await transport.readWebTransportDatagrams({
        getReader: () => ({
            read: async () => reads.shift(),
            releaseLock: () => {}
        })
    }, session);

    assert.deepEqual(messages, [{
        type: 'latency_pong', id: 11, sent_at: 25
    }]);
});
