'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { gzipSync, gunzipSync } = require('node:zlib');
const { createDOM, loadScript } = require('../../tools/coverage/web-loader.cjs');
const {
    N64ServerlessHostSession: Session,
    N64ServerlessNetplayTransport: Transport,
    n64ServerlessCompress: compress,
    n64ServerlessDecompress: decompress
} = require('../dist/netplay-serverless');

const join = { type: 'room_join', protocol: 4, room: 1, match_key: 'game-v1' };
const game = { game_name: 'Canyon', rom_hash: 'a'.repeat(64), file_name: 'canyon.z64' };
const settings = { ...game, max_players: 3, input_delay: 0 };
const create = { ...join, ...settings, create: true };
const host = { peerId: 'owner' };
const guest = { peerId: 'guest' };

function replaceGlobal(t, key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => Object.defineProperty(globalThis, key, original));
}

test('payloads preserve view boundaries and reject size or encoding mismatches', async () => {
    const source = Uint8Array.of(9, 1, 2, 8);
    const view = new DataView(source.buffer, 1, 2);
    const bytes = Uint8Array.of(1, 2);
    assert.deepEqual(await compress(view), { encoding: 'identity', bytes });
    assert.deepEqual(await decompress(source.buffer), source);
    assert.deepEqual(await decompress(view, 'identity', 2), bytes);
    await assert.rejects(decompress(view, 'identity', 0), /wrong size/);
    await assert.rejects(decompress('text'), /binary/);
    await assert.rejects(decompress(view, 'deflate'), /cannot decompress/);
    assert.deepEqual(await decompress(gzipSync(bytes), 'gzip'), bytes);
    assert.deepEqual(await decompress(gzipSync(bytes), 'gzip', -1), bytes);
    await assert.rejects(decompress(gzipSync(bytes), 'gzip', 3), /wrong size/);
});

for (const feature of ['CompressionStream', 'Blob']) {
    test(`compression falls back to identity without ${feature}`, async t => {
        replaceGlobal(t, feature, undefined);
        const bytes = new Uint8Array(512);
        assert.deepEqual(await compress(bytes), { encoding: 'identity', bytes });
    });
}

test('unsupported compression sends original bytes but cannot receive gzip', async t => {
    const bytes = Uint8Array.of(15);
    const warnings = t.mock.method(console, 'warn', () => {});
    replaceGlobal(t, 'CompressionStream', class {
        constructor() { throw new Error('unsupported format'); }
    });
    assert.deepEqual(await compress(bytes), { encoding: 'identity', bytes });
    assert.match(warnings.mock.calls[0].arguments[1].message, /unsupported format/);
    replaceGlobal(t, 'Response', undefined);
    assert.deepEqual(await compress(bytes), { encoding: 'identity', bytes });
    await assert.rejects(decompress(gzipSync(bytes), 'gzip'), /cannot decompress/);
});

// Only the signaling provider is simulated. Messages cross the registered
// action callbacks; no second transport, peer connection or socket is created.
function open(t, role, { selfId = 'self', onSubscribe, ...options } = {}) {
    const sent = [], messages = [], errors = [], closes = [], opens = [];
    const statuses = [], reports = [], progress = [], offers = [], roms = [];
    const actions = {};
    let leaveListener;
    const room = {
        get onPeerLeave() { return leaveListener; },
        set onPeerLeave(listener) {
            leaveListener = listener;
            // A provider can flush buffered peer events once both listeners exist.
            onSubscribe?.(this, actions.n64ctl);
        },
        makeAction(channel) {
            actions[channel] = {
                send(data, options) { sent.push({ channel, data, ...options }); }
            };
            return actions[channel];
        },
        leave: t.mock.fn()
    };
    const provider = {
        selfId,
        joinRoom: t.mock.fn(() => room)
    };
    const socket = new Transport({
        provider, role, protocolVersion: 4, roomId: 'direct', password: 'secret',
        appId: 'unit', hostId: role === 'host' ? provider.selfId : '',
        onmessage: ({ data }) => messages.push(typeof data === 'string' ? JSON.parse(data) : data),
        onerror: ({ error }) => errors.push(error),
        onclose: event => closes.push(event), onopen: event => opens.push(event),
        onstatus: status => statuses.push(status), onsignalingstatus: report => reports.push(report),
        ontransferprogress: event => progress.push(event), onromoffer: offer => offers.push(offer),
        onrom: (bytes, metadata) => roms.push({ bytes, metadata }), ...options
    });
    socket.open();
    t.after(() => socket.close());
    return {
        socket, provider, room, sent, messages, errors, closes, opens, statuses,
        reports, progress, offers, roms, send: data => socket.send(JSON.stringify(data)),
        ctl: actions.n64ctl, state: actions.n64state, boot: actions.n64boot, rom: actions.n64rom
    };
}

test.beforeEach(t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1000 });
});

test('an uninitialized coordinator cannot publish, accept joins or send game data', t => {
    const { socket, room, messages, sent, ctl, send } = open(t, 'host');
    const session = socket.hostSession;
    assert.deepEqual(session.connectedPlayers(), []);
    assert.equal(session.nextPlayerSlot(), 0);
    session.publishRoomUpdate();
    session.publishPlayerAssignments();
    session.activateHandoff();
    session.startRoom();
    session.sendToPlayer(2, { type: 'input' });
    session.broadcastJson({ type: 'resume' });
    ctl.onMessage(join, guest);
    assert.deepEqual([messages, sent], [[], []]);
    room.onPeerJoin(guest.peerId);
    ctl.onMessage(join, guest);
    assert.match(sent.at(-1).data.message, /not ready/);
    ctl.onMessage('{', guest);
    assert.match(sent.at(-1).data.message, /Malformed/);
    ctl.onMessage({ type: 'input' }, guest);
    assert.match(sent.at(-1).data.message, /before sending/);
    session.handleHostData(null);
    assert.match(messages.pop().message, /Malformed/);
    session.forwardJson(2, { type: 'input' }, guest.peerId);
    assert.match(sent.at(-1).data.message, /not started/);
    for (const type of ['room_settings', 'player_move', 'player_settings', 'room_rom_change', 'input']) {
        send({ type });
        assert.equal(messages.pop().type, 'error', type);
    }
    socket.send(Uint8Array.of(1));
    assert.match(messages.pop().message, /before the direct match/);
    const ping = { type: 'latency_ping', id: 12, sent_at: 123 };
    const pong = { ...ping, type: 'latency_pong' };
    session.handleHostData(JSON.stringify(ping));
    ctl.onMessage(JSON.stringify(ping), guest);
    assert.deepEqual(messages, [pong]);
    assert.deepEqual(sent.at(-1), { channel: 'n64ctl', target: 'guest', data: pong });
});

test('invalid room creation does not consume the invitation or replace a valid room', t => {
    const { send, messages, socket } = open(t, 'host', { romBytes: Uint8Array.of(4, 5) });
    for (const invalid of [
        { protocol: 3 }, { create: false }, { match_key: null }, { match_key: '' },
        { game_name: ' ' }, { room_name: 1 },
        { max_players: 5 }, { input_delay: 31 }, { rom_hash: 'abc' }, { room_name: 'A'.repeat(33) },
        { player_name: '*' }, { wait_for_full: 1 }, { approval_required: 'yes' }
    ]) {
        send({ ...create, ...invalid });
        assert.match(messages.pop().message, /settings are invalid/);
        assert.deepEqual(socket.hostSession.connectedPlayers(), []);
    }
    send({ ...create, wait_for_full: true });
    assert.equal(messages[0].rom_size, 2);
    send({ ...create, game_name: 'Other' });
    assert.match(messages.pop().message, /already created/);
    assert.equal(socket.hostSession.summary().game_name, 'Canyon');
});

test('migration validates saved settings before announcing a replacement lobby', t => {
    const { socket, messages } = open(t, 'client');
    const session = new Session(socket, 4);
    for (const data of [null, {}, { ...settings, max_players: 1 }, { ...settings, max_players: 5 },
        { ...settings, input_delay: 0.5 }, { ...settings, input_delay: -1 }, { ...settings, input_delay: 31 }]) {
        assert.equal(session.adoptRoom(data, 'key'), false);
    }
    assert.equal(session.adoptRoom(settings, ''), false);
    assert.deepEqual(messages, []);
    assert.equal(session.adoptRoom({ ...settings, game_name: '' }, 'key', ' Guest '), true);
    assert.equal(messages[0].game_name, 'Direct game');
    assert.equal(messages[0].room_name, 'Direct_Room');
    assert.equal(messages[0].rom_size, 0);
    assert.deepEqual(messages[0].player_list, [{ player: 1, name: 'Guest' }]);
});

