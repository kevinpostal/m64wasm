'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const WebSocket = require('ws');
const { createNetplayRelay } = require('./netplay-relay');
const PROTOCOL_VERSION = 7;

function messages(socket) {
    const queue = [];
    const waiters = [];
    socket.on('message', (data, binary) => {
        const value = binary ? Buffer.from(data) :
            JSON.parse(data.toString('utf8'));
        if (waiters.length)
            waiters.shift()(value);
        else
            queue.push(value);
    });
    return () => queue.length ? Promise.resolve(queue.shift()) :
        new Promise((resolve) => waiters.push(resolve));
}

async function messageType(nextMessage, type) {
    for (;;) {
        const message = await nextMessage();
        if (message.type === type)
            return message;
    }
}

function open(url) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        socket.once('open', () => resolve(socket));
        socket.once('error', reject);
    });
}

async function closeSockets(...sockets) {
    for (const socket of sockets) {
        if (!socket || socket.readyState === WebSocket.CLOSED)
            continue;
        await new Promise((resolve) => {
            socket.once('close', resolve);
            socket.close();
        });
    }
}

function createMessage(overrides = {}) {
    return Object.assign({
        type: 'room_join',
        create: true,
        protocol: PROTOCOL_VERSION,
        match_key: 'same-game-and-settings',
        game_name: 'Mario Kart 64',
        rom_hash: 'a'.repeat(64),
        max_players: 4,
        input_delay: 6,
        wait_for_full: true
    }, overrides);
}

