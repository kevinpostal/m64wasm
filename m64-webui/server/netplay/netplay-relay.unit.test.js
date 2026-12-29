'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { source } = require('../../../tools/coverage/web-loader.cjs');

// Run the same CommonJS body in both import and CLI mode. Only the external
// boundaries are local; the server registers its real request/socket handlers.
const filename = require.resolve('./netplay-relay');
const load = vm.compileFunction(source({
    key: 'm64-webui/server/netplay/netplay-relay.js',
    text: fs.readFileSync(filename, 'utf8')
}), ['require', 'module', 'Date', 'process', 'console'], { filename });

class Peer extends EventEmitter {
    readyState = 1;
    frames = [];

    send(data, options) {
        assert.equal(this.readyState, 1);
        this.frames.push(options?.binary ? Buffer.from(data) : JSON.parse(data));
    }

    receive(value) {
        const binary = Buffer.isBuffer(value);
        const data = binary || typeof value === 'string' ? value : JSON.stringify(value);
        this.emit('message', Buffer.from(data), binary);
    }

    drain() {
        return this.frames.splice(0);
    }

    expectError(value, pattern) {
        this.receive(value);
        const [error, ...more] = this.drain();
        assert.equal(error.type, 'error');
        assert.match(error.message, pattern);
        assert.deepEqual(more, []);
    }

    disconnect() {
        this.readyState = 3;
        this.emit('close');
    }
}

function fixture(t, options, { env, listenError } = {}) {
    const http = new EventEmitter();
    const shutdown = [];
    let ws;
    class WebSocketServer extends EventEmitter {
        clients = new Set();
        constructor(config) {
            super();
            assert.equal(config.server, http);
            this.config = config;
            ws = this;
        }
        close(done) {
            assert.equal(this.clients.size, 0);
            queueMicrotask(() => {
                shutdown.push('websocket');
                done();
            });
        }
    }
    http.listen = (port, address, ready) => {
        http.address = () => ({ port, address });
        queueMicrotask(() => listenError ? http.emit('error', listenError) : ready());
    };
    http.close = (done) => {
        shutdown.push('http');
        done();
    };
    function localRequire(name) {
        if (name === 'http') return { createServer: (handle) => http.on('request', handle) };
        if (name === 'ws') return { WebSocketServer };
        assert.equal(name, 'crypto');
        return crypto;
    }
    const mod = { exports: {} };
    const proc = { env };
    const output = Promise.withResolvers();
    const clock = { now: () => now };
    let now = 1000;
    if (env) localRequire.main = mod;
    load(localRequire, mod, clock, proc, { log: output.resolve, error: output.resolve });
    const relay = env ? null : mod.exports.createNetplayRelay(options);
    if (t) t.after(() => relay.close());

    function connect() {
        const peer = new Peer();
        peer.once('close', () => ws.clients.delete(peer));
        peer.terminate = () => {
            shutdown.push('terminate');
            peer.disconnect();
        };
        ws.clients.add(peer);
        ws.emit('connection', peer);
        return peer;
    }

    function request(method, url, chunks = [], error) {
        const req = Object.assign(new EventEmitter(), { method, url });
        const res = {
            writeHead(status, headers) {
                assert.ok(!this.headersSent);
                Object.assign(this, { status, headers, headersSent: true });
            },
            end(body) {
                assert.ok(!this.ended);
                this.ended = true;
                this.body = this.headers['content-type'] === 'application/json' ? JSON.parse(body) : body;
            }
        };
        http.emit('request', req, res);
        for (const chunk of chunks) req.emit('data', chunk);
        if (error) req.emit('error', error);
        else req.emit('end');
        assert.ok(res.ended);
        return { ...res, req };
    }
    return { http, ws, proc, output: output.promise, shutdown, relay, connect, request,
        tick(ms) { now += ms; } };
}

const join = { type: 'room_join', protocol: 7, room: 1, match_key: 'key' };
const create = { ...join, create: true, game_name: ' Test game ', rom_hash: 'a'.repeat(64), input_delay: 0 };
const list = { type: 'room_list_request', protocol: 7 };
const info = { type: 'room_info_request', protocol: 7, room: 1 };
const settings = { type: 'room_settings', room_name: 'Open Room', hidden: false };
const move = { type: 'player_move', player: 2, target: 1 };
const decide = { type: 'join_decision', request_id: 1, approved: true };
const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');

function pair(connect, overrides) {
    const host = connect();
    const client = connect();
    host.receive({ ...create, ...overrides });
    const [created] = host.drain();
    assert.equal(created.type, 'room_join');
    client.receive({ ...join, room: created.room });
    assert.equal(host.drain().at(-1).type, 'room_started');
    assert.equal(client.drain().at(-1).type, 'room_started');
    return [host, client];
}