test('join validation and concurrent approvals cannot overbook the final slot', t => {
    const { room, ctl, send, sent, messages, socket } = open(t, 'host', { maxPlayers: 4 });
    send({ ...create, max_players: 4, approval_required: true });
    const other = { peerId: 'other' };
    for (const peer of [guest, other, host]) room.onPeerJoin(peer.peerId);
    for (const [invalid, reason] of [[{ protocol: 5 }, /versions/], [{ room: 2 }, /compatibility/],
        [{ match_key: 'bad' }, /compatibility/], [{ player_name: '!' }, /name/]]) {
        ctl.onMessage({ ...join, ...invalid }, guest);
        assert.match(sent.at(-1).data.message, reason);
    }
    ctl.onMessage(join, guest);
    const first = messages.at(-1).request_id;
    ctl.onMessage(join, guest);
    assert.match(sent.at(-1).data.message, /already pending/);
    ctl.onMessage(join, other);
    const second = messages.at(-1).request_id;
    ctl.onMessage(join, host);
    const cancelled = messages.at(-1).request_id;
    room.onPeerLeave(host.peerId);
    const approve = (request_id, approved = true) => send({ type: 'join_decision', request_id, approved });
    approve(null);
    assert.match(messages.at(-1).message, /invalid/);
    approve(first, 1);
    assert.match(messages.at(-1).message, /invalid/);
    approve(cancelled);
    assert.match(messages.at(-1).message, /no longer pending/);
    send({ type: 'room_settings', room_name: 'Reduced', max_players: 2 });
    approve(second);
    approve(first);
    assert.equal(sent.at(-1).target, 'guest');
    assert.match(sent.at(-1).data.message, /room is full/);
    ctl.onMessage(join, other);
    assert.match(sent.at(-1).data.message, /already joined/);
    ctl.onMessage(join, guest);
    assert.match(sent.at(-1).data.message, /room is full/);
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1, 2]);
});

test('disconnect while resolving approval leaves the slot open', t => {
    const { room, socket, ctl, send, sent } = open(t, 'host');
    send({ ...create, approval_required: true });
    room.onPeerJoin(guest.peerId);
    ctl.onMessage(join, guest);
    const { request_id } = sent.at(-1).data;
    socket.onmessage = ({ data }) => {
        if (JSON.parse(data).type === 'join_resolved') room.onPeerLeave(guest.peerId);
    };
    send({ type: 'join_decision', approved: true, request_id });
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1]);
    assert.equal(sent.at(-1).data.type, 'join_pending');
});

test('a lobby can move a guest to an empty slot but cannot orphan player one', t => {
    const { socket, room, send, messages, ctl, sent } = open(t, 'host');
    send({ ...create, wait_for_full: true });
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    const move = (player, target) => send({ type: 'player_move', player, target });
    for (const [player, target] of [[1.5, 2], [1, null], [0, 2], [4, 1], [2, 0], [2, 4], [2, 2], [3, 2]]) {
        move(player, target);
        assert.match(messages.pop().message, /slot move is invalid/);
    }
    move(1, 3);
    assert.match(messages.pop().message, /connected player/);
    move(2, 3);
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1, 3]);
    assert.equal(sent.at(-2).data.player, 3);
    send({ type: 'room_settings', room_name: 'Smaller', max_players: 2 });
    assert.match(messages.pop().message, /exclude a connected player/);
    room.onPeerLeave('guest');
    assert.deepEqual(messages.at(-1).player_slots, [1]);
});

function runningWithGuests(t) {
    const direct = open(t, 'host', { maxPlayers: 3 });
    direct.send(create);
    for (const peerId of ['guest', 'other']) {
        direct.room.onPeerJoin(peerId);
        direct.ctl.onMessage({ ...join, player_name: peerId }, { peerId });
    }
    direct.sent.length = direct.messages.length = 0;
    return direct;
}

for (const leaving of ['guest', 'other']) {
    test(`guest swap loses ${leaving} during pause without moving the survivor`, t => {
        const { socket, send, room, ctl, messages, sent } = runningWithGuests(t);
        const survivor = leaving === 'guest' ? 'other' : 'guest';
        const slot = survivor === 'guest' ? 2 : 3;
        if (leaving === 'guest') {
            const receive = socket.onmessage;
            socket.onmessage = event => {
                receive(event);
                if (messages.at(-1).type === 'pause') room.onPeerLeave(leaving);
            };
        } else {
            const transmit = ctl.send;
            ctl.send = (data, options) => {
                transmit(data, options);
                if (data.type === 'pause' && options.target === 'guest') room.onPeerLeave(leaving);
            };
        }
        send({ type: 'player_move', player: 2, target: 3 });
        assert.equal(messages.some(m => m.type === 'player_assignment'), false);
        assert.equal(sent.some(p => p.data.type === 'player_assignment'), false);
        assert.equal(messages.at(-1).type, 'room_started');
        assert.deepEqual(messages.at(-1).player_slots, [1, slot]);
        assert.deepEqual(messages.at(-1).player_list[1], { player: slot, name: survivor });
        assert.equal(sent.at(-1).target, survivor);
        assert.deepEqual(sent.at(-1).data, messages.at(-1));
        ctl.onMessage({ type: 'input', frame: 7, player: slot }, { peerId: survivor });
        assert.deepEqual(messages.at(-1), { type: 'input', frame: 7, player: slot });
    });
}

test('a replacement cannot inherit a pending host transfer and can swap as a guest', t => {
    const { socket, room, ctl, send, sent, messages } = runningWithGuests(t);
    const receive = socket.onmessage;
    socket.onmessage = event => {
        receive(event);
        if (messages.at(-1).type !== 'pause') return;
        socket.onmessage = receive;
        room.onPeerLeave('guest');
        room.onPeerJoin('new');
        ctl.onMessage({ ...join, player_name: 'New' }, { peerId: 'new' });
    };
    send({ type: 'player_move', player: 2, target: 1 });
    assert.equal(sent.some(p => p.data.type === 'host_handoff_notice'), false);
    assert.equal(socket.role, 'host');
    assert.equal(messages.at(-1).type, 'room_started');
    assert.deepEqual(messages.at(-1).player_list[1], { player: 2, name: 'New' });

    send({ type: 'player_move', player: 2, target: 3 });
    assert.deepEqual(sent.filter(p => p.data.type === 'player_assignment')
        .map(p => [p.target, p.data.player]), [['other', 2], ['new', 3]]);
    assert.deepEqual(messages.at(-1).player_list.slice(1), [
        { player: 2, name: 'other' }, { player: 3, name: 'New' }
    ]);
    ctl.onMessage({ type: 'input', frame: 8 }, { peerId: 'new' });
    assert.deepEqual(messages.at(-1), { type: 'input', frame: 8, player: 3 });
});

test('a move to an empty slot is canceled if the room shrinks during pause', t => {
    const { socket, room, send, ctl, sent, messages } = open(t, 'host', { maxPlayers: 3 });
    send(create);
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    const receive = socket.onmessage;
    socket.onmessage = event => {
        receive(event);
        if (messages.at(-1).type !== 'pause') return;
        socket.onmessage = receive;
        send({ type: 'room_settings', room_name: 'Duo', max_players: 2 });
    };
    send({ type: 'player_move', player: 2, target: 3 });
    assert.equal(sent.some(p => p.data.type === 'player_assignment'), false);
    assert.equal(messages.at(-1).type, 'room_started');
    assert.equal(messages.at(-1).max_players, 2);
    assert.deepEqual(messages.at(-1).player_slots, [1, 2]);

    send({ type: 'player_move', player: 1, target: 2 });
    assert.equal(sent.at(-1).data.type, 'host_handoff_notice');
    assert.deepEqual(sent.at(-1).data.payload.assignments.map(a => [a.peer_id, a.player]),
        [['self', 2], ['guest', 1]]);
});

test('closing the direct room mid-broadcast cancels the swap and remaining deliveries', t => {
    const { socket, send, ctl, sent, messages } = runningWithGuests(t);
    const transmit = ctl.send;
    ctl.send = (data, options) => {
        transmit(data, options);
        if (data.type === 'pause') socket.close();
    };
    send({ type: 'player_move', player: 2, target: 3 });
    assert.deepEqual(sent.map(p => [p.target, p.data.type]), [['guest', 'pause']]);
    assert.deepEqual(messages, []);
    assert.deepEqual(socket.hostSession.summary().player_list.slice(1), [
        { player: 2, name: 'guest' }, { player: 3, name: 'other' }
    ]);
});

test('losing the selected host during pause cancels the transfer without misassigning player one', t => {
    const { socket, room, send, ctl, sent } = open(t, 'host');
    send(create);
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    const events = [];
    socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        events.push(message);
        if (message.type === 'pause') room.onPeerLeave('guest');
    };
    send({ type: 'player_move', player: 1, target: 2 });
    assert.match(events.at(-1).message, /no longer connected/);
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1]);
    assert.equal(socket.role, 'host');
    assert.equal(sent.at(-1).data.type, 'pause');
});

test('a guest leaving during a slot move cannot leave an occupied slot behind', t => {
    const { socket, room, send, ctl } = open(t, 'host');
    send(create);
    room.onPeerJoin(guest.peerId);
    ctl.onMessage(join, guest);
    const events = [];
    socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        events.push(message);
        if (message.type === 'pause') room.onPeerLeave(guest.peerId);
    };
    send({ type: 'player_move', player: 2, target: 3 });
    assert.match(events.at(-1).message, /no longer connected/);
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1]);
    assert.equal(socket.hostSession.peerPlayers.has(guest.peerId), false);

    room.onPeerJoin(guest.peerId);
    ctl.onMessage(join, guest);
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1, 2]);
});

const me = { peer_id: 'self', player: 1, name: ' New Host ' };
const previous = { peer_id: host.peerId, player: 2, name: 'Owner' };
const handoff = { summary: settings, match_key: 'game-v1', assignments: [previous, me] };