test('lists compatible lobbies, assigns slots, starts, and broadcasts traffic',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const player2 = await open(url);
        const player3 = await open(url);
        const browser = await open(url);
        const hostMessage = messages(host);
        const player2Message = messages(player2);
        const player3Message = messages(player3);
        const browserMessage = messages(browser);

        host.send(JSON.stringify(createMessage({ max_players: 3 })));
        assert.deepEqual(await hostMessage(), {
            type: 'room_join',
            role: 'host',
            player: 1,
            room: 1,
            room_name: 'Room_1',
            hidden: false,
            game_name: 'Mario Kart 64',
            rom_hash: 'a'.repeat(64),
            rom_available: false,
            players: 1,
            player_slots: [1],
            player_list: [{ player: 1, name: 'Player_1' }],
            max_players: 3,
            input_delay: 6,
            wait_for_full: true,
            approval_required: false,
            status: 'lobby'
        });
        await messageType(hostMessage, 'room_update');

        host.send(JSON.stringify({
            type: 'latency_ping',
            id: 7,
            sent_at: 123.5
        }));
        assert.deepEqual(await hostMessage(), {
            type: 'latency_pong',
            id: 7,
            sent_at: 123.5
        });

        browser.send(JSON.stringify({
            type: 'room_list_request',
            protocol: PROTOCOL_VERSION,
            match_key: 'same-game-and-settings'
        }));
        assert.deepEqual(await browserMessage(), {
            type: 'room_list',
            rooms: [{
                room: 1,
                room_name: 'Room_1',
                hidden: false,
                match_key: 'same-game-and-settings',
                game_name: 'Mario Kart 64',
                rom_hash: 'a'.repeat(64),
                rom_available: false,
                players: 1,
                player_slots: [1],
                player_list: [{ player: 1, name: 'Player_1' }],
                max_players: 3,
                input_delay: 6,
                wait_for_full: true,
                approval_required: false,
                status: 'lobby',
                compatible: true
            }]
        });

        player2.send(JSON.stringify(createMessage({
            create: false,
            room: 1
        })));
        assert.equal((await player2Message()).player, 2);
        await messageType(hostMessage, 'room_update');
        await messageType(player2Message, 'room_update');
        player2.send(JSON.stringify({
            type: 'quality_report',
            rtt_ms: 84,
            jitter_ms: 7
        }));
        assert.deepEqual(await hostMessage(), {
            type: 'quality_report',
            rtt_ms: 84,
            jitter_ms: 7,
            player: 2
        });

        player3.send(JSON.stringify(createMessage({
            create: false,
            room: 1
        })));
        assert.equal((await player3Message()).player, 3);
        await messageType(hostMessage, 'room_update');
        await messageType(player2Message, 'room_update');
        await messageType(player3Message, 'room_update');

        const started = await messageType(hostMessage, 'room_started');
        assert.deepEqual(started.player_slots, [1, 2, 3]);
        assert.equal(started.players, 3);
        assert.equal((await messageType(
            player2Message, 'room_started')).status, 'running');
        await messageType(player3Message, 'room_started');

        player2.send(JSON.stringify({
            type: 'checkpoint_digest',
            frame: 300,
            hash: '0123456789abcdef',
            snapshot_hash: 'a'.repeat(64)
        }));
        assert.equal((await hostMessage()).type, 'checkpoint_digest');

        host.send(JSON.stringify({
            type: 'checkpoint_confirm',
            frame: 300,
            hash: '0123456789abcdef'
        }));
        assert.equal((await player2Message()).player, 1);
        assert.equal((await player3Message()).type, 'checkpoint_confirm');
        player2.send(JSON.stringify({
            type: 'checkpoint_ready',
            frame: 300,
            hash: '0123456789abcdef'
        }));
        assert.equal((await hostMessage()).player, 2);

        player3.send(JSON.stringify({
            type: 'input',
            frame: 6,
            player: 3,
            buttons: 0x8000,
            stick_x: 12,
            stick_y: -30
        }));
        const expectedInput = {
            type: 'input',
            frame: 6,
            player: 3,
            buttons: 0x8000,
            stick_x: 12,
            stick_y: -30
        };
        assert.deepEqual(await hostMessage(), expectedInput);
        assert.deepEqual(await player2Message(), expectedInput);

        const sample = { type: 'input', input_epoch: 1, frame: 7, sample: 0x807f1234 };
        player3.send(JSON.stringify(sample));
        assert.deepEqual(await hostMessage(), { ...sample, player: 3 });
        const frame = { type: 'input', input_epoch: 1, frame: 9,
            ports: [0, 0, sample.sample, 0], fallback: 2 };
        host.send(JSON.stringify(frame));
        assert.deepEqual(await player2Message(), { ...frame, player: 1 });
        assert.deepEqual(await player3Message(), { ...frame, player: 1 });

        const statePacket =
            Buffer.from([0x4e, 0x36, 0x34, 0x53, 3, 2, 3, 4]);
        host.send(statePacket);
        assert.deepEqual(await player2Message(), statePacket);
        assert.deepEqual(await player3Message(), statePacket);

        browser.send(JSON.stringify({
            type: 'room_list_request',
            protocol: PROTOCOL_VERSION,
            match_key: 'same-game-and-settings'
        }));
        assert.deepEqual(await browserMessage(), {
            type: 'room_list',
            rooms: []
        });

        host.send(JSON.stringify({
            type: 'room_rom_change',
            game_name: 'F-Zero X',
            file_name: 'fzero.z64',
            rom_hash: 'b'.repeat(64),
            match_key: 'new-game-and-settings'
        }));
        assert.equal((await messageType(hostMessage, 'rom_change')).game_name,
            'F-Zero X');
        await messageType(player2Message, 'rom_change');
        await messageType(player3Message, 'rom_change');
        player2.send(JSON.stringify({
            type: 'rom_ready', rom_hash: 'b'.repeat(64)
        }));
        assert.equal((await messageType(hostMessage, 'rom_ready')).player, 2);
        host.send(JSON.stringify({
            type: 'room_restart', room: 1, rom_hash: 'b'.repeat(64)
        }));
        assert.equal((await messageType(
            player2Message, 'room_restart')).player, 1);

        await closeSockets(browser, player3, player2, host);
        await relay.close();
    });

test('quick match fills the oldest compatible lobby through player four',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const sockets = [];
        const next = [];
        for (let index = 0; index < 5; index++) {
            sockets.push(await open(url));
            next.push(messages(sockets[index]));
        }

        sockets[0].send(JSON.stringify(createMessage({
            create: false, matchmake: true
        })));
        assert.equal((await next[0]()).player, 1);
        await messageType(next[0], 'room_update');

        sockets[1].send(JSON.stringify(createMessage({
            create: false,
            matchmake: true,
            match_key: 'different-game',
            game_name: 'F-Zero X'
        })));
        assert.deepEqual(
            [(await next[1]()).room, relay.rooms.size], [2, 2]);
        await messageType(next[1], 'room_update');

        for (let index = 2; index < 5; index++) {
            sockets[index].send(JSON.stringify(createMessage({
                create: false, matchmake: true
            })));
            const joined = await next[index]();
            assert.equal(joined.room, 1);
            assert.equal(joined.player, index);
            await messageType(next[index], 'room_update');
            for (let previous = 0; previous < index; previous++) {
                if (previous === 1)
                    continue;
                await messageType(next[previous], 'room_update');
            }
        }

        for (const index of [0, 2, 3, 4]) {
            const started = await messageType(next[index], 'room_started');
            assert.deepEqual(started.player_slots, [1, 2, 3, 4]);
        }

        await closeSockets(...sockets);
        await relay.close();
    });