test('listen resolves the bound address, removes the error handler and closes clients before servers', async () => {
    const { relay, ws, http, connect, shutdown } = fixture(null, { port: 6611, host: '::1', path: '/hub' });
    assert.deepEqual(await relay.ready, { port: 6611, address: '::1' });
    assert.equal(http.listenerCount('error'), 0);
    assert.equal(ws.config.path, '/hub');
    assert.equal(ws.config.maxPayload, 32 * 1024 * 1024);
    assert.equal(ws.config.perMessageDeflate, false);
    const [host, client] = pair(connect);
    await relay.close();
    assert.deepEqual(shutdown, ['terminate', 'terminate', 'websocket', 'http']);
    assert.deepEqual([host.readyState, client.readyState], [3, 3]);
});

test('listen failure rejects ready; CLI reports the same error and exits unsuccessfully', async (t) => {
    const listenError = new Error('address occupied');
    const { relay } = fixture(t, undefined, { listenError });
    await assert.rejects(relay.ready, (err) => err === listenError);
    const cli = fixture(null, undefined, { env: {}, listenError });
    assert.equal(await cli.output, listenError);
    assert.equal(cli.proc.exitCode, 1);
});

test('CLI defaults to port 5500 without sharing and honors environment overrides', async () => {
    const defaults = fixture(null, undefined, { env: {} });
    assert.equal(await defaults.output, 'n64wasm netplay relay listening on ws://0.0.0.0:5500/netplay');
    assert.equal(defaults.request('GET', '/').body.rom_cache_enabled, false);
    const cli = fixture(null, undefined, { env: {
        NETPLAY_PORT: '7301', NETPLAY_ROM_CACHE: '1', NETPLAY_MAX_ROM_BYTES: '2',
        NETPLAY_ROM_CACHE_BYTES: '1', NETPLAY_ROM_CACHE_TTL_MS: '5000', NETPLAY_EMPTY_ROOM_TTL_MS: '300'
    } });
    assert.equal(await cli.output, 'n64wasm netplay relay listening on ws://0.0.0.0:7301/netplay');
    assert.equal(cli.http.address().port, 7301);
    function upload(bytes) {
        return cli.request('PUT', '/netplay/roms/' + digest(bytes), [Buffer.from(bytes)]);
    }
    assert.equal(upload('x').body.expires_in_seconds, 5);
    assert.equal(upload('xx').status, 507);
    assert.equal(upload('xxx').status, 413);
    const host = cli.connect();
    host.receive(create);
    host.disconnect();
    assert.equal(cli.request('GET', '/').body.rooms, 1);
    cli.tick(301);
    assert.equal(cli.request('GET', '/').body.rooms, 0);
});

test('ROM preflight precedes permission checks and rejects invalid uploads without caching', (t) => {
    const disabled = fixture(t);
    const url = '/netplay/roms/' + create.rom_hash;
    const preflight = disabled.request('OPTIONS', url);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, HEAD, PUT, OPTIONS');
    assert.equal(preflight.body, undefined);
    assert.equal(disabled.request('GET', url).status, 403);
    const { request, relay } = fixture(t, { romCacheEnabled: true, maxRomBytes: 2 });
    for (const [method, path, chunks, status, message] of [
        ['GET', '/netplay/roms/' + 'A'.repeat(64), [], 400, /lowercase/],
        ['GET', url, [], 404, /not available/],
        ['DELETE', url, [], 405, /Method/],
        ['PUT', url, [], 400, /empty/],
        ['PUT', url, [Buffer.of(1)], 422, /do not match/],
        ['PUT', url, [Buffer.of(1, 2), Buffer.of(3), Buffer.of(4)], 413, /upload limit/]
    ]) {
        const res = request(method, path, chunks);
        assert.equal(res.status, status);
        assert.match(res.body.error, message);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }
    const interrupted = request('PUT', url, [Buffer.of(1)], new Error('interrupted'));
    interrupted.req.emit('error', new Error('late error'));
    assert.equal(interrupted.status, 400);
    assert.deepEqual(interrupted.body, { error: 'ROM upload failed.' });
    assert.equal(relay.romCache.size, 0);
});

test('ROM reads require a room; HEAD and GET refresh the TTL without leaking a body on HEAD', (t) => {
    const { connect, request, tick } = fixture(t, {
        path: '/relay/', romCacheEnabled: true, romCacheTtlMs: 2500, maxRomBytes: 3
    });
    const bytes = Buffer.of(0, 255, 3);
    const hash = digest(bytes);
    const url = '/relay/roms/' + hash + '?cache=no';
    const upload = request('PUT', url, [bytes.subarray(0, 1), bytes.subarray(1)]);
    assert.equal(upload.status, 201);
    assert.deepEqual(upload.body, { cached: true, hash, bytes: 3, expires_in_seconds: 2 });
    connect().receive(create);
    assert.equal(request('GET', url).status, 404);
    const host = connect();
    host.receive({ ...create, rom_hash: hash });
    assert.equal(host.drain()[0].rom_available, true);
    tick(2500);
    const head = request('HEAD', url);
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-type'], 'application/octet-stream');
    assert.equal(head.headers['content-length'], '3');
    assert.equal(head.headers['cache-control'], 'private, no-store');
    assert.equal(head.body, undefined);
    tick(2500);
    assert.deepEqual(request('GET', url).body, bytes);
    tick(2501);
    assert.equal(request('GET', url).status, 404);
    assert.equal(request('GET', '/').body.available_rooms[1].rom_available, false);
});