test('invalid handoffs never replace the active roster', t => {
    const { socket, send } = open(t, 'host');
    send(create);
    const session = socket.hostSession;
    const original = session.summary();
    for (const data of [null, {}, { ...handoff, match_key: '' }, { ...handoff, assignments: [previous] },
        { ...handoff, summary: { max_players: 1 } }, { ...handoff, summary: { max_players: 5 } },
        ...[null, { ...previous, peer_id: '' }, { ...previous, player: 0 }, { ...previous, player: 4 },
            { ...previous, name: '!' }, { ...previous, player: 1 }, { ...previous, peer_id: 'self' }]
            .map(entry => ({ ...handoff, assignments: [entry, me] }))]) {
        assert.equal(session.adoptHandoff(data), false);
        assert.deepEqual(session.summary(), original);
    }
    assert.equal(session.adoptHandoff({ ...handoff, summary: { ...settings, game_name: '' } }), true);
    const summary = session.summary();
    assert.deepEqual(summary.player_list, [{ player: 1, name: 'New Host' }, { player: 2, name: 'Owner' }]);
    assert.equal(summary.rom_size, 0);
    assert.equal(summary.game_name, 'Direct game');
});

test('controls emitted synchronously during start flush in order after room_started', t => {
    const { socket, send, sent, room, ctl } = open(t, 'host');
    send(create);
    room.onPeerJoin('guest');
    const timeline = [];
    socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.type === 'room_started') {
            assert.equal(sent.at(-1).data.type, 'room_started');
            send({ type: 'hello' });
            ctl.onMessage({ type: 'checkpoint_ready' }, guest);
            send({ type: 'input', frame: 1 });
            timeline.push('return');
        } else if (message.type === 'checkpoint_ready') {
            timeline.push([message.player, sent.at(-1).data.type]);
        }
    };
    ctl.onMessage(join, guest);
    assert.deepEqual(timeline, ['return', [2, 'hello']]);
    assert.deepEqual(sent.slice(-2).map(packet => packet.data), [
        { type: 'hello', player: 1 }, { type: 'input', frame: 1, player: 1 }
    ]);
});

test('lobby edits reject bad settings and drop stale gameplay without losing readiness', t => {
    const { socket, room, ctl, send, sent, messages } = open(t, 'host');
    send({ ...create, wait_for_full: true });
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    const before = socket.hostSession.summary();
    for (const invalid of [{ room_name: '' }, { approval_required: 1 }, { wait_for_full: 'yes' },
        { max_players: 2.1 }, { max_players: 1 }, { max_players: 5 }]) {
        send({ type: 'room_settings', room_name: 'Room', ...invalid });
        assert.match(messages.pop().message, /settings are invalid/);
    }
    for (const invalid of [{ game_name: ' ' }, { file_name: '' }, { rom_hash: null },
        { rom_size: 0 }, { match_key: '' }]) {
        send({ ...create, type: 'room_rom_change', rom_size: 1, ...invalid });
        assert.match(messages.pop().message, /metadata is invalid/);
    }
    send({ type: 'player_settings', player_name: '*' });
    assert.match(messages.pop().message, /name is invalid/);
    ctl.onMessage({ type: 'player_settings', player_name: '*' }, guest);
    assert.match(sent.at(-1).data.message, /name is invalid/);
    assert.deepEqual(socket.hostSession.summary(), before);
    send({ type: 'player_settings', player_name: ' Pilot ' });
    ctl.onMessage({ type: 'player_settings', player_name: ' Rider ' }, guest);
    assert.deepEqual(messages.at(-1).player_list.map(p => p.name), ['Pilot', 'Rider']);
    socket.send(Uint8Array.of(1));
    assert.match(messages.pop().message, /before the direct match/);
    messages.length = sent.length = 0;
    ctl.onMessage({ type: 'input' }, guest);
    send({ type: 'pause' });
    assert.deepEqual([messages, sent], [[], []]);
    send({ type: 'unknown' });
    ctl.onMessage({ type: 'unknown' }, guest);
    assert.match(messages.pop().message, /not started/);
    assert.match(sent.pop().data.message, /not started/);
    ctl.onMessage({ type: 'rom_ready' }, guest);
    assert.deepEqual(messages.pop(), { type: 'rom_ready', player: 2 });
    send({ type: 'room_settings', room_name: 'Room', wait_for_full: false });
    assert.equal(messages.at(-1).type, 'room_started');
    send({ type: 'room_settings', room_name: 'Room', wait_for_full: true, max_players: 2 });
    assert.equal(messages.at(-1).status, 'running');
    send({ type: 'room_settings', room_name: 'Room', max_players: 3 });
    assert.deepEqual(messages.at(-2), { type: 'pause', reason: 'waiting_for_room' });
    assert.equal(messages.at(-1).status, 'lobby');
    assert.equal(sent.at(-1).data.status, 'lobby');
});

test('running-room controls enforce sender roles and route acknowledgments only to the host', t => {
    const { room, ctl, send, sent, messages } = open(t, 'host', { maxPlayers: 3 });
    send(create);
    for (const peerId of ['guest', 'other']) {
        room.onPeerJoin(peerId);
        ctl.onMessage(join, { peerId });
    }
    messages.length = sent.length = 0;
    for (const [data, reason] of [[{ type: 'unknown' }, /Unknown/], [{ type: 'input', player: 3 }, /assigned/],
        ...[[null, 1], [1, null], [-1, 0], [60001, 0], [0, -1], [0, 60001]].map(([rtt_ms, jitter_ms]) =>
            [{ type: 'quality_report', rtt_ms, jitter_ms }, /report is invalid/])]) {
        send(data);
        assert.match(messages.pop().message, reason);
        ctl.onMessage(data, guest);
        const error = sent.pop();
        assert.equal(error.target, 'guest');
        assert.match(error.data.message, reason);
    }
    for (const type of ['pause', 'resume', 'desync', 'checkpoint_confirm', 'room_restart']) {
        ctl.onMessage({ type }, guest);
        assert.match(sent.pop().data.message, /Only the host/);
    }
    for (const type of ['state_sync_ack', 'checkpoint_ready', 'checkpoint_digest']) {
        send({ type });
        assert.match(messages.pop().message, /cannot acknowledge/);
        ctl.onMessage({ type, player: 1 }, guest);
        assert.deepEqual(messages.pop(), { type, player: 2 });
    }
    assert.deepEqual([messages, sent], [[], []]);
    const sample = { type: 'input', frame: 10, input_epoch: 1, sample: 42 };
    ctl.onMessage(sample, guest);
    assert.deepEqual(messages.pop(), { ...sample, player: 2 });
    assert.deepEqual(sent, []);
    const frame = { type: 'input', frame: 11, input_epoch: 1, ports: [0, 42, 0, 0], fallback: 4 };
    send(frame);
    assert.deepEqual(sent.splice(0).map(packet => packet.data), [
        { ...frame, player: 1 }, { ...frame, player: 1 }
    ]);
    ctl.onMessage({ type: 'state_hash', frame: 11 }, guest);
    assert.deepEqual(messages.pop(), { type: 'state_hash', player: 2, frame: 11 });
    const report = { type: 'quality_report', rtt_ms: 0, jitter_ms: 60000 };
    ctl.onMessage(report, guest);
    assert.deepEqual(messages, [{ ...report, player: 2 }]);
    assert.deepEqual(sent, [{ channel: 'n64ctl', target: 'other', data: { ...report, player: 2 } }]);
});

test('factories reject invalid providers and share an imported signaling module', async () => {
    await assert.rejects(Transport.createClient({}), /No decentralized/);
    const unavailable = Promise.resolve(null);
    await assert.rejects(Transport.createClient({ provider: unavailable }), /module is invalid/);
    await assert.rejects(Transport.createHost({ provider: unavailable }), /module is invalid/);
    await assert.rejects(Transport.createClient({ provider: {} }), /module is invalid/);
    await assert.rejects(Transport.createHost({ provider: {} }), /module is invalid/);
    await assert.rejects(Transport.createHost({ provider: { joinRoom() {} } }), /module is invalid/);
    const moduleUrl = 'data:text/javascript,export const selfId="local";export function joinRoom(){}';
    const client = await Transport.createClient({ moduleUrl });
    const owner = await Transport.createHost({ moduleUrl, roomId: 'room', password: 'pass' });
    assert.equal(owner.provider, client.provider);
    assert.equal(owner.hostId, 'local');
    assert.equal(client.role, 'client');
});

test('browser invitations require secure randomness and retain all 28 credential bytes', async t => {
    const page = createDOM();
    t.after(() => page.window.close());
    loadScript(page, 'm64-webui/dist/netplay-serverless.js');
    const BrowserTransport = page.window.N64ServerlessNetplayTransport;
    const provider = { selfId: 'owner', joinRoom() {} };
    const random = t.mock.method(page.window.crypto, 'getRandomValues', bytes => bytes.fill(255));
    const socket = await BrowserTransport.createHost({ provider });
    assert.deepEqual(random.mock.calls.map(call => call.arguments[0].length), [12, 16]);
    const url = new URL(socket.invitationUrl(page.window.location));
    assert.deepEqual(Transport.parseInvite(url), {
        roomId: Buffer.alloc(12, 255).toString('base64url'),
        password: Buffer.alloc(16, 255).toString('base64url'), hostId: ''
    });
    Object.defineProperty(page.window, 'crypto', { value: undefined });
    await assert.rejects(BrowserTransport.createHost({ provider }), /HTTPS/);
});

test('a compact link cannot open when the browser lacks base64 decoding', t => {
    const payload = Buffer.alloc(29, 1).toString('base64url');
    replaceGlobal(t, 'atob', undefined);
    assert.equal(Transport.parseInvite({ hash: '#/invite/' + payload }), null);
});