test('a client can leave a lobby and its player slot is reused', async () => {
    const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
    const address = await relay.ready;
    const url = 'ws://127.0.0.1:' + address.port + '/netplay';
    const host = await open(url);
    const firstClient = await open(url);
    const replacement = await open(url);
    const hostMessage = messages(host);
    const firstMessage = messages(firstClient);
    const replacementMessage = messages(replacement);

    host.send(JSON.stringify(createMessage()));
    await hostMessage();
    await messageType(hostMessage, 'room_update');
    firstClient.send(JSON.stringify(createMessage({
        create: false, room: 1
    })));
    assert.equal((await firstMessage()).player, 2);
    await messageType(firstMessage, 'room_update');
    await messageType(hostMessage, 'room_update');

    await closeSockets(firstClient);
    const update = await messageType(hostMessage, 'room_update');
    assert.deepEqual(update.player_slots, [1]);

    replacement.send(JSON.stringify(createMessage({
        create: false, room: 1
    })));
    assert.equal((await replacementMessage()).player, 2);

    await closeSockets(replacement, host);
    await relay.close();
});

test('stale gameplay packets after a guest leaves do not error the host',
    async () => {
    const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
    const address = await relay.ready;
    const url = 'ws://127.0.0.1:' + address.port + '/netplay';
    const host = await open(url);
    const guest = await open(url);
    const hostMessage = messages(host);
    const guestMessage = messages(guest);
    try {
        host.send(JSON.stringify(createMessage({ max_players: 2 })));
        const joined = await messageType(hostMessage, 'room_join');
        await messageType(hostMessage, 'room_update');
        guest.send(JSON.stringify(createMessage({
            create: false, room: joined.room
        })));
        await messageType(guestMessage, 'room_join');
        await messageType(hostMessage, 'room_started');
        await messageType(guestMessage, 'room_started');

        await closeSockets(guest);
        await messageType(hostMessage, 'pause');
        await messageType(hostMessage, 'room_update');
        host.send(JSON.stringify({
            type: 'input', frame: 1, player: 1,
            buttons: 0, stick_x: 0, stick_y: 0
        }));

        const outcome = await Promise.race([
            hostMessage().then((message) => message.type),
            new Promise((resolve) => setTimeout(() => resolve('quiet'), 80))
        ]);
        assert.equal(outcome, 'quiet');
    } finally {
        await closeSockets(host);
        await relay.close();
    }
});

test('the host can swap Player 1 and transfer room authority', async () => {
    const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
    const address = await relay.ready;
    const url = 'ws://127.0.0.1:' + address.port + '/netplay';
    const host = await open(url);
    const guest = await open(url);
    const hostMessage = messages(host);
    const guestMessage = messages(guest);
    try {
        host.send(JSON.stringify(createMessage({
            max_players: 2,
            wait_for_full: false,
            player_name: 'Original Host'
        })));
        const joined = await messageType(hostMessage, 'room_join');
        await messageType(hostMessage, 'room_update');
        guest.send(JSON.stringify(createMessage({
            create: false,
            room: joined.room,
            max_players: undefined,
            wait_for_full: undefined,
            player_name: 'New Host'
        })));
        await messageType(guestMessage, 'room_join');
        await messageType(hostMessage, 'room_started');
        await messageType(guestMessage, 'room_started');

        host.send(JSON.stringify({
            type: 'player_move', player: 1, target: 2
        }));
        const oldAssignment =
            await messageType(hostMessage, 'player_assignment');
        const newAssignment =
            await messageType(guestMessage, 'player_assignment');
        assert.equal(oldAssignment.player, 2);
        assert.equal(oldAssignment.role, 'client');
        assert.equal(newAssignment.player, 1);
        assert.equal(newAssignment.role, 'host');

        guest.send(JSON.stringify({
            type: 'pause', frame: 0, reason: 'new_host_test'
        }));
        const forwarded = await messageType(hostMessage, 'pause');
        assert.equal(forwarded.player, 1);

        host.send(JSON.stringify({
            type: 'pause', frame: 0, reason: 'old_host_test'
        }));
        const rejected = await messageType(hostMessage, 'error');
        assert.match(rejected.message, /Only the host/);
    } finally {
        await closeSockets(host, guest);
        await relay.close();
    }
});