test('duplicate uploads refresh recency and LRU eviction counts each body only once', (t) => {
    const { request, connect, tick } = fixture(t, { romCacheEnabled: true, maxRomCacheBytes: 3 });
    function upload(value) {
        const bytes = Buffer.from(value);
        const hash = digest(bytes);
        assert.equal(request('PUT', '/netplay/roms/' + hash, [bytes]).status, 201);
        tick(1);
        return hash;
    }
    const first = upload('a');
    const second = upload('b');
    const third = upload('c');
    upload('a');
    for (const hash of [first, second, third]) connect().receive({ ...create, rom_hash: hash });
    const availability = () => request('GET', '/').body.available_rooms.map(room => room.rom_available);
    assert.deepEqual(availability(), [true, true, true]);
    upload('xy');
    assert.deepEqual(availability(), [true, false, false]);
});

test('JSON framing, ping validation and protocol checks reject bad messages before admission', (t) => {
    const peer = fixture(t).connect();
    peer.expectError('{', /Malformed JSON/);
    peer.expectError(' '.repeat(65537), /too large/);
    peer.expectError({ type: 'unknown' }, /Unknown message/);
    const ping = { type: 'latency_ping', id: 123, sent_at: 0.25 };
    peer.expectError({ ...ping, id: 1.1 }, /Latency/);
    peer.expectError({ ...ping, sent_at: null }, /Latency/);
    peer.receive(JSON.stringify(ping).padEnd(65536));
    assert.deepEqual(peer.drain(), [{ ...ping, type: 'latency_pong' }]);
    for (const message of [list, info, join])
        peer.expectError({ ...message, protocol: 6 }, /Unsupported netplay protocol/);
    for (const message of [info, join]) {
        for (const room of [0, 1.5, Number.MAX_SAFE_INTEGER + 1])
            peer.expectError({ ...message, room }, /positive integer/);
        peer.expectError(message, /does not exist/);
    }
});

test('invalid create and matchmake requests do not reserve a room or a slot', (t) => {
    const { connect, request } = fixture(t);
    const peer = connect();
    for (const [field, values, reason] of [
        ['match_key', [null, '', 'x'.repeat(4097)], /compatibility key/],
        ['game_name', [false, '  ', 'x'.repeat(121)], /game name/],
        ['max_players', [1, 2.5, 5], /Room size/],
        ['input_delay', [-1, 1.5, 31], /Input delay/],
        ['rom_hash', [1, 'f'.repeat(63)], /SHA-256/],
        ['room_name', [1, ' a', 'x'.repeat(33)], /Room names/],
        ['hidden', [0], /Hidden-room/],
        ['wait_for_full', [1], /Wait-for-full/],
        ['approval_required', [null], /Join-approval/],
        ['player_name', [null, 'x'.repeat(25), '*'], /Player name/]
    ]) {
        for (const value of values) peer.expectError({ ...create, [field]: value }, reason);
    }
    peer.expectError({ ...join, matchmake: true }, /game name/);
    peer.expectError({ ...create, create: false, matchmake: true, player_name: '   ' }, /Player name/);
    peer.expectError({ ...join, player_name: '!' }, /Player name/);
    assert.deepEqual(request('GET', '/').body, {
        service: 'n64wasm-netplay-relay', protocol: 7, rom_cache_enabled: false, rooms: 0, available_rooms: []
    });
    peer.receive({ ...create, input_delay: 30, player_name: ' P-1 ', room_name: 'Test Room', hidden: false });
    const [joined, update] = peer.drain();
    assert.deepEqual(joined, {
        type: 'room_join', room: 1, role: 'host', player: 1, room_name: 'Test Room', hidden: false,
        game_name: 'Test game', rom_hash: create.rom_hash, rom_available: false, players: 1,
        player_slots: [1], player_list: [{ player: 1, name: 'P-1' }], max_players: 4, input_delay: 30,
        wait_for_full: false, approval_required: false, status: 'lobby'
    });
    assert.equal(update.type, 'room_update');
    peer.expectError(join, /already joined/);
});