test('direct invitations reject invalid lengths, characters and unknown versions', () => {
    assert.equal(Transport.parseInvite(null), null);
    assert.equal(Transport.parseInvite({ hash: '#/invite/' + 'A'.repeat(39) }), null);
    const roomId = 'Room_1-A'.repeat(2);
    const password = 'Key_2-Ab'.repeat(3);
    const hostId = 'Host_3-C';
    const hash = `#netplay=direct&room=${roomId}&key=${password}&host=${hostId}`;
    for (const [field, value] of [['room', roomId], ['key', password], ['host', hostId]]) {
        for (const fragment of [
            hash.replace(`&${field}=${value}`, ''),
            hash.replace(value, value.slice(0, -1) + '!'),
            hash.replace(value, value.slice(0, -1))
        ]) {
            assert.equal(Transport.parseInvite({ hash: fragment }), null, fragment);
        }
    }
    assert.equal(Transport.parseInvite({ hash: hash.replace(hostId, 'a'.repeat(257)) }), null);
    assert.deepEqual(Transport.parseInvite({ hash }), { roomId, password, hostId });
    for (const options of [{}, { roomId: '!' }, { roomId: 'A' }, { roomId, password }]) {
        const socket = new Transport(options);
        assert.throws(() => socket.invitationUrl({ href: 'https://game.test/' }), /credentials/);
    }
});

test('host discovery opens once, reports relay states and stops polling after connection', async t => {
    const urls = ['wss://one.test', 'wss://two.test'];
    const { socket, room, provider, reports, statuses, opens } = open(t, 'host', { signalingRelays: urls });
    socket.open();
    assert.equal(provider.joinRoom.mock.callCount(), 1);
    assert.deepEqual(provider.joinRoom.mock.calls[0].arguments.slice(0, 2), [
        { appId: 'unit', password: 'secret', relayConfig: { urls, redundancy: 2 } }, 'direct'
    ]);
    await Promise.resolve();
    assert.deepEqual(opens, [{ type: 'open' }]);
    provider.getRelaySockets = () => { throw new Error('diagnostics unavailable'); };
    t.mock.timers.tick(2000);
    assert.match(statuses.at(-1), /initializing/);
    provider.getRelaySockets = () => ({ unavailable: null });
    assert.equal(socket.emitSignalingStatus().relays_open, 0);
    provider.getRelaySockets = () => null;
    t.mock.timers.tick(14000);
    assert.match(statuses.at(-1), /No signaling relays connected after 16 seconds/);
    provider.getRelaySockets = () => ({
        a: { readyState: 0 }, b: { readyState: 1 }, c: { readyState: 2 }, d: { readyState: 3 }
    });
    t.mock.timers.tick(2000);
    assert.deepEqual(reports.at(-1), {
        role: 'host', stage: 'signaling', elapsed_ms: 18000, online: true,
        relays_total: 4, relays_open: 1, relays_connecting: 1, relays_closed: 2, peers_connected: 0
    });
    assert.match(statuses.at(-1), /1\/4 signaling relays connected/);
    room.onPeerJoin('guest');
    t.mock.timers.tick(6000);
    assert.equal(reports.at(-1).stage, 'peer_connected');
    assert.equal(reports.at(-1).peers_connected, 1);
});

test('client diagnostics distinguish offline, unreachable relays, missing host and join failure', t => {
    const browser = { onLine: false };
    replaceGlobal(t, 'navigator', browser);
    const { socket, provider, statuses, reports, errors } = open(t, 'client');
    assert.throws(() => socket.send('{}'), /not open/);
    assert.equal(socket.requestRom(), false);
    assert.match(statuses[0], /offline/);
    browser.onLine = true;
    t.mock.timers.tick(2000);
    assert.match(statuses.at(-1), /Looking for the host; signaling relays initializing/);
    t.mock.timers.tick(14000);
    assert.match(statuses.at(-1), /firewall, VPN/);
    provider.getRelaySockets = () => ({ relay: { readyState: 1 } });
    t.mock.timers.tick(2000);
    assert.match(statuses.at(-1), /Still looking.*1\/1/);
    t.mock.timers.tick(28000);
    assert.match(statuses.at(-1), /Host not found after 46 seconds/);
    const handlers = provider.joinRoom.mock.calls[0].arguments[2];
    handlers.onJoinError({ error: 'connection lost' });
    handlers.onJoinError();
    assert.deepEqual(errors.map(error => error.message), [
        'connection lost', 'Could not establish the direct WebRTC connection.'
    ]);
    socket.close();
    t.mock.timers.tick(2000);
    assert.equal(reports.at(-1).stage, 'webrtc_failed');
});

for (const mode of ['host', 'pinned', 'discovery']) {
    test(`closing during ${mode} setup cancels open and ignores late peer joins`, async t => {
        const role = mode === 'host' ? 'host' : 'client';
        const { socket, room, provider, boot, opens, reports, sent } = open(t, role,
            mode === 'pinned' ? { hostId: 'owner' } : {});
        if (mode !== 'host') room.onPeerJoin('owner');
        if (mode === 'discovery') boot.onMessage({ type: 'host_hello' }, host);
        socket.close();
        socket.close();
        socket.open();
        room.onPeerJoin('late');
        socket.updateSignalingFeedback();
        await Promise.resolve();
        t.mock.timers.tick(5000);
        assert.equal(room.leave.mock.callCount(), 1);
        assert.equal(provider.joinRoom.mock.callCount(), 1);
        assert.equal(socket.readyState, 3);
        assert.equal(reports.at(-1).stage, 'closed');
        assert.deepEqual([opens, sent], [[], []]);
        await assert.rejects(socket.sendAction(boot, {}), /closed/);
    });
}

test('a guest that joins and leaves during subscription does not consume the only slot', t => {
    const { room, ctl, send, sent, messages, errors } = open(t, 'host', {
        onSubscribe(room, control) {
            room.onPeerJoin('early');
            control.onMessage(join, { peerId: 'early' });
            room.onPeerLeave('early');
        }
    });
    assert.deepEqual(sent, [{ channel: 'n64boot', target: 'early', data: { type: 'host_hello' } }]);
    assert.deepEqual(messages, []);
    send({ ...create, max_players: 2 });
    room.onPeerJoin(guest.peerId);
    ctl.onMessage(join, guest);
    assert.equal(sent.at(-1).target, guest.peerId);
    assert.equal(sent.at(-1).data.type, 'room_started');
    assert.deepEqual(messages.at(-1).player_slots, [1, 2]);
    assert.deepEqual(errors, []);
});

test('host discovery limits capacity, ignores duplicate or foreign requests and releases slots', async t => {
    const { socket, room, sent, boot, statuses } = open(t, 'host');
    assert.equal(socket.requestRom(), false);
    room.onPeerJoin('guest');
    room.onPeerJoin('guest');
    room.onPeerJoin('extra');
    boot.onMessage({ type: 'request_offer' }, { peerId: 'extra' });
    boot.onMessage({ type: 'request_rom' }, guest);
    await socket.sendRom('extra');
    assert.deepEqual(sent, [
        { channel: 'n64boot', target: 'guest', data: { type: 'host_hello' } },
        { channel: 'n64boot', target: 'extra', data: { type: 'rejected', message: 'The direct room is full.' } }
    ]);
    socket.updateRom(game, Uint8Array.of(1, 2));
    boot.onMessage({ type: 'host_handoff_ready' }, guest);
    boot.onMessage({ type: 'unknown' }, guest);
    boot.onMessage({ type: 'who_is_host' }, guest);
    boot.onMessage({ type: 'request_offer' }, guest);
    assert.deepEqual(sent.slice(-3).map(packet => packet.data.type), ['host_hello', 'rom_offer', 'rom_offer']);
    assert.deepEqual(sent.at(-1).data, { type: 'rom_offer', ...game, protocol: 4, rom_size: 2 });
    room.onPeerLeave('extra');
    assert.match(statuses.at(-1), /preparing/);
    room.onPeerLeave('guest');
    assert.match(statuses.at(-1), /guest disconnected/);
    socket.sendJsonToPeer('guest', { type: 'hello' });
    room.onPeerJoin('extra');
    assert.deepEqual(sent.slice(5).map(packet => [packet.target, packet.data.type]),
        [['extra', 'host_hello'], ['extra', 'rom_offer']]);
});

test('a pinned client ignores unsolicited peers, reports rejection and requests only its host ROM', async t => {
    const { socket, boot, room, sent, errors, opens, offers } = open(t, 'client', { hostId: 'owner' });
    room.onPeerJoin('guest');
    room.onPeerLeave('guest');
    assert.equal(socket.readyState, 0);
    room.onPeerJoin('owner');
    await Promise.resolve();
    assert.deepEqual(opens, [{ type: 'open' }]);
    socket.electDirectHost();
    assert.equal(socket.hostId, 'owner');
    assert.throws(() => socket.send('bad json'), /invalid JSON/);
    assert.throws(() => socket.send(Uint8Array.of(1)), /Only the direct host/);
    for (const data of [null, 'invalid', { type: 'unknown' }]) boot.onMessage(data, host);
    const offer = { type: 'rom_offer', ...game };
    boot.onMessage(offer);
    boot.onMessage(offer, guest);
    boot.onMessage({ type: 'host_hello', migrated: true }, guest);
    assert.deepEqual([sent, offers], [[], []]);
    boot.onMessage(offer, host);
    assert.deepEqual(offers, [offer]);
    assert.equal(socket.requestRom(), true);
    await socket.sendRom(host.peerId);
    assert.deepEqual(sent, [
        { channel: 'n64boot', target: 'owner', data: { type: 'capabilities', gzip: true } },
        { channel: 'n64boot', target: 'owner', data: { type: 'request_rom' } }
    ]);
    boot.onMessage({ type: 'rejected', message: 'full' }, host);
    boot.onMessage({ type: 'rejected' }, host);
    assert.deepEqual(errors.map(error => error.message), ['full', 'The host rejected this direct invitation.']);
});