test('relay lists rooms before a ROM and enforces compatibility and slots',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const client = await open(url);
        const invalid = await open(url);
        const hostMessage = messages(host);
        const clientMessage = messages(client);
        const invalidMessage = messages(invalid);

        invalid.send(JSON.stringify({
            type: 'room_list_request',
            protocol: PROTOCOL_VERSION
        }));
        assert.deepEqual(await invalidMessage(), {
            type: 'room_list',
            rooms: []
        });

        host.send(JSON.stringify(createMessage({ max_players: 2 })));
        await hostMessage();
        await messageType(hostMessage, 'room_update');

        invalid.send(JSON.stringify(createMessage({
            create: false,
            room: 1,
            match_key: 'different-settings'
        })));
        assert.match(
            (await invalidMessage()).message,
            /compatibility key differs/);

        client.send(JSON.stringify(createMessage({
            create: false, room: 1
        })));
        await clientMessage();
        await messageType(hostMessage, 'room_update');
        await messageType(clientMessage, 'room_update');

        await messageType(hostMessage, 'room_started');
        await messageType(clientMessage, 'room_started');

        client.send(JSON.stringify({ type: 'room_start' }));
        assert.match((await clientMessage()).message, /Unknown message type/);

        client.send(JSON.stringify({
            type: 'input',
            frame: 0,
            player: 4,
            buttons: 0,
            stick_x: 0,
            stick_y: 0
        }));
        assert.match((await clientMessage()).message, /assigned player/);

        client.send(Buffer.from([1, 2, 3]));
        assert.match((await clientMessage()).message, /Only the host/);

        await closeSockets(invalid, client, host);
        await relay.close();
    });

test('a waiting room survives host departure and can receive a new host',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const guest = await open(url);
        const browser = await open(url);
        const replacement = await open(url);
        const hostMessage = messages(host);
        const guestMessage = messages(guest);
        const browserMessage = messages(browser);
        const replacementMessage = messages(replacement);

        host.send(JSON.stringify(createMessage()));
        await hostMessage();
        await messageType(hostMessage, 'room_update');
        guest.send(JSON.stringify(createMessage({
            create: false,
            room: 1
        })));
        await guestMessage();
        await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');

        await closeSockets(host);
        const promoted = await messageType(guestMessage, 'room_join');
        assert.deepEqual(
            [promoted.role, promoted.player, promoted.player_slots],
            ['host', 1, [1]]);
        await messageType(guestMessage, 'room_update');

        await closeSockets(guest);
        browser.send(JSON.stringify({
            type: 'room_list_request',
            protocol: PROTOCOL_VERSION
        }));
        const publicRooms = await messageType(browserMessage, 'room_list');
        assert.deepEqual(publicRooms.rooms, []);

        browser.send(JSON.stringify({
            type: 'room_info_request',
            protocol: PROTOCOL_VERSION,
            room: 1
        }));
        const dormant = await messageType(browserMessage, 'room_info');
        assert.deepEqual([dormant.room, dormant.players], [1, 0]);

        replacement.send(JSON.stringify(createMessage({
            create: false,
            room: 1
        })));
        const claimed = await replacementMessage();
        assert.deepEqual(
            [claimed.role, claimed.player, claimed.room],
            ['host', 1, 1]);

        await closeSockets(replacement, browser);
        await relay.close();
    });

test('quick match respects the requested room capacity', async () => {
    const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
    const address = await relay.ready;
    const url = 'ws://127.0.0.1:' + address.port + '/netplay';
    const fourPlayerHost = await open(url);
    const twoPlayerHost = await open(url);
    const fourMessage = messages(fourPlayerHost);
    const twoMessage = messages(twoPlayerHost);

    fourPlayerHost.send(JSON.stringify(createMessage({
        create: false,
        matchmake: true,
        max_players: 4
    })));
    assert.equal((await fourMessage()).room, 1);
    await messageType(fourMessage, 'room_update');

    twoPlayerHost.send(JSON.stringify(createMessage({
        create: false,
        matchmake: true,
        max_players: 2
    })));
    assert.equal((await twoMessage()).room, 2);

    await closeSockets(twoPlayerHost, fourPlayerHost);
    await relay.close();
});