test('room list filters hidden, full and empty rooms; direct lookup reports capacity', (t) => {
    const { connect, request } = fixture(t);
    pair(connect, { max_players: 2 });
    connect().receive({ ...create, hidden: true });
    const leaving = connect();
    leaving.receive(create);
    leaving.disconnect();
    connect().receive(create);
    connect().receive({ ...create, match_key: 'other' });
    const browser = connect();
    browser.receive(list);
    const [response] = browser.drain();
    assert.equal(response.type, 'room_list');
    assert.deepEqual(response.rooms.map(room => room.room_name), ['Room_4', 'Room_5']);
    assert.ok(!Object.hasOwn(response.rooms[0], 'compatible'));
    browser.receive({ ...list, match_key: 'key' });
    assert.deepEqual(browser.drain()[0].rooms.map(room => [room.match_key, room.compatible]),
        [['key', true], ['other', false]]);
    browser.expectError(info, /not accepting/);
    browser.expectError(join, /full/);
    browser.receive({ ...info, room: 2 });
    const [hidden] = browser.drain();
    assert.equal(hidden.type, 'room_info');
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.match_key, 'key');
    const status = request('GET', '/').body;
    assert.equal(status.rooms, 5);
    assert.ok(!status.available_rooms.some(room => [1, 3].includes(room.room)));
});