function client(t, options) {
    const fixture = open(t, 'client', options);
    fixture.room.onPeerJoin('owner');
    fixture.boot.onMessage({ type: 'host_hello' }, host);
    return fixture;
}

test('loss before joining pauses immediately and fails closed after the election delay', t => {
    const { room, socket, messages, reports, closes } = client(t);
    room.onPeerLeave('owner');
    assert.deepEqual(messages, [{ type: 'pause', player: 1, reason: 'host_disconnected' }]);
    t.mock.timers.tick(99);
    assert.deepEqual(closes, []);
    t.mock.timers.tick(1);
    assert.deepEqual(closes, [{ type: 'close', reason: 'host_disconnected' }]);
    assert.equal(reports.at(-1).stage, 'host_disconnected');
    assert.equal(socket.readyState, 3);
    socket.beginHostMigration();
    socket.electDirectHost();
    assert.equal(room.leave.mock.callCount(), 1);
});

test('migration restarts its deadline on another loss and closes only if the replacement stays silent', t => {
    const { room, socket, send, ctl, closes } = client(t);
    send(join);
    ctl.onMessage({ type: 'room_join', ...settings }, host);
    room.onPeerJoin('alpha');
    room.onPeerJoin('beta');
    room.onPeerLeave('owner');
    t.mock.timers.tick(100);
    assert.equal(socket.hostId, 'alpha');
    t.mock.timers.tick(5000);
    room.onPeerLeave('alpha');
    t.mock.timers.tick(100);
    assert.equal(socket.hostId, 'beta');
    t.mock.timers.tick(9999);
    assert.deepEqual(closes, []);
    t.mock.timers.tick(1);
    assert.deepEqual(closes, [{ type: 'close', reason: 'host_disconnected' }]);
});

test('election ignores a malformed signaling identity instead of waiting for a non-peer', t => {
    const { room, send, ctl, boot, sent, closes } = client(t, { selfId: 7 });
    send(join);
    ctl.onMessage({ type: 'room_join', ...settings }, host);
    room.onPeerJoin(guest.peerId);
    room.onPeerLeave(host.peerId);
    t.mock.timers.tick(100);
    boot.onMessage({ type: 'host_hello', migrated: true }, guest);
    assert.deepEqual(sent.at(-1), { channel: 'n64ctl', target: guest.peerId, data: join });
    t.mock.timers.tick(10000);
    assert.deepEqual(closes, []);
});

test('a delayed handoff commit supersedes the pending election timeout', t => {
    const { socket, room, send, ctl, boot, messages, closes } = client(t);
    send(join);
    socket.updateRom(game, Uint8Array.of(1));
    ctl.onMessage({ type: 'room_started', ...settings }, host);
    room.onPeerJoin(guest.peerId);
    const assignments = [previous, me, { peer_id: guest.peerId, player: 3, name: 'Guest' }];
    boot.onMessage({ type: 'host_handoff_notice', new_host: 'self', payload: { ...handoff, assignments } }, host);
    room.onPeerLeave(host.peerId);
    t.mock.timers.tick(100);
    assert.equal(socket.hostId, guest.peerId);
    boot.onMessage({ type: 'host_handoff_commit', new_host: 'self' }, host);
    t.mock.timers.tick(10000);
    assert.deepEqual(closes, []);
    assert.equal(socket.role, 'host');
    send({ type: 'latency_ping', id: 23, sent_at: 120 });
    assert.deepEqual(messages.at(-1), { type: 'latency_pong', id: 23, sent_at: 120 });
});

test('the elected host gets capabilities and a rejoin with the latest ROM key, not stale controls', async t => {
    const { room, socket, send, ctl, boot, sent, closes, opens, reports } = client(t);
    await Promise.resolve();
    assert.deepEqual(opens, [{ type: 'open' }]);
    send(join);
    ctl.onMessage({ ...settings, type: 'rom_change', match_key: 'game-v2' }, host);
    room.onPeerJoin('alpha');
    room.onPeerLeave('owner');
    t.mock.timers.tick(100);
    ctl.onMessage({ type: 'rom_change', match_key: 'stale' }, host);
    boot.onMessage({ type: 'host_hello', migrated: true }, host);
    boot.onMessage({ type: 'host_hello', migrated: true }, { peerId: 'alpha' });
    assert.deepEqual(sent, [
        { channel: 'n64ctl', target: 'owner', data: join },
        { channel: 'n64boot', target: 'alpha', data: { type: 'capabilities', gzip: true } },
        { channel: 'n64ctl', target: 'alpha', data: { ...join, match_key: 'game-v2' } }
    ]);
    t.mock.timers.tick(11000);
    assert.deepEqual(closes, []);
    assert.equal(reports.at(-1).stage, 'host_migrated');
    assert.equal(socket.readyState, 1);
});

test('an early migrated hello cancels election, whereas closing cancels pending migration', t => {
    const { room, socket, boot, closes, sent } = client(t);
    room.onPeerLeave('owner');
    room.onPeerJoin('guest');
    boot.onMessage({ type: 'host_hello', migrated: true }, guest);
    t.mock.timers.tick(100);
    assert.deepEqual(sent.map(packet => [packet.target, packet.data.type]), [['guest', 'capabilities']]);
    room.onPeerLeave('guest');
    socket.close();
    t.mock.timers.tick(100);
    assert.deepEqual(closes, []);
    assert.equal(socket.readyState, 3);
});

test('reconnecting to the same host during election prevents a stale promotion or disconnect', async t => {
    const { socket, room, boot, send, opens, closes, sent } = client(t);
    await Promise.resolve();
    room.onPeerLeave('owner');
    t.mock.timers.tick(50);
    room.onPeerJoin('owner');
    boot.onMessage({ type: 'host_hello' }, host);
    await Promise.resolve();
    t.mock.timers.tick(11000);
    send(join);
    assert.equal(socket.role, 'client');
    assert.deepEqual(opens, [{ type: 'open' }, { type: 'open' }]);
    assert.deepEqual(closes, []);
    assert.deepEqual(sent.at(-1), { channel: 'n64ctl', target: 'owner', data: join });
});

test('clients without a signaling identity cannot take over the room', t => {
    const { socket, room, errors, reports } = client(t, { onclose: null, selfId: '' });
    assert.equal(new Session(socket, 4).adoptHandoff(handoff), false);
    room.onPeerLeave('owner');
    t.mock.timers.tick(100);
    assert.equal(socket.readyState, 3);
    assert.equal(reports.at(-1).stage, 'host_disconnected');
    assert.deepEqual(errors, []);
});

test('a client joining during migration can negotiate without a previous join request', t => {
    const { socket, room, boot, sent, reports } = open(t, 'client');
    room.onPeerJoin('guest');
    boot.onMessage({ type: 'host_hello', migrated: true }, guest);
    assert.equal(socket.hostId, 'guest');
    assert.equal(reports.at(-1).stage, 'host_migrated');
    assert.deepEqual(sent, [{ channel: 'n64boot', target: 'guest', data: { type: 'capabilities', gzip: true } }]);
});

for (const missing of ['summary', 'offer', 'ROM', 'valid delay']) {
    test(`self-election cannot resume without ${missing}`, t => {
        const { socket, room, send, ctl, closes, boot } = client(t);
        send(join);
        if (missing !== 'offer') boot.onMessage({ type: 'rom_offer', ...game }, host);
        if (missing !== 'summary') ctl.onMessage({
            ...settings, type: 'room_update', input_delay: missing === 'valid delay' ? 31 : 1
        }, host);
        if (missing === 'valid delay') socket.updateRom(game, Uint8Array.of(4));
        room.onPeerLeave('owner');
        t.mock.timers.tick(100);
        assert.deepEqual(closes, [{ type: 'close', reason: 'host_disconnected' }]);
        assert.equal(socket.readyState, 3);
    });
}

test('self-election advertises migration and admits the surviving peer to the restored lobby', t => {
    const { socket, room, send, ctl, sent, messages } = client(t);
    send(join);
    socket.updateRom(game, Uint8Array.of(9));
    ctl.onMessage({ type: 'room_started', ...settings, room_name: 'Lobby' }, host);
    room.onPeerJoin('zulu');
    room.onPeerLeave('owner');
    t.mock.timers.tick(100);
    assert.equal(socket.role, 'host');
    assert.equal(messages.at(-1).role, 'host');
    assert.equal(messages.at(-1).room_name, 'Lobby');
    assert.equal(messages.at(-1).rom_size, 1);
    assert.deepEqual(sent.at(-1), {
        channel: 'n64boot', target: 'zulu', data: { type: 'host_hello', migrated: true }
    });
    ctl.onMessage(join, { peerId: 'zulu' });
    assert.equal(messages.at(-1).type, 'room_started');
    assert.deepEqual(messages.at(-1).player_slots, [1, 2]);
});