test('rooms publish player names and hosts can rename or resize them',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const guest = await open(url);
        const hostMessage = messages(host);
        const guestMessage = messages(guest);

        host.send(JSON.stringify(createMessage({
            room_name: 'Weekend Racers',
            player_name: 'Alice',
            max_players: 3
        })));
        const joined = await messageType(hostMessage, 'room_join');
        assert.equal(joined.room_name, 'Weekend Racers');
        assert.deepEqual(joined.player_list,
            [{ player: 1, name: 'Alice' }]);
        await messageType(hostMessage, 'room_update');

        guest.send(JSON.stringify(createMessage({
            create: false,
            room: joined.room,
            player_name: 'Bob',
            max_players: undefined
        })));
        await messageType(guestMessage, 'room_join');
        const roster = await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');
        assert.deepEqual(roster.player_list, [
            { player: 1, name: 'Alice' },
            { player: 2, name: 'Bob' }
        ]);

        guest.send(JSON.stringify({
            type: 'player_settings', player_name: 'Bob Two'
        }));
        const renamed = await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');
        assert.equal(renamed.player_list[1].name, 'Bob Two');

        host.send(JSON.stringify({
            type: 'room_settings',
            room_name: 'Weekend Crew',
            hidden: false,
            max_players: 2
        }));
        const resized = await messageType(hostMessage, 'room_update');
        assert.deepEqual(
            [resized.room_name, resized.max_players],
            ['Weekend Crew', 2]);
        assert.equal(
            (await messageType(hostMessage, 'room_started')).status,
            'running');
        await messageType(guestMessage, 'room_update');
        await messageType(guestMessage, 'room_started');

        await closeSockets(guest, host);
        await relay.close();
    });

test('hidden rooms are invite-only and hosts can rename or reveal them',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const browser = await open(url);
        const hostMessage = messages(host);
        const browserMessage = messages(browser);

        host.send(JSON.stringify(createMessage({
            room_name: 'Private_Room',
            hidden: true
        })));
        const joined = await messageType(hostMessage, 'room_join');
        assert.deepEqual([joined.room_name, joined.hidden],
            ['Private_Room', true]);
        await messageType(hostMessage, 'room_update');

        browser.send(JSON.stringify({
            type: 'room_list_request', protocol: PROTOCOL_VERSION
        }));
        assert.deepEqual(
            (await messageType(browserMessage, 'room_list')).rooms, []);

        browser.send(JSON.stringify({
            type: 'room_info_request', protocol: PROTOCOL_VERSION,
            room: joined.room
        }));
        assert.equal(
            (await messageType(browserMessage, 'room_info')).room_name,
            'Private_Room');

        host.send(JSON.stringify({
            type: 'room_settings',
            room_name: 'Public_Room',
            hidden: false
        }));
        const updated = await messageType(hostMessage, 'room_update');
        assert.deepEqual([updated.room_name, updated.hidden],
            ['Public_Room', false]);

        await closeSockets(host, browser);
        await relay.close();
    });

test('a lobby can switch ROMs without prematurely starting the match',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const guest = await open(url);
        const hostMessage = messages(host);
        const guestMessage = messages(guest);

        host.send(JSON.stringify(createMessage({ max_players: 3 })));
        const joined = await messageType(hostMessage, 'room_join');
        await messageType(hostMessage, 'room_update');
        guest.send(JSON.stringify(createMessage({
            create: false, room: joined.room, max_players: undefined
        })));
        await messageType(guestMessage, 'room_join');
        await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');

        host.send(JSON.stringify({
            type: 'room_rom_change',
            game_name: 'Another Game',
            file_name: 'another.z64',
            rom_hash: 'c'.repeat(64),
            match_key: 'rom=c;build=test;config=test'
        }));
        assert.equal((await messageType(hostMessage, 'rom_change')).status,
            'lobby');
        assert.equal((await messageType(guestMessage, 'rom_change')).status,
            'lobby');

        guest.send(JSON.stringify({
            type: 'rom_ready', rom_hash: 'c'.repeat(64)
        }));
        assert.equal((await messageType(hostMessage, 'rom_ready')).player, 2);
        host.send(JSON.stringify({
            type: 'room_restart', room: joined.room,
            rom_hash: 'c'.repeat(64)
        }));
        assert.equal((await messageType(guestMessage, 'room_restart')).player,
            1);

        await closeSockets(host, guest);
        await relay.close();
    });