test('compatibility errors name mismatches, bound long values and tolerate opaque keys', (t) => {
    const { connect } = fixture(t);
    const key = { protocol: 7, config: { core: 'A' }, build_id: 'x'.repeat(130) };
    connect().receive({ ...create, match_key: JSON.stringify(key) });
    const peer = connect();
    peer.expectError({ ...join, match_key: JSON.stringify({ protocol: 6, config: 5 }) },
        /netplay protocol \(room 7, this device 6\); emulator build \(room "x{96}\.\.\., this device missing\); CPU core \(room "A", this device missing\)/);
    peer.expectError({ ...join, match_key: JSON.stringify({ ...key, extra: true }) }, /key differs/);
    peer.expectError({ ...join, match_key: '{}' }, /CPU core \(room "A", this device missing\)/);
    peer.expectError(join, /key differs/);
});

test('matchmaking honors key, capacity and full rooms; empty rooms can be reclaimed until expiry', (t) => {
    const { connect, tick, request } = fixture(t, { emptyRoomTtlMs: 50 });
    const match = { ...create, create: false, matchmake: true, max_players: 2 };
    const first = connect();
    first.receive(match);
    assert.equal(first.drain()[0].room, 1);
    const other = connect();
    other.receive({ ...match, match_key: 'other' });
    assert.equal(other.drain()[0].room, 2);
    const larger = connect();
    larger.receive({ ...match, max_players: undefined });
    assert.equal(larger.drain()[0].room, 3);
    const second = connect();
    second.receive(match);
    assert.deepEqual(second.drain().map(m => m.type), ['room_join', 'room_update', 'room_started']);
    const overflow = connect();
    overflow.receive(match);
    assert.equal(overflow.drain()[0].room, 4);
    other.disconnect();
    larger.disconnect();
    overflow.disconnect();
    tick(50);
    const next = connect();
    next.receive(match);
    assert.deepEqual(next.drain().map(m => m.room), [4, 4]);
    const direct = connect();
    direct.receive({ ...join, room: 3 });
    const [reopened] = direct.drain();
    assert.equal(reopened.role, 'host');
    assert.equal(reopened.player, 1);
    tick(1);
    connect().expectError({ ...info, room: 2 }, /does not exist/);
    assert.equal(request('GET', '/').body.rooms, 3);
});

function pendingRoom(connect, options) {
    const host = connect();
    host.receive({ ...create, approval_required: true, ...options });
    host.drain();
    const guest = connect();
    guest.receive({ ...join, player_name: 'Guest' });
    const [pending] = guest.drain();
    assert.equal(pending.type, 'join_pending');
    assert.equal(pending.request_id, 1);
    assert.deepEqual(host.drain(), [{ type: 'join_request', request_id: 1, room: 1, player_name: 'Guest' }]);
    return [host, guest];
}

test('approval belongs to the host, is single-use, and rechecks capacity at decision time', (t) => {
    const { connect } = fixture(t);
    const [host, guest] = pendingRoom(connect, { max_players: 2 });
    guest.expectError(join, /already pending/);
    guest.expectError(decide, /Only the host/);
    host.expectError({ ...decide, request_id: 1.1 }, /decision is invalid/);
    host.expectError({ ...decide, approved: 1 }, /decision is invalid/);
    host.receive({ ...decide, approved: false });
    assert.deepEqual(host.drain(), [{ type: 'join_resolved', request_id: 1, approved: false }]);
    assert.deepEqual(guest.drain(), [
        { type: 'join_resolved', request_id: 1, approved: false, message: 'The host declined your join request.' },
        { type: 'error', message: 'The host declined your join request.' }
    ]);
    host.expectError(decide, /no longer pending/);

    guest.receive(join);
    const late = connect();
    late.receive(join);
    assert.equal(guest.drain()[0].request_id, 2);
    assert.equal(late.drain()[0].request_id, 3);
    assert.deepEqual(host.drain().map(m => m.request_id), [2, 3]);
    host.receive({ ...decide, request_id: 2 });
    assert.deepEqual(guest.drain().map(m => m.type), ['room_join', 'room_update', 'room_started']);
    guest.expectError({ ...decide, request_id: 3 }, /Only the host/);
    host.receive({ ...decide, request_id: 3 });
    assert.deepEqual(late.drain(), [{ type: 'error', message: 'Room is full.' }]);
    assert.deepEqual(guest.drain(), []);
    assert.deepEqual(host.drain().map(m => m.type), ['join_resolved', 'room_update', 'room_started', 'join_resolved']);
});

test('closing and disconnected applicants cannot be admitted; loss of the last host rejects waiters', (t) => {
    const { connect } = fixture(t);
    const [host, leaving] = pendingRoom(connect);
    const cancelled = connect();
    cancelled.receive(join);
    cancelled.disconnect();
    assert.equal(host.drain()[0].request_id, 2);
    host.expectError({ ...decide, request_id: 2 }, /no longer pending/);
    leaving.readyState = 2; // CLOSING, before ws emits close.
    host.receive(decide);
    assert.deepEqual(host.drain(), [{ type: 'join_resolved', request_id: 1, approved: true }]);
    assert.deepEqual(leaving.drain(), []);
    leaving.disconnect();
    const waiter = connect();
    waiter.receive(join);
    host.disconnect();
    assert.deepEqual(waiter.drain().map(m => m.message || m.type), ['join_pending', 'The room host disconnected.']);
});

test('host settings and name changes preserve connected slots and restart only when policy permits', (t) => {
    const { connect } = fixture(t);
    const nickname = { type: 'player_settings', player_name: ' Hero ' };
    const stranger = connect();
    stranger.expectError(settings, /Join a room/);
    stranger.expectError(nickname, /Join a room/);
    const [host, client] = pair(connect);
    client.expectError(settings, /Only the host/);
    client.expectError({ ...nickname, player_name: '!' }, /invalid/);
    for (const [fields, reason] of [
        [{ room_name: '' }, /Room names/],
        [{ hidden: 'true' }, /Hidden-room/],
        [{ wait_for_full: 0 }, /policy/],
        [{ approval_required: 1 }, /policy/],
        [{ max_players: 8 }, /exclude/]
    ]) host.expectError({ ...settings, ...fields }, reason);
    assert.deepEqual(client.drain(), []);
    client.receive(nickname);
    const [update] = host.drain();
    assert.deepEqual(client.drain(), [update]);
    assert.deepEqual(update.player_list, [{ player: 1, name: 'Player_1' }, { player: 2, name: 'Hero' }]);
    assert.equal(update.room_name, 'Room_1');
    host.receive(settings);
    assert.deepEqual(host.drain().map(m => m.status), ['running']);
    host.receive({ ...settings, hidden: true, wait_for_full: true, max_players: 3 });
    const [pause, lobby] = host.drain();
    assert.deepEqual(pause, { type: 'pause', reason: 'waiting_for_room' });
    assert.equal(lobby.hidden, true);
    assert.equal(lobby.status, 'lobby');
    host.receive({ ...settings, max_players: 2 });
    assert.deepEqual(host.drain().map(m => m.type), ['room_update', 'room_started']);
    host.receive(settings);
    const [running] = host.drain();
    assert.equal(running.wait_for_full, true);
    assert.equal(running.status, 'running');
    assert.deepEqual(client.drain().map(m => m.type),
        ['room_update', 'pause', 'room_update', 'room_update', 'room_started', 'room_update']);
});

test('slot moves reject bad indices, preserve names, pause a match and transfer authority in either direction', (t) => {
    const { connect } = fixture(t);
    connect().expectError(move, /Only the host/);
    const [host, client] = pair(connect, { player_name: 'First' });
    client.expectError(move, /Only the host/);
    for (const [player, target] of [[1.1, 2], [1, 2.1], [0, 2], [5, 2], [2, 0], [2, 5], [2, 2]])
        host.expectError({ ...move, player, target }, /move is invalid/);
    for (const [player, target] of [[3, 2], [1, 3]])
        host.expectError({ ...move, player, target }, /only be swapped/);
    host.receive({ ...move, target: 4 });
    const [pause, assignment, update, started] = client.drain();
    assert.deepEqual(pause, { type: 'pause', reason: 'players_moved' });
    assert.deepEqual(assignment, { type: 'player_assignment', room: 1, role: 'client', player: 4 });
    assert.deepEqual(update.player_slots, [1, 4]);
    assert.equal(started.status, 'running');
    host.drain();
    host.expectError({ ...settings, max_players: 3 }, /exclude/);
    host.receive({ ...move, player: 4 });
    assert.deepEqual(client.drain()[1], { ...assignment, role: 'host', player: 1 });
    assert.deepEqual(host.drain()[1], assignment);
    host.expectError(move, /Only the host/);
    client.receive({ ...move, player: 1, target: 4 });
    const restored = host.drain();
    assert.deepEqual(restored[1], { ...assignment, role: 'host', player: 1 });
    assert.deepEqual(restored[2].player_list, [{ player: 1, name: 'First' }, { player: 4, name: 'Player_2' }]);
});

test('pending requests follow a host swap and promotion of the lowest remaining slot', (t) => {
    const { connect } = fixture(t);
    const [host, client] = pendingRoom(connect, { wait_for_full: true });
    host.receive(decide);
    host.drain();
    client.drain();
    const waiter = connect();
    waiter.receive({ ...join, player_name: 'Waiting' });
    const [request] = host.drain();
    assert.equal(request.request_id, 2);
    host.receive(move);
    assert.deepEqual(client.drain().map(m => m.type), ['player_assignment', 'room_update', 'join_request']);
    assert.deepEqual(host.drain().map(m => m.type), ['player_assignment', 'room_update']);
    client.disconnect();
    const [promoted, update, repeated] = host.drain();
    assert.equal(promoted.role, 'host');
    assert.equal(promoted.player, 1);
    assert.deepEqual(update.player_slots, [1]);
    assert.deepEqual(repeated, request);
    host.receive({ ...decide, request_id: 2 });
    assert.deepEqual(waiter.drain().map(m => m.type), ['join_pending', 'room_join', 'room_update']);
});

test('only the host can switch ROM metadata, and invalid changes leave the existing match key valid', (t) => {
    const { connect } = fixture(t);
    const change = { type: 'room_rom_change', file_name: 'test.bin', game_name: ' New game ',
        rom_hash: 'b'.repeat(64), match_key: 'new' };
    connect().expectError(change, /Join a room/);
    const [host, client] = pair(connect);
    client.expectError(change, /Only the host/);
    for (const fields of [{ game_name: '' }, { file_name: null }, { file_name: '' },
        { file_name: 'x'.repeat(181) }, { rom_hash: 'bad' }, { match_key: '' }])
        host.expectError({ ...change, ...fields }, /metadata is invalid/);
    const browser = connect();
    browser.receive(info);
    assert.equal(browser.drain()[0].match_key, join.match_key);
    host.receive(change);
    const [event] = host.drain();
    assert.deepEqual(client.drain(), [event]);
    assert.equal(event.type, 'rom_change');
    assert.equal(event.game_name, 'New game');
    assert.equal(event.file_name, 'test.bin');
    assert.equal(event.rom_hash, change.rom_hash);
    browser.expectError(join, /compatibility/);
    browser.receive(info);
    assert.equal(browser.drain()[0].match_key, 'new');
});

test('a late join pauses existing players; disconnection pauses and restarts for remaining peers', (t) => {
    const { connect } = fixture(t);
    const [host, client] = pair(connect);
    const late = connect();
    late.receive(join);
    const arrival = host.drain();
    assert.deepEqual(client.drain(), arrival);
    assert.deepEqual(arrival[0], { type: 'pause', reason: 'player_joining' });
    assert.deepEqual(arrival[2].player_slots, [1, 2, 3]);
    assert.deepEqual(late.drain().map(m => m.type), ['room_join', 'room_update', 'room_started']);
    host.disconnect();
    const [pause, promoted, update, restart] = client.drain();
    assert.deepEqual(pause, { type: 'pause', reason: 'player_disconnected' });
    assert.equal(promoted.role, 'host');
    assert.deepEqual(promoted.player_list, [{ player: 1, name: 'Player_2' }, { player: 3, name: 'Player_3' }]);
    assert.equal(restart.type, 'room_started');
    assert.deepEqual(late.drain(), [pause, update, restart]);
    late.disconnect();
    assert.deepEqual(client.drain().map(m => m.type), ['pause', 'room_update']);
    client.receive({ type: 'input', frame: 1 });
    assert.deepEqual(client.drain(), []);
});

test('late guest messages and close cannot impersonate or evict a replacement', (t) => {
    const { connect } = fixture(t);
    const [host, departing] = pair(connect, { max_players: 2 });
    departing.readyState = 2;
    const replacement = connect();
    replacement.receive({ ...join, player_name: 'New' });
    assert.equal(replacement.drain()[0].player, 2);
    assert.equal(host.drain().at(-1).type, 'room_started');

    departing.receive({ type: 'player_settings', player_name: 'Old' });
    departing.receive({ type: 'input', frame: 7 });
    departing.disconnect();
    assert.deepEqual(host.drain(), []);
    assert.deepEqual(replacement.drain(), []);
    replacement.receive({ type: 'input', frame: 8 });
    assert.deepEqual(host.drain(), [{ type: 'input', player: 2, frame: 8 }]);
    host.disconnect();
    const promoted = replacement.drain().find(message => message.type === 'room_join');
    assert.equal(promoted.role, 'host');
    assert.deepEqual(promoted.player_list, [{ player: 1, name: 'New' }]);
});

test('replacing a closing host revokes its authority over the new match', (t) => {
    const { connect } = fixture(t);
    const former = connect();
    former.receive(create);
    former.readyState = 2;
    const host = connect();
    host.receive(join);
    assert.equal(host.drain()[0].role, 'host');
    const guest = connect();
    guest.receive(join);
    assert.equal(guest.drain().at(-1).type, 'room_started');
    host.drain();
    former.receive(Buffer.of(255));
    former.disconnect();
    assert.deepEqual(host.drain(), []);
    host.receive(Buffer.of(7));
    assert.deepEqual(guest.drain(), [Buffer.of(7)]);
});

test('a delayed close after room expiry cannot reach a different room', (t) => {
    const { connect, request, tick } = fixture(t, { emptyRoomTtlMs: 5 });
    const [host, departing] = pair(connect);
    departing.readyState = 2;
    host.disconnect();
    tick(6);
    assert.equal(request('GET', '/').body.rooms, 0);
    const [otherHost, otherClient] = pair(connect);
    departing.receive({ type: 'rom_ready' });
    departing.disconnect();
    assert.deepEqual(otherHost.drain(), []);
    assert.deepEqual(otherClient.drain(), []);
});

test('lobby discards stale traffic but routes quality, readiness and host restart messages', (t) => {
    const { connect } = fixture(t);
    const host = connect();
    const client = connect();
    const state = Buffer.of(0, 255);
    host.expectError(state, /before the match/);
    host.expectError({ type: 'input' }, /not started/);
    host.receive({ ...create, wait_for_full: true });
    client.receive(join);
    assert.equal(host.drain().at(-1).status, 'lobby');
    client.drain();
    host.expectError(state, /before the match/);
    client.expectError({ type: 'error' }, /not started/);
    for (const type of ['hello', 'input', 'checkpoint_digest', 'state_hash', 'pause'])
        client.receive({ type });
    assert.deepEqual(host.drain(), []);
    assert.deepEqual(client.drain(), []);
    const quality = { type: 'quality_report', rtt_ms: 60000, jitter_ms: 0 };
    for (const [rtt_ms, jitter_ms] of [[null, 1], [1, '1'], [-1, 0], [60001, 1], [0, -1], [0, 60001]])
        client.expectError({ type: 'quality_report', rtt_ms, jitter_ms }, /quality report is invalid/);
    client.receive(quality);
    client.receive({ type: 'rom_ready' });
    assert.deepEqual(host.drain(), [{ ...quality, player: 2 }, { type: 'rom_ready', player: 2 }]);
    client.expectError({ type: 'room_restart' }, /Only the host/);
    host.receive({ type: 'room_restart' });
    assert.deepEqual(client.drain(), [{ type: 'room_restart', player: 1 }]);
});

test('state, inputs and diagnostics have distinct senders and recipients in a running room', (t) => {
    const { connect } = fixture(t);
    const [host, client] = pair(connect);
    const observer = connect();
    observer.receive(join);
    for (const peer of [host, client, observer]) peer.drain();
    const bytes = Buffer.of(255, 0, 1);
    client.expectError(bytes, /Only the host/);
    client.expectError({ type: 'input', player: 1 }, /does not match/);
    for (const type of ['checkpoint_confirm', 'desync', 'pause', 'resume', 'room_restart'])
        client.expectError({ type }, /Only the host/);
    for (const type of ['state_sync_ack', 'checkpoint_ready', 'checkpoint_digest'])
        host.expectError({ type }, /cannot acknowledge/);
    assert.deepEqual(observer.drain(), []);

    host.receive(bytes);
    host.receive({ type: 'pause' });
    for (const peer of [client, observer]) assert.deepEqual(peer.drain(), [bytes, { type: 'pause', player: 1 }]);
    assert.deepEqual(host.drain(), []);
    for (const type of ['state_hash', 'state_sync_ack', 'checkpoint_digest', 'checkpoint_ready', 'rom_ready']) {
        client.receive({ type, frame: 12, player: 4 });
        assert.deepEqual(host.drain(), [{ type, frame: 12, player: 2 }]);
    }
    assert.deepEqual(observer.drain(), []);
    client.receive({ type: 'input', frame: 13 });
    client.receive({ type: 'input', frame: 14, player: 2 });
    const inputs = [{ type: 'input', frame: 13, player: 2 }, { type: 'input', frame: 14, player: 2 }];
    assert.deepEqual(observer.drain(), inputs);
    assert.deepEqual(host.drain(), inputs);
    assert.deepEqual(client.drain(), []);
    const sample = { type: 'input', frame: 14, input_epoch: 1, sample: 42 };
    client.receive(sample);
    assert.deepEqual(host.drain(), [{ ...sample, player: 2 }]);
    assert.deepEqual(observer.drain(), []);
    const frame = { type: 'input', frame: 15, input_epoch: 1, ports: [0, 42, 0, 0], fallback: 4 };
    host.receive(frame);
    for (const peer of [client, observer])
        assert.deepEqual(peer.drain(), [{ ...frame, player: 1 }]);
    observer.readyState = 2;
    host.receive(bytes);
    assert.deepEqual(observer.drain(), []);
    assert.deepEqual(client.drain(), [bytes]);
});

test('players joining without names appear with generated names in room information', (t) => {
    const { connect } = fixture(t);
    pair(connect);
    const browser = connect();
    browser.receive(info);
    assert.deepEqual(browser.drain()[0].player_list,
        [{ player: 1, name: 'Player_1' }, { player: 2, name: 'Player_2' }]);
    browser.receive(list);
    const [listed] = browser.drain();
    assert.equal(listed.type, 'room_list');
    assert.deepEqual(listed.rooms[0].player_list,
        [{ player: 1, name: 'Player_1' }, { player: 2, name: 'Player_2' }]);
});

test('a closing peer still in the room is excluded from updates and host promotion', (t) => {
    const { connect } = fixture(t);
    const [host, client] = pair(connect);
    const third = connect();
    third.receive(join);
    host.drain();
    client.drain();
    third.drain();
    client.readyState = 2; // CLOSING, but its close event has not arrived.
    host.receive({ type: 'player_settings', player_name: 'Host' });
    const [update] = host.drain();
    assert.deepEqual(update.player_slots, [1, 3]);
    assert.deepEqual(update.player_list,
        [{ player: 1, name: 'Host' }, { player: 3, name: 'Player_3' }]);
    assert.deepEqual(third.drain(), [update]);
    assert.deepEqual(client.drain(), []);
    host.disconnect();
    const promoted = third.drain().find(message => message.type === 'room_join');
    assert.equal(promoted.role, 'host');
    assert.equal(promoted.player, 1);
    assert.deepEqual(promoted.player_list, [{ player: 1, name: 'Player_3' }]);
    assert.deepEqual(client.drain(), []);
});

test('room summaries fall back to generated names for players without a stored name', (t) => {
    const { connect, relay } = fixture(t);
    pair(connect);
    relay.rooms.get(1).playerNames.delete(2);
    const browser = connect();
    browser.receive(info);
    assert.deepEqual(browser.drain()[0].player_list,
        [{ player: 1, name: 'Player_1' }, { player: 2, name: 'Player_2' }]);
});

test('slot moves fall back to generated names for players without stored names', (t) => {
    const { connect, relay } = fixture(t);
    const [host, client] = pair(connect);
    const third = connect();
    third.receive(join);
    host.drain();
    client.drain();
    third.drain();
    const room = relay.rooms.get(1);
    room.playerNames.delete(2);
    room.playerNames.delete(3);
    host.receive({ ...move, target: 3 });
    const started = host.drain().find(message => message.type === 'room_started');
    assert.deepEqual(started.player_list, [
        { player: 1, name: 'Player_1' },
        { player: 2, name: 'Player_3' },
        { player: 3, name: 'Player_2' }
    ]);
    assert.deepEqual(client.drain().find(message => message.type === 'player_assignment'),
        { type: 'player_assignment', room: 1, role: 'client', player: 3 });
    assert.deepEqual(third.drain().find(message => message.type === 'player_assignment'),
        { type: 'player_assignment', room: 1, role: 'client', player: 2 });
});

test('host promotion falls back to the generated name for a nameless replacement', (t) => {
    const { connect, relay } = fixture(t);
    const [host, client] = pair(connect);
    relay.rooms.get(1).playerNames.delete(2);
    host.disconnect();
    const promoted = client.drain().find(message => message.type === 'room_join');
    assert.equal(promoted.role, 'host');
    assert.equal(promoted.player, 1);
    assert.deepEqual(promoted.player_list, [{ player: 1, name: 'Player_2' }]);
});

test('forwarding to a missing host socket drops the message without crashing', (t) => {
    const { connect, relay } = fixture(t);
    const [host, client] = pair(connect);
    const room = relay.rooms.get(1);
    room.players.set(1, undefined);
    client.receive({ type: 'state_hash', frame: 9 });
    assert.deepEqual(host.drain(), []);
    assert.deepEqual(client.drain(), []);
    room.players.set(1, host);
});

test('a player slot without a socket is excluded from room information', (t) => {
    const { connect, relay } = fixture(t);
    const [host, client] = pair(connect);
    const room = relay.rooms.get(1);
    room.players.set(2, undefined);
    const browser = connect();
    browser.receive(info);
    const [summary] = browser.drain();
    assert.deepEqual(summary.player_slots, [1]);
    assert.deepEqual(summary.player_list, [{ player: 1, name: 'Player_1' }]);
    room.players.set(2, client);
});