test('unavailable actions and signaling errors preserve the original cause', async t => {
    const log = t.mock.method(console, 'error', () => {});
    replaceGlobal(t, 'navigator', undefined);
    const socket = new Transport({ role: 'client' });
    assert.equal(socket.signalingSnapshot().online, true);
    await assert.rejects(socket.sendAction(null, {}), /action is unavailable/);
    const action = { send: t.mock.fn() };
    await socket.sendAction(action, { type: 'who_is_host' });
    await socket.sendAction(action, { type: 'host_hello' }, null);
    assert.deepEqual(action.send.mock.calls.map(call => call.arguments), [
        [{ type: 'who_is_host' }, {}], [{ type: 'host_hello' }, {}]
    ]);
    socket.emitError(null);
    assert.match(log.mock.calls[0].arguments[0].message, /WebRTC transport error/);
    assert.equal(socket.signalingSnapshot('idle').elapsed_ms, 0);
    socket.close();
});

test('handoff requires readiness from the selected player before broadcasting commit', async t => {
    const { socket, room, send, ctl, boot, sent, errors } = open(t, 'host', { maxPlayers: 3 });
    send(create);
    for (const peerId of ['guest', 'other']) {
        room.onPeerJoin(peerId);
        ctl.onMessage(join, { peerId });
    }
    socket.beginHostMigration();
    socket.electDirectHost();
    assert.equal(socket.role, 'host');
    socket.beginHostHandoff('absent', handoff);
    assert.match(errors.pop().message, /not connected/);
    send({ type: 'player_move', player: 2, target: 1 });
    const notice = sent.at(-1);
    assert.deepEqual(notice.target, ['guest', 'other']);
    assert.equal(notice.data.type, 'host_handoff_notice');
    assert.equal(notice.data.new_host, 'guest');
    assert.deepEqual(notice.data.payload.assignments.map(a => [a.peer_id, a.player]),
        [['self', 2], ['guest', 1], ['other', 3]]);
    socket.beginHostHandoff('other', handoff);
    assert.match(errors.pop().message, /not connected/);
    boot.onMessage({ type: 'host_handoff_ready' }, { peerId: 'other' });
    assert.equal(sent.at(-1), notice);
    boot.onMessage({ type: 'host_handoff_ready' }, guest);
    await nextTurn();
    assert.deepEqual(sent.slice(-2), [
        { channel: 'n64boot', target: ['guest', 'other'], data: { type: 'host_handoff_commit', new_host: 'guest' } },
        { channel: 'n64boot', target: 'guest', data: { type: 'capabilities', gzip: true } }
    ]);
    await socket.commitHostHandoff();
    send({ type: 'input', frame: 7 });
    assert.equal(sent.at(-1).target, 'guest');
    assert.equal(socket.role, 'client');
    assert.equal(socket.hostSession, null);
});

test('failed notice and commit release a single-peer handoff for retry', async t => {
    const { socket, room, boot, errors, sent } = open(t, 'host');
    room.onPeerJoin('guest');
    const failure = new Error('disconnected');
    const reject = () => Promise.reject(failure);
    const sender = t.mock.method(boot, 'send');
    sender.mock.mockImplementationOnce(reject);
    socket.beginHostHandoff('guest', handoff);
    await nextTurn();
    assert.equal(errors.pop(), failure);
    socket.beginHostHandoff('guest', handoff);
    assert.equal(sent.at(-1).target, 'guest');
    sender.mock.mockImplementationOnce(reject);
    await socket.commitHostHandoff();
    assert.equal(errors.pop(), failure);
    assert.equal(socket.role, 'host');
    socket.beginHostHandoff('guest', handoff);
    sender.mock.mockImplementationOnce(reject, sender.mock.callCount() + 1);
    await socket.commitHostHandoff();
    await nextTurn();
    assert.equal(errors.pop(), failure);
    assert.equal(socket.role, 'client');
});

function transfer(boot, new_host, payload = handoff) {
    boot.onMessage({ type: 'host_handoff_notice', new_host, payload }, host);
    boot.onMessage({ type: 'host_handoff_commit', new_host }, host);
}

test('a follower requires a matching notice, sender and successor to change hosts', t => {
    const { socket, boot, sent, reports, ctl, messages, errors } = client(t);
    socket.beginHostHandoff('owner', handoff);
    assert.match(errors.pop().message, /not connected/);
    assert.equal(socket.hostId, 'owner');
    const notice = { type: 'host_handoff_notice', new_host: 'guest', payload: handoff };
    const commit = { type: 'host_handoff_commit', new_host: 'guest' };
    boot.onMessage(commit, host);
    boot.onMessage(notice, guest);
    boot.onMessage({ ...notice, new_host: '' }, host);
    boot.onMessage(notice, host);
    boot.onMessage(commit, guest);
    boot.onMessage({ ...commit, new_host: 'stranger' }, host);
    assert.equal(socket.hostId, 'owner');
    assert.deepEqual(sent, []);
    boot.onMessage(commit, host);
    assert.equal(reports.at(-1).stage, 'host_migrated');
    assert.equal(sent.at(-1).target, 'guest');
    ctl.onMessage({ type: 'pause' }, host);
    ctl.onMessage('{"type":"resume"}', guest);
    assert.deepEqual(messages, [{ type: 'resume' }]);
});

test('new host waits for commit and grace period before publishing assignments and starting', t => {
    const { socket, boot, sent, reports, messages } = client(t);
    socket.updateRom(game, Uint8Array.of(1, 2));
    transfer(boot, 'self', { ...handoff, summary: { ...settings, room_name: 'Transferred' } });
    t.mock.timers.tick(99);
    assert.deepEqual(sent, [{ channel: 'n64boot', target: 'owner', data: { type: 'host_handoff_ready' } }]);
    assert.equal(reports.at(-1).stage, 'host_migrated');
    assert.deepEqual(messages, []);
    t.mock.timers.tick(1);
    assert.deepEqual(messages.map(m => m.type), ['player_assignment', 'room_update', 'room_started']);
    assert.equal(messages[0].role, 'host');
    assert.equal(messages[1].room_name, 'Transferred');
    assert.equal(messages[2].rom_size, 2);
    assert.deepEqual(sent[1], { channel: 'n64ctl', target: 'owner',
        data: { type: 'player_assignment', player: 2, room: 1, role: 'client' } });
});

test('a second transfer before activation prevents stale host assignments', async t => {
    const { socket, boot, messages, sent } = client(t);
    socket.updateRom(game, Uint8Array.of(1));
    transfer(boot, 'self', { ...handoff, summary: { ...settings, rom_size: 1 } });
    socket.beginHostHandoff('owner', { ...handoff, assignments: [
        { ...previous, player: 1 }, { ...me, player: 2 }
    ] });
    await socket.commitHostHandoff();
    t.mock.timers.tick(100);
    assert.equal(socket.role, 'client');
    assert.deepEqual(messages, []);
    assert.equal(sent.at(-1).data.type, 'capabilities');
});

test('handoff without a ROM or with an invalid assignment reports an error without starting', t => {
    const { socket, boot, errors, messages } = client(t);
    transfer(boot, 'self');
    assert.match(errors.pop().message, /without the ROM/);
    boot.onMessage({ type: 'rom_offer', ...game }, host);
    transfer(boot, 'self');
    assert.match(errors.pop().message, /without the ROM/);
    socket.updateRom(game, Uint8Array.of(1));
    transfer(boot, 'self', { ...handoff, assignments: [previous] });
    t.mock.timers.tick(100);
    assert.match(errors.pop().message, /handoff data was invalid/);
    assert.deepEqual(messages, []);
});

test('ROM transfers negotiate gzip, reuse the compressed payload and invalidate it on change', async t => {
    const { socket, room, boot, sent, progress, statuses } = open(t, 'host');
    const bytes = new Uint8Array(512).fill(42);
    socket.updateRom(game, bytes);
    room.onPeerJoin('guest');
    boot.onMessage({ type: 'capabilities', gzip: true }, guest);
    await socket.sendRom('guest');
    await socket.sendRom('guest');
    const packet = sent.at(-1);
    assert.deepEqual(packet.metadata, { ...game, encoding: 'gzip', uncompressed_size: 512 });
    assert.deepEqual(new Uint8Array(gunzipSync(packet.data)), bytes);
    assert.equal(statuses.filter(status => status.startsWith('Compressing')).length, 1);
    packet.onProgress(0.25);
    packet.onProgress(1, guest);
    assert.deepEqual(progress, [0.25, 1].map(value => ({
        kind: 'rom', direction: 'send', peerId: 'guest', progress: value, metadata: packet.metadata
    })));
    const next = Uint8Array.of(4, 5, 6);
    socket.updateRom({ rom_hash: 'b'.repeat(64) }, next);
    await socket.sendRom('guest');
    assert.deepEqual(sent.at(-1).data, next);
    assert.equal(sent.at(-1).metadata.rom_hash, 'b'.repeat(64));
    assert.equal(sent.at(-1).metadata.encoding, 'identity');
    boot.onMessage({ type: 'capabilities', gzip: false }, guest);
    boot.onMessage({ type: 'request_rom' }, guest);
    await nextTurn();
    assert.equal(sent.at(-1).channel, 'n64rom');
    assert.equal(sent.at(-1).target, 'guest');
    assert.deepEqual(sent.at(-1).data, next);
});