test('capacity is a maximum and Do Not Disturb holds joins for approval',
    async () => {
        const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
        const address = await relay.ready;
        const url = 'ws://127.0.0.1:' + address.port + '/netplay';
        const host = await open(url);
        const guest = await open(url);
        const lateGuest = await open(url);
        const hostMessage = messages(host);
        const guestMessage = messages(guest);
        const lateMessage = messages(lateGuest);

        host.send(JSON.stringify(createMessage({
            max_players: 4,
            wait_for_full: false,
            approval_required: true,
            player_name: 'Host'
        })));
        await messageType(hostMessage, 'room_join');
        await messageType(hostMessage, 'room_update');

        guest.send(JSON.stringify(createMessage({
            create: false,
            room: 1,
            wait_for_full: undefined,
            player_name: 'Guest'
        })));
        const pending = await messageType(guestMessage, 'join_pending');
        const request = await messageType(hostMessage, 'join_request');
        assert.equal(request.player_name, 'Guest');
        host.send(JSON.stringify({
            type: 'join_decision',
            request_id: pending.request_id,
            approved: false
        }));
        assert.equal((await messageType(hostMessage, 'join_resolved')).approved,
            false);
        const declined = await messageType(guestMessage, 'join_resolved');
        assert.equal(declined.approved, false);
        assert.match(declined.message, /declined/);
        assert.match((await messageType(guestMessage, 'error')).message,
            /declined/);

        guest.send(JSON.stringify(createMessage({
            create: false,
            room: 1,
            wait_for_full: undefined,
            player_name: 'Guest'
        })));
        const retryPending = await messageType(guestMessage, 'join_pending');
        await messageType(hostMessage, 'join_request');
        host.send(JSON.stringify({
            type: 'join_decision',
            request_id: retryPending.request_id,
            approved: true
        }));
        assert.equal((await messageType(hostMessage, 'join_resolved')).approved,
            true);
        assert.equal((await messageType(guestMessage, 'room_join')).player, 2);
        await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');
        assert.equal((await messageType(hostMessage, 'room_started')).players, 2);
        await messageType(guestMessage, 'room_started');

        host.send(JSON.stringify({
            type: 'room_settings',
            room_name: 'Open Game',
            hidden: false,
            max_players: 4,
            wait_for_full: false,
            approval_required: false
        }));
        await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');

        lateGuest.send(JSON.stringify(createMessage({
            create: false,
            room: 1,
            wait_for_full: undefined,
            player_name: 'Late Guest'
        })));
        assert.equal((await messageType(hostMessage, 'pause')).reason,
            'player_joining');
        assert.equal((await messageType(guestMessage, 'pause')).reason,
            'player_joining');
        assert.equal((await messageType(lateMessage, 'room_join')).player, 3);
        await messageType(hostMessage, 'room_update');
        await messageType(guestMessage, 'room_update');
        await messageType(lateMessage, 'room_update');
        assert.equal((await messageType(hostMessage, 'room_started')).players, 3);
        await messageType(guestMessage, 'room_started');
        await messageType(lateMessage, 'room_started');

        await closeSockets(lateGuest, guest, host);
        await relay.close();
    });

test('temporary ROM cache verifies content and serves only active room ROMs',
    async () => {
        const relay = createNetplayRelay({
            host: '127.0.0.1',
            port: 0,
            romCacheEnabled: true,
            maxRomBytes: 1024,
            maxRomCacheBytes: 2048
        });
        const address = await relay.ready;
        const httpUrl =
            'http://127.0.0.1:' + address.port + '/netplay/roms/';
        const wsUrl = 'ws://127.0.0.1:' + address.port + '/netplay';
        const bytes = Buffer.from('test-only-rom-bytes');
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');

        const badUpload = await fetch(httpUrl + 'b'.repeat(64), {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: bytes
        });
        assert.equal(badUpload.status, 422);

        const upload = await fetch(httpUrl + hash, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: bytes
        });
        assert.equal(upload.status, 201);
        const repeatedUpload = await fetch(httpUrl + hash, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: bytes
        });
        assert.equal(repeatedUpload.status, 201);
        assert.equal((await fetch(httpUrl + hash)).status, 404);

        const host = await open(wsUrl);
        const hostMessage = messages(host);
        host.send(JSON.stringify(createMessage({
            rom_hash: hash,
            max_players: 2
        })));
        const joined = await hostMessage();
        assert.equal(joined.rom_available, true);

        const download = await fetch(httpUrl + hash);
        assert.equal(download.status, 200);
        assert.deepEqual(
            Buffer.from(await download.arrayBuffer()), bytes);

        await closeSockets(host);
        await relay.close();
    });