test('ROM reception validates size and sender, and reports download progress independently of state', async t => {
    const { rom, state, roms, progress, errors } = client(t);
    const metadata = { encoding: 'identity', uncompressed_size: 2 };
    const context = { ...host, metadata };
    const data = Uint8Array.of(7, 8);
    rom.onReceiveProgress(0.1);
    state.onReceiveProgress(0.2);
    assert.deepEqual(progress.splice(0), [
        { kind: 'rom', direction: 'receive', progress: 0.1, peerId: undefined, metadata: undefined },
        { kind: 'state', direction: 'receive', progress: 0.2, peerId: undefined, metadata: undefined }
    ]);
    rom.onReceiveProgress(0.3, context);
    state.onReceiveProgress(0.6, context);
    assert.deepEqual(progress, [
        { ...context, kind: 'rom', direction: 'receive', progress: 0.3 },
        { ...context, kind: 'state', direction: 'receive', progress: 0.6 }
    ]);
    rom.onMessage(data, guest);
    rom.onMessage(Uint8Array.of(1), context);
    await nextTurn();
    assert.deepEqual(roms, []);
    assert.match(errors.pop().message, /wrong size/);
    rom.onMessage(data, context);
    await nextTurn();
    assert.deepEqual(roms, [{ bytes: data, metadata }]);
});

test('a pinned client can cache an offered ROM without progress or message listeners', async t => {
    const { socket, room, boot, ctl, state, rom, sent, errors } = open(t, 'client', {
        hostId: 'owner', onopen: null, onmessage: null, ontransferprogress: null,
        onromoffer: null, onrom: null, onstatus: null
    });
    room.onPeerJoin('owner');
    boot.onMessage({ type: 'rom_offer', ...game }, host);
    ctl.onMessage({ type: 'rom_change', match_key: 'v2' }, host);
    ctl.onMessage(null, host);
    rom.onReceiveProgress(1, host);
    state.onReceiveProgress(1, host);
    rom.onMessage(Uint8Array.of(5), host);
    state.onMessage(Uint8Array.of(9), host);
    await socket.binaryReceiveQueue;
    assert.deepEqual(socket.romBytes, Uint8Array.of(5));
    assert.equal(socket.romOffer.rom_hash, game.rom_hash);
    assert.equal(socket.romOffer.match_key, 'v2');
    assert.equal(socket.romOffer.rom_size, 1);
    assert.equal(sent.at(-1).data.type, 'capabilities');
    assert.deepEqual(errors, []);
});

test('a compact invitation can accept an offer without an open listener', async t => {
    const { socket, boot, offers } = client(t, { onopen: null });
    await Promise.resolve();
    boot.onMessage({ type: 'rom_offer', ...game }, host);
    assert.equal(socket.readyState, 1);
    assert.deepEqual(offers, [{ type: 'rom_offer', ...game }]);
});

test('state receive queue keeps gzip before later views, recovers after rejection and drops stale senders', async t => {
    const { socket, messages, errors, state } = client(t);
    state.onMessage(Uint8Array.of(9), guest);
    state.onMessage(new Uint8Array(gzipSync(Uint8Array.of(1, 2))),
        { ...host, metadata: { encoding: 'gzip', uncompressed_size: 2 } });
    state.onMessage('not binary', host);
    state.onMessage(Uint8Array.of(9, 3, 4, 9).subarray(1, 3), host);
    state.onMessage(Uint8Array.of(5), host);
    await socket.binaryReceiveQueue;
    assert.match(errors.pop().message, /binary/);
    assert.deepEqual(messages.map(buffer => [...new Uint8Array(buffer)]), [[1, 2], [3, 4], [5]]);
});

test('binary state splits recipients by negotiated encoding and reports both kinds of progress', async t => {
    const { socket, send, room, ctl, boot, sent, progress } = open(t, 'host', { maxPlayers: 4 });
    send({ ...create, max_players: 4 });
    socket.sendBinaryToPeers(Uint8Array.of(8), []);
    for (const peerId of ['a', 'b', 'c']) {
        room.onPeerJoin(peerId);
        ctl.onMessage(join, { peerId });
    }
    boot.onMessage({ type: 'capabilities', gzip: true }, { peerId: 'a' });
    const data = new Uint8Array(512).fill(6);
    socket.send(data);
    await socket.binarySendQueue;
    boot.onMessage({ type: 'capabilities', gzip: true }, { peerId: 'b' });
    socket.send(data);
    await socket.binarySendQueue;
    const packets = sent.filter(p => p.channel === 'n64state');
    assert.deepEqual(packets.map(p => p.target), ['a', ['b', 'c'], ['a', 'b'], 'c']);
    for (const [i, encoding] of ['gzip', 'identity', 'gzip', 'identity'].entries()) {
        const packet = packets[i];
        assert.deepEqual(packet.metadata, { encoding, uncompressed_size: data.length });
        assert.deepEqual(encoding === 'gzip' ? new Uint8Array(gunzipSync(packet.data)) : packet.data, data);
    }
    packets[0].onProgress(0.1);
    packets[1].onProgress(0.1);
    assert.deepEqual(progress.splice(0).map(p => p.peerId), [undefined, undefined]);
    packets[0].onProgress(0.2, { peerId: 'a' });
    packets[1].onProgress(0.8, { peerId: 'b' });
    assert.deepEqual(progress, [
        { kind: 'state', direction: 'send', progress: 0.2, peerId: 'a', metadata: packets[0].metadata },
        { kind: 'state', direction: 'send', progress: 0.8, peerId: 'b', metadata: packets[1].metadata }
    ]);
});

test('host ignores incoming binary actions and handles optional progress callbacks on either encoding', async t => {
    const { socket, room, boot, state, rom, sent, messages, errors } = open(t, 'host', {
        onopen: null, ontransferprogress: null, romOffer: game, romBytes: Uint8Array.of(3)
    });
    room.onPeerJoin('guest');
    state.onMessage(Uint8Array.of(1));
    rom.onMessage(Uint8Array.of(2));
    await socket.sendRom('guest');
    sent.at(-1).onProgress(1);
    socket.sendBinaryToPeers(Uint8Array.of(2), ['guest']);
    await socket.binarySendQueue;
    sent.at(-1).onProgress(1);
    boot.onMessage({ type: 'capabilities', gzip: true }, guest);
    socket.sendBinaryToPeers(new Uint8Array(512), ['guest']);
    await socket.binarySendQueue;
    sent.at(-1).onProgress(1);
    assert.deepEqual(sent.slice(2).map(packet => [packet.channel, packet.metadata.encoding]),
        [['n64rom', 'identity'], ['n64state', 'identity'], ['n64state', 'gzip']]);
    assert.deepEqual([messages, errors], [[], []]);
    assert.deepEqual(socket.romBytes, Uint8Array.of(3));
});

test('binary queue waits for a failed first write, then delivers the next view intact', async t => {
    const { state, socket, send, room, ctl, boot, errors, sent } = open(t, 'host', {
        compression: false, romOffer: game, romBytes: new Uint8Array(512)
    });
    send(create);
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    boot.onMessage({ type: 'capabilities', gzip: true }, guest);
    await socket.sendRom('guest');
    assert.equal(sent.at(-1).metadata.encoding, 'identity');
    const first = Promise.withResolvers();
    const writes = t.mock.method(state, 'send');
    writes.mock.mockImplementationOnce(() => first.promise);
    socket.send(Uint8Array.of(1));
    socket.send(new DataView(Uint8Array.of(9, 2, 3, 8).buffer, 1, 2));
    await nextTurn();
    assert.equal(writes.mock.callCount(), 1);
    assert.deepEqual(writes.mock.calls[0].arguments[0], Uint8Array.of(1));
    first.reject(new Error('first write lost'));
    await socket.binarySendQueue;
    assert.deepEqual(errors.map(error => error.message), ['first write lost']);
    assert.equal(writes.mock.callCount(), 2);
    assert.deepEqual(sent.at(-1).data, Uint8Array.of(2, 3));
    assert.equal(sent.at(-1).metadata.encoding, 'identity');
});

test('closing during ROM preparation cancels the provider write', async t => {
    const { socket, room, sent, errors } = open(t, 'host', { romBytes: Uint8Array.of(1), romOffer: game });
    room.onPeerJoin('guest');
    const transfer = socket.sendRom('guest');
    socket.close();
    await transfer;
    assert.match(errors.pop().message, /closed/);
    assert.deepEqual(sent.map(packet => packet.data.type), ['host_hello', 'rom_offer']);
});

function failWrites(t, ...actions) {
    for (const action of actions) {
        t.mock.method(action, 'send', data => Promise.reject(new Error(data.type)));
    }
}

test('a departed guest’s delayed send failure leaves the remaining direct match running', async t => {
    const { room, ctl, send, errors, messages } = open(t, 'host', { maxPlayers: 3 });
    send(create);
    for (const peerId of ['guest', 'other']) {
        room.onPeerJoin(peerId);
        ctl.onMessage(join, { peerId });
    }
    const pending = Promise.withResolvers();
    t.mock.method(ctl, 'send', (_, { target }) => target === 'guest' ? pending.promise : undefined);
    send({ type: 'input', frame: 0, input_epoch: 1, ports: [0, 0, 0, 0], fallback: 0 });
    room.onPeerLeave('guest');
    pending.reject(new Error('channel closed'));
    await nextTurn();
    assert.deepEqual(errors, []);
    assert.equal(messages.at(-1).type, 'room_started');
    assert.deepEqual(messages.at(-1).player_slots, [1, 3]);
});

test('host reports boot, rejection, offer and control failures to the socket', async t => {
    const { socket, boot, ctl, room, errors } = open(t, 'host', { romOffer: game });
    failWrites(t, boot, ctl);
    room.onPeerJoin('guest');
    room.onPeerJoin('extra');
    boot.onMessage({ type: 'who_is_host' }, guest);
    socket.sendJsonToPeer('guest', { type: 'pause' });
    await nextTurn();
    assert.deepEqual(errors.map(error => error.message), [
        'host_hello', 'rom_offer', 'rejected', 'host_hello', 'rom_offer', 'pause'
    ]);
});

test('client surfaces failed ROM negotiation, handoff and rejoin writes', async t => {
    const { socket, boot, ctl, room, send, errors } = client(t);
    failWrites(t, boot, ctl);
    boot.onMessage({ type: 'rom_offer', ...game }, host);
    socket.requestRom();
    send(join);
    boot.onMessage({ type: 'host_handoff_notice', new_host: 'self', payload: handoff }, host);
    room.onPeerLeave('owner');
    room.onPeerJoin('guest');
    boot.onMessage({ type: 'host_hello', migrated: true }, guest);
    await nextTurn();
    assert.deepEqual(errors.map(error => error.message), [
        'capabilities', 'request_rom', 'room_join', 'host_handoff_ready', 'capabilities', 'room_join'
    ]);
});

test('a follower reports capability failure to the new host and announcement failure on later self-election', async t => {
    const { socket, room, boot, errors, ctl, send } = client(t);
    send(join);
    socket.updateRom(game, Uint8Array.of(1));
    ctl.onMessage({ type: 'room_update', ...settings, rom_size: 1 }, host);
    room.onPeerJoin('guest');
    failWrites(t, boot);
    transfer(boot, 'guest');
    room.onPeerLeave('owner');
    room.onPeerJoin('zulu');
    room.onPeerLeave('guest');
    t.mock.timers.tick(100);
    await nextTurn();
    assert.deepEqual(errors.map(error => error.message), ['capabilities', 'host_hello']);
    assert.equal(socket.role, 'host');
});

test('election without a signaling provider fails closed instead of waiting', t => {
    const { socket, room, send, ctl, closes } = client(t);
    send(join);
    ctl.onMessage({ type: 'room_join', ...settings }, host);
    socket.provider = null;
    room.onPeerLeave('owner');
    t.mock.timers.tick(100);
    assert.deepEqual(closes, [{ type: 'close', reason: 'host_disconnected' }]);
    assert.equal(socket.readyState, 3);
    assert.equal(socket.role, 'client');
});

test('handoff adoption without a signaling provider leaves the roster unchanged', t => {
    const { socket, send } = open(t, 'host');
    send(create);
    const session = socket.hostSession;
    const original = session.summary();
    socket.provider = null;
    assert.equal(session.adoptHandoff(handoff), false);
    assert.deepEqual(session.summary(), original);
});

test('promotion without a provider or self identity fails closed despite holding the ROM', t => {
    for (const provider of [null, {}]) {
        const { socket, send, ctl, closes } = client(t);
        send(join);
        socket.updateRom(game, Uint8Array.of(4));
        ctl.onMessage({ type: 'room_started', ...settings }, host);
        socket.provider = provider;
        socket.promoteToDirectHost();
        assert.deepEqual(closes, [{ type: 'close', reason: 'host_disconnected' }]);
        assert.equal(socket.role, 'client');
        assert.equal(socket.hostSession, null);
    }
});

test('host handoff promotion without a provider or self identity reports the missing ROM takeover', t => {
    for (const provider of [null, {}]) {
        const { socket, errors } = client(t);
        socket.updateRom(game, Uint8Array.of(4));
        socket.provider = provider;
        socket.promoteForHostHandoff(handoff);
        assert.match(errors.pop().message, /cannot take over the direct room/);
        assert.equal(socket.role, 'client');
        assert.equal(socket.hostSession, null);
    }
});

test('handoff notice and commit are not mistaken for self when the provider is missing', t => {
    const { socket, boot, sent, statuses, reports } = client(t);
    socket.provider = null;
    boot.onMessage({ type: 'host_handoff_notice', new_host: 'guest-peer', payload: handoff }, host);
    assert.match(statuses.at(-1), /transferring control/);
    assert.deepEqual(sent, []);
    boot.onMessage({ type: 'host_handoff_commit', new_host: 'guest-peer' }, host);
    assert.equal(socket.hostId, 'guest-peer');
    assert.equal(socket.role, 'client');
    assert.equal(reports.at(-1).stage, 'host_migrated');
    assert.deepEqual(sent.map(packet => [packet.target, packet.data.type]),
        [['guest-peer', 'capabilities']]);
});

test('host swap without a provider identity names the generated roster entries in assignments', t => {
    const { socket, send, sent } = runningWithGuests(t);
    socket.hostSession.playerNames.delete(3);
    socket.provider = null;
    send({ type: 'player_move', player: 1, target: 2 });
    const notice = sent.find(packet => packet.data.type === 'host_handoff_notice');
    assert.ok(notice);
    assert.equal(notice.data.new_host, 'guest');
    assert.deepEqual(notice.data.payload.assignments.map(a => [a.peer_id, a.player, a.name]), [
        ['', 2, 'Player_1'], ['guest', 1, 'guest'], ['other', 3, 'Player_3']
    ]);
    assert.deepEqual(notice.data.payload.summary.player_list, [
        { player: 1, name: 'guest' }, { player: 2, name: 'Player_1' }, { player: 3, name: 'Player_3' }
    ]);
});

test('host swap with a provider lacking a self identity uses an empty self peer id', t => {
    const { socket, room, send, ctl, sent } = open(t, 'host');
    send(create);
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    sent.length = 0;
    socket.provider = {};
    send({ type: 'player_move', player: 1, target: 2 });
    const notice = sent.find(packet => packet.data.type === 'host_handoff_notice');
    assert.ok(notice);
    assert.deepEqual(notice.data.payload.assignments.map(a => [a.peer_id, a.player, a.name]), [
        ['', 2, 'Player_1'], ['guest', 1, 'Player_2']
    ]);
});

test('summary and guest moves fall back to generated names for players without a stored name', t => {
    const { socket, send, sent, messages } = runningWithGuests(t);
    const session = socket.hostSession;
    session.playerNames.delete(2);
    send({ type: 'player_settings', player_name: 'Host' });
    const update = sent.filter(packet => packet.data.type === 'room_update').at(-1);
    assert.deepEqual(update.data.player_list, [
        { player: 1, name: 'Host' }, { player: 2, name: 'Player_2' }, { player: 3, name: 'other' }
    ]);
    session.playerNames.delete(3);
    send({ type: 'player_move', player: 2, target: 3 });
    assert.equal(messages.at(-1).type, 'room_started');
    assert.deepEqual(messages.at(-1).player_list, [
        { player: 1, name: 'Host' }, { player: 2, name: 'Player_3' }, { player: 3, name: 'Player_2' }
    ]);
    assert.deepEqual(sent.filter(packet => packet.data.type === 'player_assignment')
        .map(packet => [packet.target, packet.data.player]), [['other', 2], ['guest', 3]]);
});

test('admitting a peer without a join message assigns the generated name', t => {
    const { socket, room, send, sent } = open(t, 'host');
    send(create);
    room.onPeerJoin('direct-peer');
    socket.hostSession.admitPeer('direct-peer', null);
    const joined = sent.find(packet => packet.target === 'direct-peer' && packet.data.type === 'room_join');
    assert.ok(joined);
    assert.equal(joined.data.player, 2);
    assert.deepEqual(joined.data.player_list, [
        { player: 1, name: 'Player_1' }, { player: 2, name: 'Player_2' }
    ]);
    assert.deepEqual(socket.hostSession.connectedPlayers(), [1, 2]);
});

test('a peer leaving a session without a room removes the slot without publishing updates', t => {
    const { socket, room, send, ctl, sent, messages } = open(t, 'host');
    send(create);
    room.onPeerJoin('guest');
    ctl.onMessage(join, guest);
    const session = socket.hostSession;
    assert.deepEqual(session.connectedPlayers(), [1, 2]);
    session.room = null;
    sent.length = 0;
    messages.length = 0;
    room.onPeerLeave('guest');
    assert.deepEqual(sent, []);
    assert.deepEqual(messages, []);
    assert.equal(session.peerPlayers.has('guest'), false);
    assert.equal(session.playerNames.has(2), false);
});

test('a host with only ROM metadata offers it on join but sends no binary until bytes arrive', async t => {
    const { socket, room, boot, sent, statuses } = open(t, 'host', { romOffer: game });
    room.onPeerJoin('guest');
    assert.deepEqual(sent, [
        { channel: 'n64boot', target: 'guest', data: { type: 'host_hello' } },
        { channel: 'n64boot', target: 'guest', data: { type: 'rom_offer', ...game } }
    ]);
    boot.onMessage({ type: 'request_rom' }, guest);
    await nextTurn();
    assert.equal(sent.some(packet => packet.channel === 'n64rom'), false);
    assert.equal(sent.length, 2);
    const bytes = Uint8Array.of(9, 8, 7);
    socket.updateRom(game, bytes);
    boot.onMessage({ type: 'request_rom' }, guest);
    await nextTurn();
    const packet = sent.at(-1);
    assert.equal(packet.channel, 'n64rom');
    assert.equal(packet.target, 'guest');
    assert.deepEqual(packet.data, bytes);
    assert.deepEqual(packet.metadata, {
        encoding: 'identity', uncompressed_size: bytes.byteLength,
        rom_hash: game.rom_hash, file_name: game.file_name, game_name: game.game_name
    });
    assert.match(statuses.at(-1), /ROM transfer complete/);
});
