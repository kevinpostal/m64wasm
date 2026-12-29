'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { createDOM, loadScript } = require('../../tools/coverage/web-loader.cjs');
const { N64Netplay } = require('../dist/netplay');
const { N64DedicatedNetplayTransport: Dedicated } = require('../dist/netplay-dedicated');

const drawerStyles = readFileSync(require.resolve('../dist/focus-netplay.css'), 'utf8');
const hash = '0123456789abcdef';
const otherHash = '1111111111111111';
const rom = Uint8Array.of(0x80, 0x37, 0x12, 0x40);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const romHash = digest(rom);
const room = 17;
const input = { player: 2, frame: 0, buttons: 1, stick_x: -3, stick_y: 4 };

// Only the transport boundary is scripted: one N64Netplay owns each test.
class Peer {
    constructor(mode = 'dedicated') {
        this.mode = mode;
        this.sent = [];
        this.readyState = 0;
    }
    open() { this.readyState = 1; this.onopen?.(); }
    close() { this.readyState = 3; }
    receive(type, fields = {}) { this.onmessage({ data: JSON.stringify({ type, ...fields }) }); }
    send(data) {
        assert.equal(this.readyState, 1);
        this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
    }
    messages(type) { return this.sent.filter(message => message.type === type); }
    invitationUrl() { return 'https://unit.invalid/#/invite/abc'; }
    requestRom() { this.requested = true; return true; }
    updateRom(offer, bytes) { this.updated = { offer, bytes }; }
}

function fixture(t, { mobile = false, invite, directInvite, fragment } = {}) {
    const { window } = createDOM();
    const { document, localStorage, sessionStorage, location, history } = window;
    if (fragment) history.replaceState(null, '', fragment);
    const el = id => document.getElementById('netplay' + id);
    t.after(() => window.close());
    // jsdom does not fetch the stylesheet that exposes the drawer's close button.
    const style = document.createElement('style');
    style.textContent = drawerStyles;
    document.head.append(style);
    document.getElementById('topPanel').style.removeProperty('display');
    const overlay = document.getElementById('romLoadingOverlay');
    const dismiss = document.getElementById('romLoadingDismiss');
    localStorage.setItem('n64wasm-netplay-player-name', 'Link_1');
    const diagnostics = [];
    for (const level of ['debug', 'log', 'warn', 'error'])
        t.mock.method(console, level, (...args) => diagnostics.push(args));
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.mock.method(performance, 'now', () => Date.now());
    const tick = ms => t.mock.timers.tick(ms);
    const sockets = [];
    class Relay extends Peer {
        static defaultUrl = Dedicated.defaultUrl.bind(Dedicated);
        static normalizeServerUrl = Dedicated.normalizeServerUrl.bind(Dedicated);
        static displayServerUrl = Dedicated.displayServerUrl.bind(Dedicated);
        static invitationUrl = Dedicated.invitationUrl.bind(Dedicated);
        static parseInvite(location) { return invite ?? Dedicated.parseInvite(location); }
        constructor(endpoint) {
            super();
            if (!Dedicated.normalizeServerUrl(endpoint)) throw new Error('Invalid endpoint');
            this.endpoint = endpoint;
            sockets.push(this);
        }
    }
    const direct = {
        parseInvite: () => directInvite,
        createHost: async options => { direct.host = options; return new Peer('serverless'); },
        createClient: async options => { direct.client = options; return new Peer('serverless'); }
    };
    const loading = [], failures = [], saves = [], loads = [];
    const app = {
        rivetsData: { settings: { NETPLAY_SERVERLESS_MODULE_URL: 'https://unit.invalid/direct' },
            cheats: [], inputController: {}, showDiagnostics: true },
        mobileMode: mobile, rom_name: 'games/Demo.z64',
        beginLoadingStatus(...args) {
            overlay.hidden = false;
            dismiss.hidden = true;
            loading.push(args);
        },
        completeLoadingStatus() {
            overlay.hidden = true;
            loading.push('done');
        },
        failLoadingStatus(...args) {
            overlay.hidden = false;
            dismiss.hidden = false;
            failures.push(args);
        },
        beginRomLoad() { this.romLoadInProgress = true; return true; },
        finishRomLoadControls() { this.romLoadInProgress = false; },
        getCachedRomBySourceUrl: async () => null,
        absoluteRomUrl: url => new URL(url, location.href).href,
        extractRomName: url => url.split('/').pop(),
        failRomLoad(message) { this.romLoadInProgress = false; failures.push(message); },
        LoadEmulator: async bytes => loads.push(bytes),
        saveCheats() { saves.push(structuredClone(this.rivetsData.cheats)); },
        SaveSram: async () => true,
        setArrowAnalogImmediately(value) { this.arrows = value; }
    };
    // The state starts at a nonzero address and ends on a partial page.
    const heap = new Uint8Array(8197);
    heap[0] = 0xaa;
    heap[heap.length - 1] = 0xbb;
    const state = heap.subarray(1, -1);
    const enabled = [], frames = [], ports = [], restores = [], raf = [];
    const core = {
        HEAPU8: heap,
        cwrap: name => { assert.equal(name, 'netplay_get_build_id'); return () => 'unit-build'; },
        _netplay_get_rdram_size: () => 0x800000,
        _netplay_get_fps: () => 60,
        _netplay_set_enabled: value => enabled.push(value),
        _netplay_refresh_state_hash() { this.refreshed = true; },
        _netplay_get_state_buffer: () => 1,
        _netplay_get_state_size: () => state.length,
        _netplay_serialize_state: () => 1,
        _netplay_unserialize_state: size => restores.push(size),
        _netplay_write_save_memory: () => 1,
        _netplay_capture_local_input: () => 0x807f1234,
        _netplay_set_controller_input: (...values) => ports.push(values),
        _netplay_run_frame: shouldHash => frames.push(shouldHash)
    };
    for (const component of ['state', 'rdram', 'cpu', 'rsp', 'save']) {
        core[`_netplay_get_${component}_hash_low`] = () => -1985229329;
        core[`_netplay_get_${component}_hash_high`] = () => 0x01234567;
    }
    const originals = new Map();
    const inject = (key, value) => {
        if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    };
    t.after(() => {
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
    });
    for (const [key, value] of Object.entries({ window, document, localStorage, sessionStorage,
        location, history, navigator: window.navigator, Module: core,
        requestAnimationFrame: callback => raf.push(callback),
        N64DedicatedNetplayTransport: Relay, N64ServerlessNetplayTransport: direct,
        fetch: () => assert.fail('unexpected network request') })) inject(key, value);
    Object.defineProperty(window.crypto, 'subtle', { value: {
        async digest(algorithm, bytes) {
            assert.equal(algorithm, 'SHA-256');
            return Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer;
        }
    } });
    const n = new N64Netplay(app);
    const load = async () => {
        await n.prepareCompatibility(rom);
        n.onEmulatorLoaded();
    };
    const animate = () => raf.shift()(performance.now());
    return { n, app, el, load, animate, raf, sockets, direct, tick, inject, loading, saves, loads,
        failures, core, enabled, state, frames, ports, restores, diagnostics };
}

async function lobby(t, role = 'host', players = [1, 2], options) {
    const f = fixture(t, options);
    const { n } = f;
    await f.load();
    const peer = new Peer();
    n.beginTransportSession(role, peer, room);
    peer.open();
    peer.receive('room_join', { room, role, player: role === 'host' ? 1 : 2,
        player_slots: players, max_players: Math.max(...players, 2), input_delay: 2 });
    return { ...f, peer };
}

async function started(t, role, players, options) {
    const f = await lobby(t, role, players, options);
    f.peer.receive('room_started', { room, player_slots: f.n.roomPlayers, status: 'running' });
    return f;
}

// Exercise the frame engine separately from the handshake. The public start
// transition seeds the same local queue as a verified initial snapshot.
async function running(t, role = 'host', players) {
    const f = await started(t, role, players);
    f.n.startRunning(0, true);
    return f;
}

function edit(el, value, type = 'change') {
    el.value = value;
    el.dispatchEvent(new window.Event(type, { bubbles: true }));
}

function press(target, key, options) {
    const event = new window.KeyboardEvent('keydown', {
        key, bubbles: true, cancelable: true, ...options
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
}

test('a broken invitation returns focus to room discovery without rejoining on reload', t => {
    const { el, failures, sockets } = fixture(t, { fragment: '#/invite/abc' });
    assert.equal(failures[0][0], 'Invalid invitation');
    const dismiss = document.getElementById('romLoadingDismiss');
    assert.equal(document.activeElement, dismiss);
    assert.equal(press(dismiss, 'Escape'), true);
    assert.equal(location.hash, '');
    assert.equal(document.activeElement, el('ClosePanel'));
    assert.equal(sockets.length, 1);
    el('Dock').click();
    assert.equal(el('Dock').hidden, true);
    dismiss.click();
    assert.equal(el('Dock').hidden, true);
});

test('dismissing a legacy invitation leaves a newer navigation fragment intact', t => {
    const { failures } = fixture(t, { fragment: '#netplay=dedicated' });
    assert.equal(failures[0][0], 'Invalid invitation');
    history.replaceState(null, '', '#settings');
    document.getElementById('romLoadingDismiss').click();
    assert.equal(location.hash, '#settings');
});

test('Tab wraps visible panel controls in both directions; Escape respects composition', t => {
    const { n, el } = fixture(t);
    const open = document.getElementById('focusNetplay');
    const first = el('ClosePanel');
    const last = el('Mode');
    // jsdom has no layout engine. Supply only the visible control rectangles.
    for (const element of [open, first, last])
        t.mock.method(element, 'getClientRects', () => [new window.DOMRect(0, 0, 80, 32)]);
    assert.equal(press(open, 'Escape'), false);
    open.click();
    assert.equal(document.activeElement, first);
    assert.equal(press(first, 'Tab'), false);
    assert.equal(press(first, 'Tab', { shiftKey: true }), true);
    assert.equal(document.activeElement, last);
    assert.equal(press(last, 'Tab'), true);
    assert.equal(document.activeElement, first);
    open.focus();
    assert.equal(press(open, 'Tab'), true);
    assert.equal(document.activeElement, first);
    assert.equal(press(first, 'Escape', { isComposing: true }), false);
    assert.equal(n.panelVisible, true);
    assert.equal(press(first, 'Escape'), true);
    assert.equal(n.panelVisible, false);
    assert.equal(document.activeElement, open);
});

test('Enter refreshes the relay or joins the typed room; Escape cancels only an active join', async t => {
    const { n, el, load, sockets, failures } = fixture(t);
    await load();
    n.showPanel();
    const server = el('ServerUrl');
    const id = el('RoomId');
    server.closest('details').open = true;
    id.closest('details').open = true;
    server.value = 'second.invalid/netplay';
    press(server, 'n');
    assert.equal(sockets.length, 1);
    const oldClose = sockets[0].onclose;
    press(server, 'Enter');
    assert.equal(sockets[0].readyState, 3);
    const list = sockets.at(-1);
    assert.equal(list.endpoint, 'https://second.invalid/netplay');
    oldClose();
    list.open();
    press(server, 'Enter');
    assert.equal(sockets.at(-1), list);
    assert.equal(list.messages('room_list_request').length, 2);
    list.receive('room_list', { rooms: [] });
    assert.match(el('RoomList').textContent, /Quick Match/);
    id.value = String(room);
    press(id, '7');
    assert.equal(n.transport, null);
    press(id, 'Enter');
    await Promise.resolve();
    assert.equal(list.readyState, 3);
    const peer = n.transport;
    peer.open();
    assert.equal(peer.sent[0].room, room);
    const cancel = document.getElementById('romLoadingCancel');
    t.mock.method(cancel, 'getClientRects', () => [new window.DOMRect(0, 0, 80, 32)]);
    assert.equal(press(cancel, 'Tab'), true);
    assert.equal(document.activeElement, cancel);
    assert.equal(press(cancel, 'Escape'), true);
    assert.equal(peer.readyState, 3);
    assert.equal(el('Dock').hidden, false);
    n.cancelJoin();
    assert.deepEqual(failures, []);
    assert.equal(n.room, null);
});

test('room refresh follows the focused room across reordering and locks the list while joining', async t => {
    const { n, el, load, sockets } = fixture(t);
    await load();
    n.showPanel();
    const list = sockets[0];
    list.open();
    const entry = { room, players: 1, max_players: 2, rom_hash: romHash };
    const join = () => el('RoomList').querySelector(`[data-netplay-room="${room}"]`);
    list.receive('room_list', { rooms: [entry] });
    join().focus();
    list.receive('room_list', { rooms: [{ ...entry, room: 2 }, entry] });
    assert.equal(document.activeElement, join());
    await n.connectDedicated('client', room);
    assert.equal(join().disabled, true);
    const peer = n.transport;
    peer.open();
    peer.receive('room_join', { room, role: 'client', player: 2, player_slots: [1, 2],
        room_name: 'Coop', wait_for_full: true, max_players: 4 });
    n.renderRoomList([entry]);
    assert.equal(join().disabled, true);
    assert.match(n.connectionStatsText(), /Room: Coop/);
    n.disconnect(true);
    assert.equal(join().disabled, false);
});

test('a room removed during a click cannot start a join from the old row', async t => {
    const { n, load, sockets, el, failures } = fixture(t);
    await load();
    n.showPanel();
    const list = sockets[0];
    list.open();
    list.receive('room_list', { rooms: [{ room, players: 1, max_players: 2, rom_hash: romHash }] });
    const join = el('RoomList').querySelector('button');
    // The click still bubbles to the table after a refresh detaches its target.
    join.addEventListener('click', () => list.receive('room_list', { rooms: [] }), { once: true });
    join.click();
    await Promise.resolve();
    assert.match(el('RoomList').textContent, /No open rooms/);
    assert.equal(n.transport, null);
    assert.equal(n.joinProgressActive, false);
    assert.equal(list.readyState, 1);
    assert.deepEqual(failures, []);
});

test('an interrupted match stays paused without polling the room browser again', async t => {
    const { n, peer, sockets, tick, el } = await running(t, 'client');
    n.showPanel();
    peer.onclose({ code: 1006 });
    const list = sockets.at(-1);
    list.open();
    list.receive('room_list', { rooms: [] });
    tick(5000);
    assert.equal(list.messages('room_list_request').length, 1);
    assert.equal(n.state, 'paused');
    assert.equal(el('Disconnect').disabled, false);
});

test('a guest waiting for the last slot leaves the join overlay and can manage the lobby', async t => {
    const { n, el, load, tick, failures, loading } = fixture(t);
    await load();
    await n.connectDedicated('client', room);
    const peer = n.transport;
    peer.open();
    peer.receive('room_join', { room, player: 2, role: 'client', player_slots: [1, 2],
        max_players: 3, wait_for_full: true, status: 'lobby' });
    assert.equal(loading.at(-1), 'done');
    assert.equal(document.activeElement, el('ClosePanel'));
    assert.match(el('LobbyHint').textContent, /1 more player/);
    tick(45001);
    assert.equal(n.state, 'lobby');
    assert.equal(peer.readyState, 1);
    assert.deepEqual(failures, []);
});

test('the browser script initializes the panel from saved preferences without an installed transport', t => {
    const dom = createDOM();
    const w = dom.window;
    t.after(() => w.close());
    w.localStorage.setItem('n64wasm-netplay-mode', 'serverless');
    w.localStorage.setItem('n64wasm-netplay-max-players', '4');
    w.localStorage.setItem('n64wasm-netplay-room-name', 'Saved');
    w.Math.random = () => 0.5;
    loadScript(dom, 'm64-webui/dist/netplay.js');
    const n = new w.N64Netplay({ rivetsData: {} });
    assert.equal(n.mode, 'serverless');
    assert.equal(n.directConfiguration().moduleUrl, '');
    n.beginJoinProgress('Joining');
    n.updateJoinProgress('Waiting for host', '', 50);
    assert.equal(w.document.getElementById('romLoadingCancel').hidden, false);
    n.completeJoinProgress();
    assert.equal(w.document.getElementById('romLoadingCancel').hidden, true);
    n.beginJoinProgress('Retrying');
    n.failJoinProgress('Host unavailable');
    assert.equal(w.document.getElementById('romLoadingCancel').hidden, true);
    assert.equal(w.document.getElementById('netplayMaxPlayers').value, '4');
    assert.equal(w.document.getElementById('netplayRoomName').value, 'Saved');
    assert.match(n.playerName, /^Player_/);
    assert.equal(n.defaultServerUrl({}, {}), 'localhost:5500/netplay');
    assert.equal(n.updatePlayerName('Solo'), true);
    assert.equal(w.localStorage.getItem('n64wasm-netplay-player-name'), 'Solo');
    assert.equal(n.updatePlayerName(''), false);
    assert.equal(n.playerName, 'Solo');
});

test('panel actions use selected endpoints and correctly distinguish create, join and quick match', async t => {
    const { n, el, sockets, tick, load } = fixture(t, { mobile: true });
    assert.equal(sockets.length, 0);
    n.showPanel();
    edit(el('RoomName'), 'Offline', 'input');
    tick(1);
    const first = sockets[0];
    el('ServerUrl').value = 'second.invalid/room';
    el('RefreshRooms').click();
    assert.equal(first.readyState, 3);
    assert.equal(sockets.at(-1).endpoint, 'https://second.invalid/room');
    await load();
    document.getElementById('mobileNetplayButton').click();
    assert.equal(n.panelVisible, true);
    el('ClosePanel').click();
    assert.equal(n.panelVisible, false);
    n.showPanel();
    for (const [action, role] of [['CreateHost', 'host'], ['FindMatch', 'auto'], ['JoinClient', 'client']]) {
        el('RoomId').value = '17';
        el(action).click();
        await Promise.resolve();
        assert.equal(n.desiredRole, role);
        n.transport.open();
        const request = n.transport.sent[0];
        assert.equal(request.create, role === 'host');
        assert.equal(request.room, role === 'client' ? 17 : undefined);
        assert.equal(!!request.matchmake, role === 'auto');
        n.disconnect(true);
    }
    edit(el('Mode'), 'serverless');
    el('DirectHost').click();
    await Promise.resolve();
    assert.equal(n.transport.mode, 'serverless');
    n.disconnect(true);
    edit(el('Mode'), 'dedicated');
    n.showPanel();
    assert.ok(n.roomListSocket);
});

test('copy actions publish the current invitation or diagnostics, cleaning up failed clipboard fallback', async t => {
    const { n, el } = fixture(t);
    const copied = [];
    navigator.clipboard = { writeText: async text => copied.push(text) };
    await n.copyRoomInvitation();
    assert.deepEqual(copied, []);
    n.setRoomInvitation('https://unit.invalid/#/invite/123');
    el('CopyInvite').click();
    el('CopyStats').click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(copied[0], n.roomInviteUrl);
    assert.match(copied[1], /Room: -.*\nGame: Demo/);
    assert.match(copied[1], /No latency samples yet/);
    assert.equal(el('InviteStatus').textContent, 'Invitation copied.');
    assert.equal(el('StatsCopyStatus').textContent, 'Copied.');
    navigator.clipboard.writeText = async () => { throw new Error('denied'); };
    const fallback = [];
    document.execCommand = command => {
        fallback.push([command, document.body.lastChild.value]);
        return false;
    };
    const before = document.querySelectorAll('textarea').length;
    await n.copyRoomInvitation();
    await n.copyConnectionStats();
    assert.deepEqual(fallback[0], ['copy', n.roomInviteUrl]);
    assert.equal(document.querySelectorAll('textarea').length, before);
    assert.match(el('InviteStatus').textContent, /Could not copy/);
    assert.equal(el('StatsCopyStatus').textContent, 'Copy failed.');
});

test('copied diagnostics retain the match state after the status widgets are removed', async t => {
    const { n, peer, el } = await running(t, 'client');
    for (const id of ['Status', 'StatsBar', 'DirectDiagnostics'])
        el(id).remove();
    peer.receive('pause', { player: 1 });
    let copied;
    navigator.clipboard = { writeText: async text => { copied = text; } };
    await n.copyConnectionStats();
    assert.match(copied, /^Status: resynchronizing$/m);
    assert.match(copied, /^Player: 2$/m);
});

test('room controls debounce edits, reject excluded slots and publish only valid settings', async t => {
    const { n, peer, el, tick, app, inject } = await lobby(t, 'host', [1, 3]);
    const warnings = [];
    inject('toastr', { error: text => warnings.push(text) });
    el('ArrowAnalog').click();
    assert.equal(app.arrows, true);
    edit(el('RoomName'), 'First', 'input');
    tick(200);
    edit(el('RoomName'), 'Next room', 'input');
    tick(349);
    assert.deepEqual(peer.messages('room_settings'), []);
    tick(1);
    assert.equal(peer.sent.at(-1).room_name, 'Next room');
    edit(el('RoomName'), '<bad>');
    assert.ok(el('RoomName').classList.contains('is-invalid'));
    edit(el('MaxPlayers'), '2');
    edit(el('RoomName'), 'Final');
    tick(1);
    assert.equal(localStorage.getItem('n64wasm-netplay-room-name'), 'Final');
    assert.match(el('MaxPlayers').validationMessage, /excluded/);
    assert.match(warnings[0], /keep every connected player/);
    assert.equal(peer.messages('room_settings').length, 1);
    edit(el('MaxPlayers'), '4');
    for (const id of ['RoomHidden', 'WaitForFull', 'ApprovalRequired']) el(id).click();
    tick(1);
    assert.deepEqual(peer.sent.at(-1), { type: 'room_settings', room_name: 'Final', hidden: true,
        max_players: 4, wait_for_full: true, approval_required: true });
    assert.equal(el('MaxPlayers').validationMessage, '');
    edit(el('RoomName'), 'x'.repeat(33), 'change');
    assert.equal(el('RoomName').classList.contains('is-invalid'), true);
    edit(el('RoomName'), '');
    tick(1);
    assert.equal(peer.sent.at(-1).room_name, 'Room_17');
    assert.equal(n.setMode('serverless'), false);
    assert.equal(n.mode, 'dedicated');
    assert.match(app.rivetsData.lblError, /Leave the current room/);
});

test('roster edits stay local until saved; keys do not leak to the game', async t => {
    const { n, peer, el, inject } = await lobby(t);
    n.showPanel();
    const warnings = [];
    inject('toastr', { error: text => warnings.push(text) });
    const roster = el('PlayerRoster');
    const emptyRow = roster.querySelector('.netplay-player-row-empty');
    n.beginPlayerNameEdit(emptyRow);
    emptyRow.click();
    emptyRow.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    emptyRow.dispatchEvent(new window.Event('focusout', { bubbles: true }));
    emptyRow.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(n.playerNameEditActive, false);
    assert.equal(n.slotMenuActive, false);
    const editor = () => {
        roster.querySelector('[data-edit-player-name]').click();
        return roster.querySelector('input');
    };
    const keys = [];
    document.addEventListener('keydown', e => keys.push(e.key));
    const key = (field, name, type = 'keydown') => field.dispatchEvent(
        new window.KeyboardEvent(type, { key: name, bubbles: true, cancelable: true }));
    key(el('RoomName'), 'A');
    const field = editor();
    peer.receive('quality_report', { player: 2, rtt_ms: 15, jitter_ms: 1 });
    assert.equal(document.activeElement, field);
    field.value = '<guest>';
    key(field, 'A');
    key(field, 'A', 'keyup');
    key(field, 'Enter');
    assert.notEqual(field.validationMessage, '');
    assert.match(warnings[0], /Player names/);
    assert.deepEqual(peer.messages('player_settings'), []);
    key(field, 'Escape');
    assert.equal(n.panelVisible, true);
    assert.equal(n.playerName, 'Link_1');
    editor().value = 'discard';
    roster.querySelector('[data-cancel-player-name]').click();
    assert.equal(n.playerName, 'Link_1');
    editor().value = '  Nova  ';
    roster.querySelector('[data-save-player-name]').click();
    assert.equal(localStorage.getItem('n64wasm-netplay-player-name'), 'Nova');
    assert.equal(n.roomPlayerNames.get(1), 'Nova');
    assert.deepEqual(peer.sent.at(-1), { type: 'player_settings', player_name: 'Nova' });
    assert.deepEqual(keys, []);
});

test('tearing down the room controls cancels the pending leave without disconnecting', async t => {
    const { n, peer, el, tick } = await lobby(t);
    el('Disconnect').click();
    assert.equal(n.leaveConfirmationArmed, true);
    el('Disconnect').remove();
    el('PlayerRoster').remove();
    n.hideLeaveConfirmation();
    n.showLeaveConfirmation();
    n.renderConnectionQuality();
    tick(5000);
    assert.equal(n.leaveConfirmationArmed, false);
    assert.equal(peer.readyState, 1);
    assert.equal(n.transport, peer);
});

test('a late checkpoint quorum cannot roll the host back or announce an older base', async t => {
    const { n, peer } = await started(t, 'host', [1, 2]);
    const frame = n.checkpointInterval;
    const candidate = { frame, hash, snapshotHash: digest(rom) };
    n.checkpointCandidates.set(frame, candidate);
    n.remoteHashes.set(2, new Map([[frame, hash]]));
    n.maybeConfirmCheckpoint(frame);
    assert.ok(!n.confirmedCheckpoint);
    assert.deepEqual(peer.messages('checkpoint_confirm'), []);

    const newer = { frame: 2 * frame, hash: otherHash };
    n.confirmedCheckpoint = newer;
    n.checkpointDigests.set(frame, new Map([[2, candidate.snapshotHash]]));
    n.maybeConfirmCheckpoint(frame);
    assert.equal(n.confirmedCheckpoint, newer);
    assert.deepEqual(peer.messages('checkpoint_confirm'), []);
});

test('leave confirmation expires and a second deliberate click restores local play', async t => {
    const { n, peer, el, enabled, tick } = await lobby(t);
    const leave = el('Disconnect');
    leave.querySelector('.material-icons').remove();
    leave.click();
    assert.equal(leave.getAttribute('aria-label'), 'Click again to leave the game');
    n.showLeaveConfirmation();
    tick(649);
    assert.equal(leave.disabled, true);
    tick(4351);
    assert.equal(leave.getAttribute('aria-label'), 'Leave game');
    n.showPanel();
    leave.focus();
    leave.click();
    // Browsers can drop focus to the body when the button becomes disabled.
    leave.blur();
    tick(650);
    assert.equal(document.activeElement, leave);
    leave.click();
    assert.equal(document.activeElement, el('ClosePanel'));
    assert.equal(peer.readyState, 3);
    assert.deepEqual(enabled, [1, 0]);
    assert.equal(n.state, 'idle');
    assert.equal(n.player, 0);
    assert.equal(el('CopyInvite').disabled, true);
});

test('the join watchdog restarts on progress, closes a stalled join, and does not fire twice', async t => {
    const { n, tick, load, failures } = fixture(t, { mobile: true });
    await load();
    await n.connectDedicated('client', room);
    const peer = n.transport;
    tick(44000);
    peer.open();
    tick(44999);
    assert.equal(n.state, 'connected');
    tick(1);
    assert.equal(n.state, 'idle');
    assert.equal(n.panelVisible, false);
    document.getElementById('romLoadingDismiss').click();
    assert.equal(n.panelVisible, true);
    assert.equal(peer.readyState, 3);
    assert.match(failures[0][1], /timed out/);
    tick(45000);
    assert.equal(failures.length, 1);
});

test('an invitation requests only the selected room and a missing room ends the join', t => {
    const invite = { room, endpoint: 'unit.invalid/netplay', serverUrl: 'https://unit.invalid/netplay' };
    const { n, tick, sockets, el } = fixture(t, { invite });
    n.joinDedicatedInvitation(null);
    tick(1);
    const list = sockets.at(-1);
    list.open();
    assert.deepEqual(list.sent, [{ type: 'room_info_request', room, protocol: 7 }]);
    list.receive('room_list', { rooms: [] });
    assert.equal(n.pendingDedicatedInvite, null);
    assert.match(el('InviteStatus').textContent, /no longer joinable/);
    assert.equal(n.joinProgressActive, false);
});

test('join failure details are reported once, even when cancellation follows the failure', t => {
    const { n, failures } = fixture(t);
    n.beginJoinProgress('Loading');
    n.failJoinProgress('Unavailable', 'The host left the room.');
    n.cancelPendingRomJoin();
    n.failJoinProgress('Cancelled');
    assert.deepEqual(failures, [['Could not join the match', 'Unavailable', 'The host left the room.']]);
    assert.equal(document.activeElement, document.getElementById('romLoadingDismiss'));
});

test('a failed invitation lookup reports an error instead of polling the relay', t => {
    const invite = { room, endpoint: 'unit.invalid/netplay', serverUrl: 'https://unit.invalid/netplay' };
    const { n, tick, sockets, failures } = fixture(t, { invite });
    tick(1);
    sockets[0].open();
    tick(5000);
    assert.match(failures[0][1], /request timed out/);
    assert.equal(sockets[0].readyState, 3);
    tick(10000);
    assert.equal(sockets.length, 1);
    document.getElementById('romLoadingDismiss').click();
    n.joinDedicatedInvitation(invite);
    const next = sockets.at(-1);
    next.open();
    next.close();
    next.onclose();
    assert.match(failures[1][1], /closed the connection before finding/);
    assert.equal(n.state, 'idle');
});

test('room validation and direct host setup fail before any offer is published', async t => {
    const { n, el, app, direct, load, failures } = fixture(t);
    const settings = app.rivetsData.settings;
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /Load a ROM/);
    await load();
    for (const delay of ['1.5', '-1', '31']) {
        el('InputDelay').value = delay;
        await n.startDirectHost();
        assert.match(app.rivetsData.lblError, /Input delay/);
    }
    el('InputDelay').value = '3';
    el('MaxPlayers').value = '';
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /Room size/);
    el('MaxPlayers').value = '4';
    settings.NETPLAY_MAX_DIRECT_ROM_BYTES = 3;
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /size limit/);
    settings.NETPLAY_MAX_DIRECT_ROM_BYTES = 4;
    settings.NETPLAY_SERVERLESS_MODULE_URL = '';
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /signaling is disabled/);
    await n.joinDirectInvitation(invitation);
    assert.match(failures.at(-1)[1], /does not enable/);
    settings.NETPLAY_SERVERLESS_MODULE_URL = 'https://unit.invalid/direct';
    direct.createHost = async () => { throw new Error('no signaling'); };
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /create the direct room: no signaling/);
    direct.createClient = async () => { throw new Error('join denied'); };
    await n.joinDirectInvitation(invitation);
    assert.match(failures.at(-1)[1], /join the direct invitation: join denied/);
    assert.equal(n.directStarting, false);
    assert.equal(n.transport, null);
});

test('room ROM changes fail closed when verification, upload or direct-transfer limits fail', async t => {
    const { n, app, failures, inject, peer } = await lobby(t);
    inject('fetch', async () => Response.json({}, { status: 413 }));
    await n.changeRoomRom(rom);
    assert.match(failures.pop(), /rejected the ROM upload/);
    assert.equal(n.pendingRoomRomBytes, null);
    assert.deepEqual(peer.messages('room_rom_change'), []);
    n.disconnect(true);
    await n.startDirectHost();
    n.transport.receive('room_join', { room: 1, role: 'host', player: 1, player_slots: [1] });
    app.rivetsData.settings.NETPLAY_MAX_DIRECT_ROM_BYTES = 1;
    await n.changeRoomRom(rom);
    assert.match(failures.pop(), /exceeds the direct-transfer/);
    delete app.rivetsData.settings.NETPLAY_MAX_DIRECT_ROM_BYTES;
    window.crypto.subtle.digest = async () => { throw new Error('unavailable'); };
    await n.changeRoomRom(rom);
    assert.match(failures.pop(), /could not be verified/);
    assert.equal(n.transport.updated, undefined);
    assert.equal(n.compatibilityPrepared, false);
});

test('a shared ROM switch stays paused until every current player confirms the same ROM', async t => {
    const { n, peer, app, inject, loads, el } = await running(t);
    peer.receive('rom_ready', { player: 2, rom_hash: '' });
    assert.equal(n.state, 'running');
    assert.deepEqual(peer.messages('room_restart'), []);
    const replacement = Uint8Array.of(4, 3, 2, 1);
    const newHash = digest(replacement);
    const uploads = [];
    inject('fetch', async (url, options) => {
        uploads.push([url, options.method, options.body]);
        return new Response(null, { status: 204 });
    });
    await n.changeRoomRom(replacement.buffer, 'dir/Second.z64');
    assert.deepEqual(uploads, [[`https://unit.invalid/netplay/roms/${newHash}`, 'PUT', replacement]]);
    const change = peer.sent.at(-1);
    assert.equal(change.type, 'room_rom_change');
    assert.equal(change.file_name, 'Second.z64');
    assert.equal(change.rom_hash, newHash);
    await n.onRoomRomChange(change);
    assert.deepEqual(loads, [replacement]);
    assert.equal(app.romSource, 'custom');
    n.onEmulatorReplaced();
    peer.receive('rom_ready', { player: 2, rom_hash: romHash });
    peer.receive('rom_ready', { player: 3, rom_hash: newHash });
    assert.equal(n.state, 'switching_rom');
    assert.deepEqual(peer.messages('room_restart'), []);
    peer.receive('rom_ready', { player: 2, rom_hash: newHash });
    assert.deepEqual(peer.messages('room_restart'), [{ type: 'room_restart', room, rom_hash: newHash }]);
    assert.equal(n.state, 'handshaking');
    assert.equal(peer.sent.at(-1).rom_hash, newHash);
    assert.equal(n.inputs.size, 0);
    // Quality can arrive before the coordinator refreshes the names.
    peer.receive('quality_report', { player: 2, rtt_ms: 57, jitter_ms: 1 });
    const row = el('PlayerRoster').querySelector('[data-netplay-player="2"]');
    assert.equal(row.querySelector('strong').textContent, 'Player_2');
    assert.equal(row.querySelector('select').getAttribute('aria-label'), 'Move Player 2 to another slot');
    assert.match(row.textContent, /57 ms/);
});

test('a client verifies cached and fetched replacements before acknowledging a lobby restart', async t => {
    const { n, peer, app, inject, loads, failures } = await lobby(t, 'client');
    const offer = { game_name: 'Demo', file_name: 'Demo.z64', rom_hash: romHash, status: 'lobby' };
    peer.receive('rom_change', { ...offer, rom_hash: 'invalid' });
    peer.receive('rom_change', { ...offer, rom_hash: null });
    peer.receive('rom_ready', { player: 1, rom_hash: romHash });
    n.onRoomRomLoaded(romHash);
    assert.deepEqual(peer.messages('rom_ready'), []);
    assert.equal(n.state, 'lobby');
    app.getCachedRomByHash = async () => ({ bytes: Uint8Array.of(0) });
    await n.onRoomRomChange(offer);
    assert.match(failures.pop(), /SHA-256/);
    assert.deepEqual(loads, []);
    app.getCachedRomByHash = async () => null;
    inject('fetch', async () => new Response(null, { status: 404 }));
    await n.onRoomRomChange(offer);
    assert.match(failures.pop(), /HTTP 404/);
    globalThis.fetch = async () => new Response(rom);
    await n.onRoomRomChange(offer);
    assert.deepEqual(loads, [rom]);
    assert.equal(app.romSource, 'netplay-cache');
    n.onRoomRomLoaded(otherHash);
    assert.deepEqual(peer.messages('rom_ready'), []);
    n.onEmulatorReplaced();
    assert.deepEqual(peer.sent.at(-1), { type: 'rom_ready', rom_hash: romHash });
    n.maybeRestartRoomAfterRomChange();
    assert.deepEqual(peer.messages('room_restart'), []);
    peer.receive('room_restart', { room: 12, rom_hash: romHash });
    peer.receive('room_restart', { room, rom_hash: digest('') });
    assert.equal(n.state, 'switching_rom');
    peer.receive('room_restart', { room, rom_hash: romHash });
    assert.equal(n.state, 'lobby');
    assert.deepEqual(n.roomPlayers, [1, 2]);
});

const invitation = { roomId: 'private', hostId: 'creator', password: 'unit' };
const offer = { protocol: 7, game_name: 'Demo', file_name: 'Demo.z64', rom_hash: romHash,
    rom_size: 4, match_key: '{}', input_delay: 3, max_players: 2 };

test('direct hosting advertises only secure signaling endpoints and tracks transfer status', async t => {
    const { n, app, el, direct, load } = fixture(t);
    await load();
    app.rivetsData.settings.NETPLAY_SERVERLESS_SIGNALING_RELAYS = ['ws://insecure', 2, 'wss://relay.invalid'];
    app.rivetsData.settings.NETPLAY_SERVERLESS_APP_ID = 'unit-test';
    el('RoomName').value = 'Local';
    await n.startDirectHost();
    const { host } = direct;
    assert.deepEqual(host.signalingRelays, ['wss://relay.invalid']);
    assert.equal(host.appId, 'unit-test');
    assert.equal(host.romOffer.room_name, 'Local');
    assert.equal(host.romOffer.hidden, true);
    assert.equal(host.romOffer.rom_hash, romHash);
    assert.equal(host.romOffer.file_name, 'Demo.z64');
    assert.equal(n.transport.sent[0].create, true);
    host.onstatus('offering');
    host.ontransferprogress(null);
    host.ontransferprogress({ kind: 'chat', progress: 1 });
    host.onsignalingstatus(null);
    assert.equal(el('DirectStatus').textContent, 'offering');
    host.onsignalingstatus({ stage: 'host_migrated', online: true, elapsed_ms: 4300 });
    assert.match(el('DirectDiagnostics').textContent, /migration complete.*initializing.*4s/);
    host.ontransferprogress({ kind: 'rom', direction: 'send', progress: 0.5 });
    assert.match(el('DirectStatus').textContent, /Sending ROM.*50%/);
    host.ontransferprogress({ kind: 'state', direction: 'send', progress: 1 });
    assert.match(el('DirectStatus').textContent, /Sending synchronized.*100%/);
    n.transport.receive('room_join', { room: 1, role: 'host', player: 1, player_slots: [1] });
    n.updateRoomSettings();
    assert.equal(n.transport.sent.at(-1).hidden, true);
    await n.changeRoomRom(rom);
    assert.equal(n.transport.updated.offer.file_name, 'game.z64');
    assert.equal(n.transport.updated.offer.rom_hash, romHash);
    assert.equal(n.transport.updated.bytes, rom);
    n.disconnect(true);
    assert.match(el('DirectDiagnostics').textContent, /closed/);
});

test('a failed direct offer update does not publish the replacement to the room', async t => {
    const { n, load, failures } = fixture(t);
    await load();
    await n.startDirectHost();
    const peer = n.transport;
    peer.receive('room_join', { room: 1, role: 'host', player: 1, player_slots: [1, 2] });
    for (const reason of [new window.DOMException('', 'QuotaExceededError'), null]) {
        peer.updateRom = () => { throw reason; };
        await n.changeRoomRom(Uint8Array.of(1, 2), 'New.z64');
        assert.match(failures.shift(), reason ?
            /Could not change the room ROM: QuotaExceededError/ : /Could not change the room ROM/);
        assert.equal(n.pendingRoomRomBytes, null);
        assert.deepEqual(peer.messages('room_rom_change'), []);
    }
});

test('a direct client defers attaching until the transferred ROM and emulator are ready', async t => {
    const { n, app, direct, loads, loading, el, tick } = fixture(t, { directInvite: invitation });
    tick(1);
    await Promise.resolve();
    const { client } = direct;
    const peer = n.pendingDirectTransport;
    assert.equal(client.roomId, invitation.roomId);
    client.onstatus('searching');
    assert.equal(el('DirectStatus').textContent, 'searching');
    client.onsignalingstatus({ stage: 'searching', online: true, relays_total: 1,
        relays_open: 1, relays_connecting: 0, elapsed_ms: 500 });
    assert.match(el('DirectDiagnostics').textContent, /1\/1 relays online · 0s/);
    client.onsignalingstatus({ stage: 'peer_connected', online: true });
    assert.equal(loading.at(-1)[1], 'Direct connection established.');
    client.ontransferprogress({ direction: 'receive', kind: 'rom', progress: 0 });
    assert.match(el('DirectStatus').textContent, /0%/);
    for (const [stage, label] of [['searching', /searching/], ['webrtc_failed', /WebRTC failed/],
        ['host_disconnected', /host disconnected/], ['closed', /closed/], ['peer_connected', /peer connected/]]) {
        client.onsignalingstatus({ stage, online: stage !== 'closed', relays_total: 2,
            relays_open: 1, relays_connecting: 1, elapsed_ms: 3600 });
        assert.match(el('DirectDiagnostics').textContent, label);
    }
    assert.match(el('DirectDiagnostics').textContent, /1\/2 relays online, 1 connecting/);
    assert.match(loading.at(-1)[2], /0% received over WebRTC/);
    await client.onromoffer(offer);
    assert.equal(peer.requested, true);
    client.ontransferprogress({ direction: 'receive', kind: 'rom', progress: 0.4 });
    assert.equal(loading.at(-1)[3], 34);
    app.rivetsData.moduleInitializing = true;
    const transfer = client.onrom(rom, offer);
    assert.deepEqual(loads, []);
    app.rivetsData.moduleInitializing = false;
    tick(50);
    await transfer;
    assert.equal(app.romSource, 'direct-peer');
    assert.deepEqual(loads, [rom]);
    assert.equal(n.transport, null);
    assert.equal(press(document.body, 'Escape'), true);
    assert.equal(peer.readyState, 1);
    await n.prepareCompatibility(rom);
    n.onEmulatorLoaded();
    await Promise.resolve();
    assert.equal(n.transport, peer);
    assert.equal(peer.sent[0].room, 1);
    assert.equal(n.inputDelay, 3);
    peer.receive('room_join', { room: 1, player: 2, role: 'client', player_slots: [1, 2] });
    assert.match(el('DirectStatus').textContent, /Player 2/);
    client.ontransferprogress({ direction: 'receive', kind: 'state', progress: 1.2 });
    assert.equal(loading.at(-1)[3], 97);
    await n.onRoomRomChange({ ...offer, status: 'running' });
    await client.onrom(rom, offer);
    assert.equal(loads.length, 2);
    assert.equal(peer.updated.bytes, rom);
    n.onEmulatorReplaced();
    assert.equal(peer.sent.at(-1).type, 'rom_ready');
    peer.receive('room_restart', { room: 1, rom_hash: romHash });
    assert.match(n.saveStatus, /waiting for the host save/);
    assert.equal(n.state, 'handshaking');
});

test('direct offers reject unsafe file names, incompatible sizes and invalid player limits', async t => {
    const { n, failures, direct } = fixture(t);
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    for (const invalid of [{ protocol: 6 }, { game_name: '' }, { game_name: 'a'.repeat(121) },
        { file_name: '../outside' }, { rom_hash: 'not a hash' }, { match_key: '' },
        { match_key: 'a'.repeat(4097) }, { rom_size: 0 }, { rom_size: 67108865 },
        { input_delay: -1 }, { input_delay: 31 }, { max_players: 1 }, { max_players: 5 }])
        assert.equal(n.validDirectOffer({ ...offer, ...invalid }), false);
    await direct.client.onromoffer({ ...offer, file_name: 'x\\game' });
    assert.equal(peer.readyState, 3);
    assert.equal(n.pendingDirectTransport, null);
    assert.match(failures.at(-1)[1], /invalid game metadata/);
});

test('leaving during direct peer creation or module initialization never loads the stale offer', async t => {
    const { n, direct, app, loads } = fixture(t);
    const late = new Peer('serverless');
    const first = direct.createClient;
    direct.createClient = async () => late;
    const joining = n.joinDirectInvitation(invitation);
    const ignored = n.joinDirectInvitation(null);
    n.disconnect(true);
    await Promise.all([joining, ignored]);
    assert.equal(late.readyState, 3);
    assert.equal(n.pendingDirectTransport, null);
    direct.createClient = first;
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    const ready = Promise.withResolvers();
    app.waitForModuleReady = () => ready.promise;
    await direct.client.onromoffer(offer);
    const loading = direct.client.onrom(rom, offer);
    n.cancelPendingRomJoin();
    ready.resolve();
    await loading;
    await direct.client.onromoffer(offer);
    await direct.client.onrom(rom, offer);
    assert.deepEqual(loads, []);
    assert.equal(peer.readyState, 3);
    assert.equal(n.pendingDirectOffer, null);
});

test('a loaded matching ROM joins directly while a different hash or declined settings close the peer', async t => {
    const { n, failures, direct, load, loads } = fixture(t);
    await load();
    await n.joinDirectInvitation(invitation);
    const mismatch = n.pendingDirectTransport;
    await direct.client.onromoffer({ ...offer, rom_hash: digest('wrong') });
    assert.equal(mismatch.readyState, 3);
    assert.match(failures.at(-1)[1], /different ROM/);
    await n.joinDirectInvitation(invitation);
    const declined = n.pendingDirectTransport;
    const hello = n.compatibilityHello();
    hello.config.input_delay = offer.input_delay;
    hello.config.gfx_plugin = 'rice';
    window.confirm = () => false;
    await direct.client.onromoffer({ ...offer, match_key: JSON.stringify(hello) });
    assert.equal(declined.readyState, 3);
    assert.equal(n.pendingDirectTransport, null);
    await n.joinDirectInvitation(invitation);
    const matching = n.pendingDirectTransport;
    await direct.client.onromoffer(offer);
    assert.equal(n.transport, matching);
    assert.equal(matching.updated.bytes, rom);
    assert.equal(matching.sent[0].room, 1);
    await n.joinDirectInvitation(invitation);
    assert.equal(n.transport, matching);
    assert.deepEqual(loads, []);
});

test('a receive-only peer can use a direct transfer that completes before the cache lookup', async t => {
    const { n, app, direct, loads } = fixture(t);
    const cache = Promise.withResolvers();
    const checking = Promise.withResolvers();
    app.getCachedRomByHash = hash => {
        checking.resolve(hash);
        return cache.promise;
    };
    const create = direct.createClient;
    direct.createClient = async options => {
        const peer = await create(options);
        peer.updateRom = undefined;
        return peer;
    };
    await n.joinDirectInvitation(invitation);
    const first = n.pendingDirectTransport;
    const pending = direct.client.onromoffer(offer);
    assert.equal(await checking.promise, romHash);
    await direct.client.onrom(rom, offer);
    assert.deepEqual(loads, [rom]);
    await n.prepareCompatibility(loads[0]);
    n.onEmulatorLoaded();
    cache.resolve(null);
    await pending;
    assert.equal(first.requested, undefined);
    assert.equal(first.sent[0].room, 1);
    n.disconnect(true);

    await n.joinDirectInvitation(invitation);
    const second = n.pendingDirectTransport;
    await direct.client.onromoffer(offer);
    assert.equal(second.requested, undefined);
    assert.equal(second.sent[0].room, 1);
    assert.deepEqual(loads, [rom]);
});

test('a busy emulator, invalid transfer and mismatched cached ROM cannot attach a direct peer', async t => {
    const { n, direct, app, loads, failures } = fixture(t);
    app.beginRomLoad = () => false;
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    assert.match(failures.at(-1)[1], /already in progress/);
    app.getCachedRomByHash = async () => ({ bytes: rom });
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    assert.match(failures.pop(), /already in progress/);
    app.beginRomLoad = () => true;
    delete app.getCachedRomByHash;
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    await direct.client.onrom(rom.subarray(1), offer);
    assert.match(failures.pop(), /transfer was invalid/);
    assert.deepEqual(loads, []);
    n.cancelPendingRomJoin();
    app.getCachedRomByHash = async () => ({ bytes: Uint8Array.of(0) });
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    assert.equal(app.romSource, 'browser-cache');
    await n.prepareCompatibility(loads[0]);
    n.onEmulatorLoaded();
    assert.match(failures.at(-1)[1], /failed SHA-256/);
    assert.equal(n.transport, null);
});

test('direct replacement checks metadata and transfer availability before loading bytes', async t => {
    const { n, app, failures, loads, load } = fixture(t);
    await load();
    const peer = new Peer('serverless');
    n.beginTransportSession('client', peer, 1, offer);
    peer.open();
    peer.receive('room_join', { room: 1, player: 2, role: 'client', player_slots: [1, 2] });
    await n.changeRoomRom(rom);
    assert.deepEqual(peer.messages('room_rom_change'), []);
    for (const rom_size of [null, 0, 67108865]) {
        await n.onRoomRomChange({ ...offer, rom_size });
        assert.equal(n.state, 'lobby');
    }
    app.beginRomLoad = () => false;
    await n.onRoomRomChange(offer);
    assert.match(failures.pop(), /already in progress/);
    app.romLoadInProgress = true;
    peer.requestRom = () => false;
    await n.onRoomRomChange(offer);
    assert.match(failures.pop(), /transfer is unavailable/);
    await n.handleDirectRom(peer, rom, null);
    assert.match(failures.pop(), /metadata is invalid/);
    await n.handleDirectRom(peer, rom.subarray(1), offer);
    assert.match(failures.pop(), /wrong size/);
    app.romLoadInProgress = false;
    await n.handleDirectRom(peer, rom.buffer, offer);
    assert.match(failures.pop(), /already in progress/);
    assert.deepEqual(loads, []);
});

test('signaling permission failures without a message include the browser error name', async t => {
    const { n, app, direct, failures, load } = fixture(t);
    await load();
    const denied = () => Promise.reject(new window.DOMException('', 'NotAllowedError'));
    direct.createHost = denied;
    direct.createClient = denied;
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /create the direct room: NotAllowedError/);
    await n.joinDirectInvitation(invitation);
    assert.match(failures.at(-1)[1], /join the direct invitation: NotAllowedError/);
    assert.equal(n.transport, null);
});

test('signaling rejected without a reason still identifies the failed action and releases the join', async t => {
    const { n, app, direct, failures, load, el } = fixture(t);
    await load();
    direct.createHost = direct.createClient = () => Promise.reject();
    await n.startDirectHost();
    assert.match(app.rivetsData.lblError, /Could not create the direct room/);
    assert.equal(n.transport, null);
    await n.joinDirectInvitation(invitation);
    assert.match(failures[0][1], /Could not join the direct invitation/);
    assert.equal(n.state, 'idle');
    assert.equal(el('DirectHost').disabled, false);
});

test('a runtime abort while replacing a game never acknowledges the new ROM', async t => {
    const { n, app, failures, load } = fixture(t);
    await load();
    for (const mode of ['dedicated', 'serverless']) {
        const peer = new Peer(mode);
        n.beginTransportSession('client', peer, room);
        peer.open();
        peer.receive('room_join', { room, player: 2, role: 'client', player_slots: [1, 2] });
        app.getCachedRomByHash = async () => mode === 'dedicated' ? { bytes: rom } : null;
        for (const reason of ['runtime aborted', undefined]) {
            app.LoadEmulator = () => Promise.reject(reason);
            await n.onRoomRomChange(offer);
            if (mode === 'serverless') {
                assert.equal(peer.requested, true);
                await n.handleDirectRom(peer, rom, offer);
            }
            assert.match(failures.shift(), reason ?
                /Could not load the room’s new game: runtime aborted/ : /Could not load the room’s new game/);
            assert.deepEqual(peer.messages('rom_ready'), []);
        }
        n.disconnect(true);
    }
});

test('late direct callbacks and cache hits cannot disturb a replacement invitation', async t => {
    const { n, direct, app, loads, loading, el, failures } = fixture(t);
    const cache = Promise.withResolvers();
    app.getCachedRomByHash = () => cache.promise;
    await n.joinDirectInvitation(invitation);
    const first = direct.client;
    const pending = first.onromoffer(offer);
    await Promise.resolve();
    document.getElementById('romLoadingCancel').click();
    await n.joinDirectInvitation({ ...invitation, roomId: 'replacement' });
    const peer = n.pendingDirectTransport;
    const progress = loading.at(-1);
    const status = el('DirectStatus').textContent;
    const diagnostics = el('DirectDiagnostics').textContent;
    first.onstatus('obsolete');
    first.onsignalingstatus({ stage: 'peer_connected' });
    first.ontransferprogress({ kind: 'rom', direction: 'receive', progress: 1 });
    first.onerror({ error: new Error('obsolete') });
    cache.resolve({ bytes: rom });
    await pending;
    assert.deepEqual(loads, []);
    assert.deepEqual(failures, []);
    assert.equal(loading.at(-1), progress);
    assert.equal(el('DirectStatus').textContent, status);
    assert.equal(el('DirectDiagnostics').textContent, diagnostics);
    assert.equal(n.pendingDirectTransport, peer);
    assert.equal(peer.readyState, 1);
});

test('a failed direct connection or runtime initialization after cancellation stays silent', async t => {
    const { n, app, direct, loads, failures } = fixture(t);
    const connection = Promise.withResolvers();
    const createClient = direct.createClient;
    direct.createClient = () => connection.promise;
    const pending = n.joinDirectInvitation(invitation);
    n.disconnect(true);
    connection.reject(new Error('signaling closed'));
    await pending;
    direct.createClient = createClient;
    const ready = Promise.withResolvers();
    app.waitForModuleReady = () => ready.promise;
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    const receiving = direct.client.onrom(rom, offer);
    n.disconnect(true);
    ready.reject(new Error('module stopped'));
    await receiving;
    assert.deepEqual(failures, []);
    assert.deepEqual(loads, []);
    assert.equal(n.state, 'idle');
    assert.equal(app.romLoadInProgress, false);
});

test('unsolicited direct ROM data closes the peer before any game boots', async t => {
    const { n, direct, failures, loads } = fixture(t);
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    await direct.client.onrom(rom, offer);
    assert.equal(peer.readyState, 3);
    assert.deepEqual(loads, []);
    assert.match(failures.at(-1), /transfer was invalid/);
});

test('a late bootstrap error after losing a direct lobby cannot replace the disconnect status', async t => {
    const { n, direct, load, failures, el } = fixture(t);
    await load();
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    const peer = n.transport;
    peer.receive('room_join', { room: 1, role: 'client', player: 2, player_slots: [1, 2],
        status: 'lobby', wait_for_full: true, max_players: 3 });
    peer.close();
    peer.onclose({ code: 1006 });
    const status = el('Status').textContent;
    direct.client.onerror({ error: new Error('ICE failed') });
    assert.equal(el('Status').textContent, status);
    assert.equal(n.state, 'idle');
    assert.deepEqual(failures, []);
});

test('an emulator abort during direct transfer closes the peer and preserves the runtime reason', async t => {
    const { n, app, direct, failures } = fixture(t);
    for (const reason of ['runtime aborted', undefined]) {
        app.LoadEmulator = () => Promise.reject(reason);
        await n.joinDirectInvitation(invitation);
        const peer = n.pendingDirectTransport;
        await direct.client.onromoffer(offer);
        await direct.client.onrom(rom, offer);
        assert.equal(peer.readyState, 3);
        assert.equal(n.transport, null);
        assert.match(failures.shift(), reason ?
            /Could not load the direct host ROM: runtime aborted/ : /Could not load the direct host ROM/);
        n.cancelPendingRomJoin();
    }
});

test('a cached direct offer times out cleanly when the emulator never initializes', async t => {
    const { n, app, direct, failures, loads, tick } = fixture(t);
    app.rivetsData.moduleInitializing = true;
    app.getCachedRomByHash = async () => ({ bytes: rom });
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    const pending = direct.client.onromoffer(offer);
    await Promise.resolve();
    await Promise.resolve();
    tick(30000);
    await pending;
    assert.match(failures[0], /runtime did not initialize/);
    assert.equal(peer.readyState, 3);
    assert.equal(n.pendingDirectOffer, null);
    assert.deepEqual(loads, []);
});

test('direct bootstrap errors without a browser diagnostic still offer a dedicated alternative', async t => {
    const { n, direct, failures } = fixture(t);
    for (const event of [new window.Event('error'), undefined]) {
        await n.joinDirectInvitation(invitation);
        direct.client.onerror(event);
        assert.match(failures.shift()[1], /no direct path could be established\. Use dedicated netplay/);
        assert.equal(n.state, 'idle');
    }
});

test('a direct host cannot attach with a missing offer or missing ROM metadata', async t => {
    const { n, direct, failures, loads } = fixture(t);
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(null);
    assert.match(failures[0][1], /invalid game metadata/);
    await n.joinDirectInvitation(invitation);
    await direct.client.onromoffer(offer);
    await direct.client.onrom(rom, null);
    assert.match(failures[1], /transfer was invalid/);
    assert.deepEqual(loads, []);
});

test('direct bootstrap failures include network details and clear outstanding offers', async t => {
    const { n, direct, failures } = fixture(t);
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    direct.client.onerror({ error: new Error('no route') });
    assert.equal(peer.readyState, 3);
    assert.equal(n.pendingDirectTransport, null);
    assert.match(failures.at(-1)[1], /no route.*dedicated/);
});

test('a direct host transfers the verified state once without a dedicated relay preface', async t => {
    const { n, app, direct, load, state, restores } = fixture(t);
    app.rom_name = '';
    await load();
    await n.startDirectHost();
    assert.equal(direct.host.romOffer.game_name, 'Loaded game');
    assert.equal(direct.host.romOffer.file_name, 'game.z64');
    const peer = n.transport;
    peer.receive('room_join', { room: 1, role: 'host', player: 1, player_slots: [1, 2] });
    peer.receive('room_started', { room: 1, player_slots: [1, 2] });
    compatible(peer, 2);
    compatible(peer, 2);
    await Promise.resolve();
    assert.deepEqual(restores, [state.length]);
    assert.deepEqual(peer.messages('state_transfer_start'), []);
    assert.equal(peer.messages('peer_ready').length, 1);
    const packet = peer.sent.at(-1);
    assert.deepEqual(packet.subarray(24), state);
    peer.receive('checkpoint_ready', { player: 2, frame: 0, hash });
    assert.equal(n.deltaBaseReady(), true);
    assert.deepEqual(peer.messages('resume'), []);
    peer.receive('peer_ready', { phase: 'initial_state_loaded', player: 2, frame: 0, hash });
    assert.equal(n.state, 'running');
    assert.equal(peer.messages('resume').length, 1);
});

test('direct mode never starts a dedicated upload or room refresh, even after an emulator reload', async t => {
    const { n, sockets, tick, load, el } = fixture(t);
    edit(el('Mode'), 'serverless');
    await load();
    await n.ensureRomCacheUpload();
    n.scheduleRoomRefresh();
    tick(6000);
    assert.deepEqual(sockets, []);
    assert.equal(n.romCacheUpload, null);
    n.hidePanel();
    assert.equal(n.panelVisible, false);
    n.onEmulatorReplaced();
    assert.equal(el('GameName').textContent, 'Demo');
});

test('a second emulator load refreshes game metadata without starting a second animation loop', async t => {
    const { app, load, el, raf } = fixture(t);
    await load();
    assert.equal(el('GameName').textContent, 'Demo');
    app.rom_name = '.z64';
    await load();
    assert.equal(el('GameName').textContent, 'Loaded game');
    assert.equal(raf.length, 1);
});

test('a cache rejection without a server message identifies the HTTP failure', async t => {
    const { n, load, inject, diagnostics } = fixture(t);
    await load();
    inject('fetch', async () => Response.json({}, { status: 413 }));
    assert.equal(await n.beginRomCacheUpload(rom), false);
    assert.ok(diagnostics.some(([, error]) => error?.message === 'HTTP 413'));
    const next = rom.slice(1);
    await n.prepareCompatibility(next);
    globalThis.fetch = async () => Response.json({ error: 'quota exceeded' }, { status: 507 });
    assert.equal(await n.beginRomCacheUpload(next), false);
    assert.ok(diagnostics.some(([, error]) => error?.message === 'quota exceeded'));
});

test('failed browser ROM cache uploads are reported without preventing host creation', async t => {
    const { n, app, el, load, inject, diagnostics } = fixture(t);
    assert.equal(n.beginRomCacheUpload(rom), null);
    app.romSource = 'browser-cache';
    app.romShareable = true;
    await load();
    el('ServerUrl').value = 'http://insecure.invalid';
    assert.equal(await n.beginRomCacheUpload(rom), false);
    el('ServerUrl').value = 'unit.invalid/netplay';
    app.romSource = 'custom';
    await n.prepareCompatibility(rom.slice(1).buffer);
    const request = Promise.withResolvers();
    inject('fetch', () => request.promise);
    const host = n.connectDedicated('host');
    assert.equal(n.transport, null);
    request.resolve(new Response('bad', { status: 503, statusText: 'Try later' }));
    await host;
    assert.ok(diagnostics.some(([, error]) => error?.message === 'Try later'));
    assert.equal(n.transport.mode, 'dedicated');
    assert.equal(await n.romCacheUpload, false);
});

test('non-streaming responses and missing Web Crypto expose useful download and hash failures', async t => {
    const { n, loading } = fixture(t);
    n.beginJoinProgress('Loading', 'Game', 0);
    n.updateJoinProgress('Waiting for stream', 'Unknown length');
    assert.equal(loading.at(-1)[3], 0);
    for (const size of [null, '4']) {
        const response = { headers: new Headers(size ? { 'content-length': size } : {}),
            arrayBuffer: async () => rom.buffer };
        assert.deepEqual(await n.readRomDownload(response, 'Demo'), rom);
        assert.match(loading.at(-1)[2], size ? /4 B expected/ : /did not provide a size/);
    }
    const response = new Response(rom);
    assert.deepEqual(await n.readRomDownload(response, 'Demo'), rom);
    const binary = new ReadableStream({
        start(controller) { controller.enqueue(rom.buffer); controller.close(); }
    });
    assert.deepEqual(await n.readRomDownload({ headers: new Headers({ 'content-length': 'unknown' }),
        body: binary }, 'Demo'), rom);
    for (const crypto of [{}, undefined]) {
        Object.defineProperty(window, 'crypto', { value: crypto, configurable: true });
        await assert.rejects(n.sha256(rom), /SHA-256 is unavailable/);
    }
});

test('a dedicated settings restart preserves its invite and rejects failed history replacement', async t => {
    const { n, app, load, inject } = fixture(t);
    await load();
    const target = n.compatibilityHello();
    target.config.gfx_plugin = 'rice';
    const details = { room, match_key: JSON.stringify(target) };
    window.confirm = () => true;
    let reloads = 0;
    inject('location', { href: window.location.href, origin: window.location.origin,
        pathname: window.location.pathname, reload() { reloads++; } });
    assert.equal(await n.ensureRoomCompatibility(details), false);
    assert.equal(reloads, 1);
    assert.equal(Dedicated.parseInvite(window.location).room, room);
    n.restoreTemporaryCompatibilitySettings();
    history.replaceState = () => { throw new Error('not allowed'); };
    assert.equal(await n.ensureRoomCompatibility(details), false);
    assert.equal(reloads, 1);
    assert.match(app.rivetsData.lblError, /preserve the room invitation/);
});

test('only adjustable differences prompt for changes, with bounded diagnostics for malformed peers', async t => {
    const { n, app } = fixture(t);
    assert.equal(n.roomCompatibility(null), null);
    assert.deepEqual(n.automaticCompatibilityDifferences({ match_key: n.matchmakingKey() }), []);
    const target = n.compatibilityHello();
    target.build_id = 'X'.repeat(300);
    delete target.config;
    const errors = n.compatibilityError(n.compatibilityDifferences(target));
    assert.match(errors, /X{177}\.\.\./);
    assert.match(errors, /core mode differs .* vs missing/);
    assert.deepEqual(n.automaticCompatibilityDifferences({ match_key: JSON.stringify(target) }), []);
    const cheats = n.compatibilityHello();
    cheats.config.cheats = {};
    window.confirm = () => true;
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(cheats) }), true);
    assert.deepEqual(app.rivetsData.cheats, []);
    assert.equal(n.compatibilityHello().config.gfx_plugin, 'glide64');
});

test('room cheats can be applied and restored before local cheats are initialized', async t => {
    const { n, app, saves } = fixture(t);
    delete app.rivetsData.cheats;
    const offer = n.compatibilityHello();
    offer.config.cheats = [{ address: 16, value: 3 }];
    window.confirm = () => true;
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(offer) }), true);
    assert.deepEqual(saves.at(-1), [
        { name: 'Netplay room cheat', address: 16, value: 3, active: true }
    ]);
    n.disconnect(true);
    assert.deepEqual(app.rivetsData.cheats, []);
});

test('the first settings snapshot survives multiple room overrides and is consumed once on leave', async t => {
    const { n, app, saves, el } = fixture(t);
    const data = app.rivetsData;
    data.ricePlugin = true;
    data.cheats = [{ name: 'One', address: 1, value: 2, active: true },
        { name: 'Two', address: 2, value: 3, active: false }];
    const original = structuredClone(data.cheats);
    const target = n.compatibilityHello();
    target.config.gfx_plugin = 'angrylion';
    target.config.cheats = [{ address: 2, value: 3 }, { address: 4, value: 5 }];
    const prompts = [];
    window.confirm = message => { prompts.push(message); return true; };
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(target) }), true);
    assert.match(prompts[0], /video plugin to angrylion.*2 codes/);
    assert.equal(data.pluginTemp, 'angry');
    assert.deepEqual(saves[0].map(c => c.active), [false, true, true]);
    target.config.gfx_plugin = 'glide64';
    target.config.cheats = [{ address: 4, value: 5 }];
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(target) }), true);
    assert.equal(data.pluginTemp, 'glide');
    assert.match(prompts[1], /1 code /);
    n.applyNegotiatedInputDelay(14);
    n.disconnect(true);
    assert.equal(data.pluginTemp, 'rice');
    assert.deepEqual(data.cheats, original);
    assert.deepEqual(saves.at(-1), original);
    assert.equal(el('InputDelay').value, '6');
    assert.equal(localStorage.getItem('n64wasm-ricePlugin'), 'true');
    assert.equal(localStorage.getItem('n64wasm-forceAngry'), 'false');
    assert.equal(n.restoreTemporaryCompatibilitySettings(), false);
});

test('declining a room restart restores the original delay and clears the join watchdog', async t => {
    const { n, load, el, tick, failures, loading } = fixture(t);
    await load();
    const target = n.compatibilityHello();
    target.config.input_delay = 10;
    target.config.gfx_plugin = 'rice';
    window.confirm = () => false;
    await n.joinAvailableRoom({ room, input_delay: 10, match_key: JSON.stringify(target) });
    assert.equal(n.inputDelay, 6);
    assert.equal(el('InputDelay').value, '6');
    assert.equal(n.transport, null);
    assert.equal(loading.at(-1), 'done');
    assert.match(el('RoomListStatus').textContent, /cancelled/);
    tick(45000);
    assert.deepEqual(failures, []);
});

test('direct compatibility restart needs no dedicated invitation and leaving restores the old plugin', async t => {
    const { n, load, inject, app } = fixture(t);
    await load();
    n.setMode('serverless');
    const target = n.compatibilityHello();
    target.config.gfx_plugin = 'rice';
    let reloads = 0;
    inject('location', { reload() { reloads++; } });
    window.confirm = () => true;
    delete app.saveCheats;
    delete app.rivetsData.cheats;
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(target) }), false);
    assert.equal(reloads, 1);
    assert.equal(app.rivetsData.pluginTemp, 'rice');
    n.disconnect(true);
    assert.equal(app.rivetsData.pluginTemp, 'glide');
    assert.deepEqual(app.rivetsData.cheats, []);
});

test('a room omitting its cheat list can still negotiate video before local cheats are available', async t => {
    const { n, app } = fixture(t);
    delete app.rivetsData.cheats;
    delete app.saveCheats;
    const target = n.compatibilityHello();
    target.config.gfx_plugin = 'rice';
    delete target.config.cheats;
    window.confirm = () => true;
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(target) }), true);
    const { config } = n.compatibilityHello();
    assert.equal(config.gfx_plugin, 'rice');
    assert.deepEqual(config.cheats, []);
});

test('temporary settings restore the negotiated delay without a mounted input or cheat persistence', async t => {
    const { n, app, el } = fixture(t);
    delete app.saveCheats;
    el('InputDelay').remove();
    n.applyNegotiatedInputDelay(9);
    const target = n.compatibilityHello();
    target.config.cheats = [{ address: 1, value: 2 }];
    window.confirm = () => true;
    assert.equal(await n.ensureRoomCompatibility({ match_key: JSON.stringify(target) }), true);
    assert.equal(app.rivetsData.cheats[0].active, true);
    n.applyNegotiatedInputDelay(18);
    assert.equal(n.restoreTemporaryCompatibilitySettings(), true);
    assert.deepEqual(app.rivetsData.cheats, []);
    assert.equal(n.compatibilityHello().config.input_delay, 9);
});

test('storage denial, malformed snapshots and malformed match keys never inject settings', t => {
    const { n, app, inject, el } = fixture(t);
    for (const key of [null, '{', 'null', '42'])
        assert.deepEqual(n.automaticCompatibilityDifferences({ match_key: key }), []);
    sessionStorage.setItem(n.temporaryCompatibilityKey, '{');
    assert.equal(n.restoreTemporaryCompatibilitySettings(), false);
    assert.deepEqual(app.rivetsData.cheats, []);
    sessionStorage.setItem(n.temporaryCompatibilityKey,
        JSON.stringify({ forceAngry: true, inputDelay: 'bad', cheats: {} }));
    assert.equal(n.restoreTemporaryCompatibilitySettings(), true);
    assert.equal(app.rivetsData.pluginTemp, 'angry');
    assert.deepEqual(app.rivetsData.cheats, []);
    assert.equal(el('InputDelay').value, '6');
    inject('sessionStorage', { getItem() { throw new Error('denied'); } });
    assert.equal(n.captureTemporaryCompatibilitySettings(), false);
    assert.equal(n.restoreTemporaryCompatibilitySettings(), false);
    globalThis.sessionStorage = undefined;
    assert.equal(n.captureTemporaryCompatibilitySettings(), false);
    n.applyNegotiatedInputDelay(20);
    n.restoreRoomInputDelay();
    assert.equal(n.inputDelay, 6);
});

test('a stale browser cache result cannot enable a replacement row for a different ROM', async t => {
    const { n, app, tick, sockets, el } = fixture(t);
    const cached = Promise.withResolvers();
    app.hasCachedRomHash = () => cached.promise;
    window.ROMLIST = [{ title: 'Game', url: 'games/demo.z64' }];
    n.showPanel();
    tick(1);
    const list = sockets[0];
    list.open();
    const row = { room, players: 1, max_players: 2, game_name: 'Custom', rom_hash: romHash };
    list.receive('room_list', { rooms: [row] });
    const stale = el('RoomList').querySelector('button');
    assert.equal(stale.disabled, true);
    app.hasCachedRomHash = async () => false;
    list.receive('room_list', { rooms: [{ ...row, rom_hash: digest('other') },
        { ...row, room: 18, game_name: 'Demo' }, { ...row, room: 19, rom_available: true }, {}] });
    cached.resolve(true);
    await cached.promise;
    const buttons = [...el('RoomList').querySelectorAll('button')];
    assert.deepEqual(buttons.map(b => b.textContent), ['ROM needed', 'Load & Join', 'Load & Join']);
    assert.equal(stale.disabled, true);
    app.hasCachedRomHash = async () => true;
    list.receive('room_list', { rooms: [row] });
    await Promise.resolve();
    assert.equal(el('RoomList').querySelector('button').disabled, false);
    assert.equal(n.availableRooms.get(room).rom_hash, romHash);
});

test('room discovery handles bad data, timeout, reconnection, and stops polling in direct mode', async t => {
    const { n, el, sockets, tick, load } = fixture(t);
    await load();
    n.showPanel();
    tick(1);
    const first = sockets[0];
    first.open();
    assert.equal(first.sent[0].type, 'room_list_request');
    assert.equal(JSON.parse(first.sent[0].match_key).rom_hash, romHash);
    first.onmessage({ data: 'not json' });
    assert.match(el('RoomListStatus').textContent, /invalid room list/);
    tick(5000);
    assert.equal(first.sent.length, 2);
    tick(5000);
    assert.match(el('RoomListStatus').textContent, /timed out/);
    first.onerror({});
    assert.match(el('RoomListStatus').textContent, /Could not reach/);
    first.onclose({});
    tick(5000);
    const second = sockets.at(-1);
    assert.notEqual(second, first);
    second.open();
    second.receive('error', { message: 'Unavailable' });
    assert.equal(el('RoomListStatus').textContent, 'Unavailable');
    second.receive('error');
    second.receive('unknown');
    assert.equal(el('RoomListStatus').textContent, 'Room list failed.');
    second.receive('room_list', { rooms: [
        { room, players: 1, max_players: 2, approval_required: true, compatible: false },
        { room: 18, players: 1, max_players: 3, rom_hash: digest('different'), status: 'running' },
        { room: 19, room_name: 'Final', players: 1, max_players: 2 }
    ] });
    const [request, unavailable, available] = el('RoomList').querySelectorAll('button');
    assert.equal(available.textContent, 'Join');
    assert.equal(available.disabled, false);
    assert.match(el('RoomList').textContent, /Final  #19/);
    assert.equal(request.textContent, 'Request Join');
    assert.match(request.title, /setting differs/);
    assert.equal(unavailable.disabled, true);
    edit(el('Mode'), 'serverless');
    tick(15000);
    assert.equal(second.readyState, 3);
    assert.equal(n.roomListSocket, null);
    assert.equal(sockets.at(-1), second);
});

test('discovery recovers from a transport-construction exception and a closed socket', t => {
    const { n, tick, inject, el, sockets } = fixture(t);
    const Relay = globalThis.N64DedicatedNetplayTransport;
    inject('N64DedicatedNetplayTransport', class extends Relay {
        constructor() { throw new Error('WebSocket unavailable'); }
    });
    n.showPanel();
    tick(1);
    assert.match(el('RoomListStatus').textContent, /WebSocket unavailable/);
    globalThis.N64DedicatedNetplayTransport = Relay;
    tick(5000);
    const peer = sockets.at(-1);
    const open = peer.onopen;
    peer.close();
    open();
    assert.deepEqual(peer.sent, []);
    peer.onclose({});
    assert.equal(n.roomListSocket, null);
});

test('room discovery accepts a matching invitation and attaches the already loaded game', async t => {
    const { n, load, sockets, el, tick } = fixture(t);
    await load();
    n.showPanel();
    tick(1);
    const list = sockets[0];
    list.open();
    n.joinDedicatedInvitation({ room, serverUrl: 'https://unit.invalid/netplay' });
    assert.equal(list.readyState, 3);
    const invited = sockets.at(-1);
    invited.open();
    invited.receive('room_info', { room, players: 1, max_players: 2, rom_hash: romHash, input_delay: 6 });
    await Promise.resolve();
    assert.equal(n.pendingDedicatedInvite, null);
    assert.equal(n.room, room);
    assert.equal(n.state, 'connecting');
    assert.equal(list.readyState, 3);
    assert.notEqual(n.transport, invited);
    assert.equal(el('RoomId').value, '17');
    n.joinDedicatedInvitation({ room: 9 });
    assert.equal(n.room, room);
});

test('room-list buttons handle catalog fallback, busy loaders, missing ROMs and cancelled joins', async t => {
    const { n, app, el, failures, inject, loads } = fixture(t);
    const catalog = [];
    window.ROMLIST = [{}, { title: 'Demo', url: 'demo.n64' }];
    inject('fetch', async (url, options) => {
        catalog.push([url, options.signal]);
        return new Response(rom);
    });
    const details = { room, game_name: 'Demo', players: 1, max_players: 3 };
    n.renderRoomList([details]);
    el('RoomList').querySelector('td').click();
    assert.equal(n.joinProgressActive, false);
    const loaded = Promise.withResolvers();
    const load = app.LoadEmulator;
    app.LoadEmulator = bytes => { loaded.resolve(); return load(bytes); };
    el('RoomList').querySelector('button').click();
    await loaded.promise;
    assert.equal(catalog[0][0], 'https://unit.invalid/demo.n64');
    assert.ok(catalog[0][1] instanceof AbortSignal);
    assert.equal(app.romSource, 'catalog');
    assert.equal(app.rom_display_name, 'Demo');
    assert.equal(app.rom_name, 'demo.n64');
    assert.equal(n.pendingRoomJoin.room, room);
    n.cancelPendingRomJoin();
    await n.joinAvailableRoom({ ...details, rom_hash: romHash });
    assert.equal(catalog[1][0], catalog[0][0]);
    assert.deepEqual(loads, [rom, rom]);
    n.cancelPendingRomJoin();
    await n.joinAvailableRoom({ room, rom_hash: romHash });
    assert.match(failures.pop(), /not cached/);
    app.beginRomLoad = () => false;
    await n.joinAvailableRoom({ room, rom_hash: romHash });
    assert.equal(n.pendingRoomJoin, null);
    await n.joinAvailableRoom({ room });
    assert.match(failures.at(-1)[1], /custom ROM/);
    await n.joinAvailableRoom(null);
    assert.equal(n.joinProgressActive, false);
    const cancelled = n.joinAvailableRoom(details);
    n.disconnect(true);
    await cancelled;
    assert.equal(catalog.length, 2);
});

test('ROM downloads distinguish encoded length from the decoded stream size', async t => {
    const { n } = fixture(t);
    const response = headers => new Response(rom, { headers: { 'content-length': '2', ...headers } });
    const decoded = response({ 'content-encoding': 'gzip' });
    assert.deepEqual(await n.readRomDownload(decoded, 'Demo'), rom);
    const cors = response();
    Object.defineProperty(cors, 'type', { value: 'cors' });
    assert.deepEqual(await n.readRomDownload(cors, 'Demo'), rom);
    await assert.rejects(n.readRomDownload(response(), 'Demo'), /server promised/);
    await assert.rejects(n.readRomDownload(response({ 'content-encoding': 'identity' }), 'Demo'),
        /server promised/);
});

test('a successful catalog handoff preserves the pending room until the emulator starts', async t => {
    const { n, app, load } = fixture(t);
    window.ROMLIST = [{ title: 'Demo', url: 'demo.n64' }];
    app.getCachedRomBySourceUrl = async () => ({ bytes: rom });
    await n.joinAvailableRoom({ room, game_name: 'Demo', rom_hash: romHash });
    assert.equal(app.romSource, 'catalog-cache');
    assert.equal(n.pendingRoomJoin.rom_hash, romHash);
    n.cancelPendingRomJoin();
    await n.joinAvailableRoom({ room, game_name: 'Demo' });
    assert.equal(n.pendingRoomJoin.room, room);
    await load();
    assert.equal(n.transport.readyState, 0);
    assert.equal(n.room, room);
});

test('a downloaded ROM must match the pending join before opening its room', async t => {
    const { n, app, loads, load, failures } = fixture(t);
    app.getCachedRomByHash = async () => ({ bytes: rom, fileName: 'cache.n64', displayName: 'Demo' });
    await n.joinAvailableRoom({ room, rom_hash: digest('wrong') });
    await load();
    assert.match(failures[0][1], /does not match room/);
    assert.equal(n.transport, null);
    assert.deepEqual(loads, [rom]);
});

test('a verified cached ROM resumes a dedicated join and consumes the pending room once', async t => {
    const { n, app, loads } = fixture(t);
    app.getCachedRomByHash = async () => ({ bytes: rom, sourceUrl: 'games/demo.n64', shareable: true });
    await n.joinAvailableRoom({ room, rom_hash: romHash, game_name: 'Demo' });
    assert.equal(app.romSourceUrl, 'games/demo.n64');
    assert.equal(app.rom_name, 'Demo.z64');
    await n.prepareCompatibility(loads[0]);
    n.onEmulatorLoaded();
    assert.equal(n.room, room);
    assert.equal(n.pendingRoomJoin, null);
    assert.equal(n.state, 'connecting');
});

test('a cancelled catalog lookup neither boots a cached game nor surfaces a late failure', async t => {
    const { n, app, failures, loads } = fixture(t);
    window.ROMLIST = [{ title: 'Demo', url: 'demo.z64' }];
    for (const failure of [false, true]) {
        const cache = Promise.withResolvers();
        app.getCachedRomBySourceUrl = () => cache.promise;
        const joining = n.joinAvailableRoom({ room, game_name: 'Demo' });
        await Promise.resolve();
        assert.equal(app.romLoadInProgress, true);
        n.disconnect(true);
        if (failure) cache.reject(new Error('cache closed'));
        else cache.resolve({ bytes: rom });
        await joining;
        assert.equal(app.romLoadInProgress, false);
    }
    assert.deepEqual(loads, []);
    assert.deepEqual(failures, []);
});

test('a room without a game title uses safe names for cached bytes and a helpful missing-ROM error', async t => {
    const { n, app, failures, loads } = fixture(t);
    await n.joinAvailableRoom({ room, game_name: 'Demo' });
    assert.match(failures[0][1], /uses Demo/);
    await n.joinAvailableRoom({ room });
    assert.match(failures[1][1], /uses a custom ROM/);
    app.getCachedRomByHash = async () => ({ bytes: rom });
    await n.joinAvailableRoom({ room, rom_hash: romHash });
    assert.deepEqual(loads, [rom]);
    assert.equal(app.rom_name, 'netplay-game.z64');
    assert.equal(app.rom_display_name, 'Netplay game');
});

test('disconnect during cached ROM lookup or a pending fetch prevents a stale launch', async t => {
    const { n, app, inject, loads } = fixture(t);
    const details = { room, rom_hash: romHash, rom_available: true };
    const cache = Promise.withResolvers();
    app.getCachedRomByHash = () => cache.promise;
    const first = n.joinAvailableRoom(details);
    await Promise.resolve();
    n.disconnect(true);
    cache.resolve({ bytes: rom });
    await first;
    assert.equal(n.pendingRoomJoin, null);
    delete app.getCachedRomByHash;
    const request = Promise.withResolvers();
    const fetching = Promise.withResolvers();
    inject('fetch', url => { fetching.resolve(url); return request.promise; });
    const second = n.joinAvailableRoom(details);
    assert.equal(await fetching.promise, `https://unit.invalid/netplay/roms/${romHash}`);
    n.disconnect(true);
    request.resolve(new Response(rom));
    await second;
    assert.deepEqual(loads, []);
    assert.equal(n.pendingRoomJoin, null);
});

test('disconnect after response headers but before the final chunk prevents a stale ROM load', async t => {
    const { n, loads, inject } = fixture(t);
    const requested = Promise.withResolvers();
    const chunk = Promise.withResolvers();
    const body = { getReader: () => ({
        read() { requested.resolve(); return chunk.promise; }
    }) };
    inject('fetch', async () => ({ ok: true, headers: new Headers(), body }));
    const pending = n.joinAvailableRoom({ room, rom_hash: romHash, rom_available: true });
    await requested.promise;
    n.disconnect(true);
    chunk.resolve({ done: true });
    await pending;
    assert.deepEqual(loads, []);
    assert.equal(n.pendingRoomJoin, null);
});

test('shared ROM download checks length, reports progress and cancels a stalled stream', async t => {
    const { n, app, loading, loads, tick, inject, failures } = fixture(t);
    const details = { room, rom_hash: romHash, rom_available: true, game_name: 'Demo' };
    inject('fetch', async () => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(rom.subarray(0, 1));
            controller.enqueue(rom.subarray(1));
            controller.close();
        }
    }), { headers: { 'content-length': '4' } }));
    await n.joinAvailableRoom(details);
    assert.deepEqual(loads, [rom]);
    assert.equal(app.romSource, 'netplay-cache');
    assert.ok(loading.some(status => /1 B \/ 4 B.*remaining/.test(status[2])));
    globalThis.fetch = async () => new Response(rom, { headers: { 'content-length': '5' } });
    await n.joinAvailableRoom(details);
    assert.match(failures.pop(), /promised 5 B/);
    globalThis.fetch = async () => Response.json({ error: 'expired' }, { status: 410 });
    await n.joinAvailableRoom(details);
    assert.match(failures.pop(), /HTTP 410 \(expired\)/);
    globalThis.fetch = async () => Response.json({}, { status: 404 });
    await n.joinAvailableRoom(details);
    assert.match(failures.pop(), /HTTP 404\./);
    globalThis.fetch = async () => { throw new Error('offline'); };
    await n.joinAvailableRoom(details);
    assert.match(failures.pop(), /unit.invalid: offline/);
    let cancelled = false;
    const stream = new ReadableStream({ cancel() { cancelled = true; } });
    const stalled = n.readRomDownload(new Response(stream), 'Demo');
    tick(30000);
    await assert.rejects(stalled, /no data for 30 seconds/);
    assert.equal(cancelled, true);
    assert.deepEqual(loads, [rom]);
});

test('an invalid relay address cannot create a list socket or join a room', async t => {
    const { n, failures, el, load, sockets, tick } = fixture(t);
    el('ServerUrl').value = 'http://insecure.invalid';
    await load();
    n.showPanel();
    tick(1);
    assert.match(el('RoomListStatus').textContent, /valid secure server/);
    await n.connectDedicated('client', room);
    assert.equal(n.connectInProgress, false);
    assert.match(failures.at(-1)[1], /Could not open.*Invalid endpoint/);
    assert.deepEqual(sockets, []);
    n.sendQualityProbe();
    assert.equal(n.qualityPings.size, 0);
});

test('input delay uses the configured value until there are session players', async t => {
    const { n } = await lobby(t, 'host', [1]);
    assert.deepEqual(n.sessionPlayers, []);
    assert.equal(n.recommendedInputDelay(), n.inputDelay);
    n.disconnect(true);
    assert.equal(n.recommendedInputDelay(), n.inputDelay);
});

test('quality probes ignore duplicate, expired, malformed and departed player reports', async t => {
    const { n, peer, tick, el } = await lobby(t, 'host', [1, 2, 3]);
    const pong = id => peer.receive('latency_pong', { id });
    n.debugPackets = true;
    tick(40);
    pong(1);
    pong(1);
    tick(1960);
    tick(120);
    pong(2);
    assert.deepEqual(peer.messages('quality_report'), [
        { type: 'quality_report', rtt_ms: 40, jitter_ms: 0 },
        { type: 'quality_report', rtt_ms: 120, jitter_ms: 20 }
    ]);
    for (const report of [{ player: 4, rtt_ms: 1, jitter_ms: 1 },
        { player: 2, rtt_ms: '1', jitter_ms: 2 }, { player: 2, rtt_ms: 1 }])
        peer.receive('quality_report', report);
    assert.equal(n.connectionQuality.size, 1);
    peer.receive('quality_report', { player: 2, rtt_ms: 99.5, jitter_ms: -3 });
    peer.receive('quality_report', { player: 3, rtt_ms: 300, jitter_ms: 4 });
    assert.match(el('PlayerRoster').textContent, /100 ms±0 ms jitter · good/);
    assert.match(n.connectionStatsText(), /P1: 120 ms RTT.*\nP2: 100 ms RTT.*\nP3: 300 ms RTT/);
    peer.receive('room_started', { room, player_slots: [1, 2], status: 'running' });
    assert.equal(n.connectionQuality.has(3), false);
    assert.equal(n.recommendedInputDelay(), 12);
    for (let i = 0; i < 7; i++) tick(2000);
    pong(3);
    assert.equal(peer.messages('quality_report').length, 2);
    n.disconnect(true);
    const count = peer.sent.length;
    tick(4000);
    assert.equal(peer.sent.length, count);
    assert.equal(n.qualityPings.size, 0);
});

test('dedicated join validation rejects missing or invalid prerequisites before opening a peer', async t => {
    const { n, app, el, sockets } = fixture(t);
    const reject = async (role, selection, reason) => {
        await n.connectDedicated(role, selection);
        assert.match(app.rivetsData.lblError, reason);
        assert.equal(n.transport, null);
    };
    await reject('host', null, /Load a ROM/);
    n.onEmulatorLoaded();
    await reject('auto', null, /hashing is unavailable/);
    await n.prepareCompatibility(rom);
    el('ServerUrl').value = '';
    await reject('host', null, /URL is required/);
    el('ServerUrl').value = 'unit.invalid/netplay';
    for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1])
        await reject('client', id, /numeric room ID/);
    for (const delay of ['1.5', '-1', '31']) {
        el('InputDelay').value = delay;
        await reject('host', null, /Input delay/);
    }
    el('InputDelay').value = '2';
    el('MaxPlayers').value = '';
    await reject('host', null, /Room size/);
    el('MaxPlayers').value = '3';
    el('RoomName').value = 'Bad!';
    await reject('host', null, /Room names/);
    await reject('client', { room, rom_hash: digest('other') }, /different ROM/);
    assert.equal(sockets.length, 0); // The drawer remains closed.
});

test('cancelled host preparation cannot replace a newer client and duplicate opens send one join', async t => {
    const { n, peer, el, sockets } = await lobby(t);
    n.disconnect(true);
    el('RoomName').value = 'Private';
    const stale = n.connectDedicated('host');
    n.disconnect(true);
    await n.connectDedicated('client', { room, input_delay: 3, rom_hash: romHash });
    const client = n.transport;
    await stale;
    await n.connectDedicated('client', 22);
    assert.equal(n.transport, client);
    assert.equal(sockets.at(-1), client);
    assert.equal(peer.readyState, 3);
    client.open();
    client.onopen();
    assert.equal(client.sent.length, 1);
    assert.equal(client.sent[0].room, room);
    assert.equal(client.sent[0].create, false);
    assert.equal(JSON.parse(client.sent[0].match_key).config.input_delay, 3);
    assert.equal(client.binaryType, 'arraybuffer');
});

test('an already-open peer replaced before its microtask cannot reopen, close or fail the new session', async t => {
    const { n, el, load } = fixture(t);
    await load();
    const stale = new Peer();
    stale.open();
    n.beginTransportSession('host', stale);
    const close = stale.onclose;
    n.disconnect(true);
    el('RoomName').value = 'Match';
    await n.connectDedicated('auto');
    const current = n.transport;
    current.open();
    const sent = current.sent[0];
    assert.equal(sent.matchmake, true);
    assert.equal(sent.create, false);
    assert.equal(sent.room_name, 'Match');
    assert.equal(sent.game_name, 'Demo');
    assert.equal(sent.rom_hash, romHash);
    stale.onopen();
    close({ code: 1006 });
    stale.onerror({ error: new Error('late') });
    assert.equal(n.transport, current);
    assert.equal(n.state, 'connected');
    assert.equal(current.sent.length, 1);
});

test('transport errors surface the right failure and abnormal join closes restore local controls', async t => {
    const { n, load, app, failures, el } = fixture(t);
    await load();
    await n.connectDedicated('client', room);
    n.transport.onclose({ code: 1013, reason: 'capacity' });
    assert.match(failures[0][1], /1013.*capacity/);
    await n.connectDedicated('client', room);
    n.transport.onclose();
    assert.match(failures[1][1], /connection closed before the match finished joining\.$/);
    assert.equal(n.state, 'idle');
    assert.equal(el('CreateHost').disabled, false);
    for (const [mode, event, reason] of [
        ['dedicated', { error: new Error('offline') }, /WebSocket transport error: offline/],
        ['dedicated', {}, /WebSocket transport error\./],
        ['dedicated', undefined, /WebSocket transport error\./],
        ['serverless', {}, /WebRTC transport error/]
    ]) {
        const peer = new Peer(mode);
        n.beginTransportSession('host', peer);
        peer.onerror(event);
        assert.equal(n.state, 'error');
        assert.match(app.rivetsData.lblError, reason);
        peer.onclose({});
        assert.equal(n.state, 'error');
        assert.equal(n.transport, null);
    }
});

test('losing a lobby resumes local play but losing a running match keeps the emulator paused', async t => {
    const { n, peer, enabled, el } = await lobby(t, 'client');
    peer.receive('room_update', { room, player_slots: [1, 2], wait_for_full: true, max_players: 3 });
    assert.match(el('LobbyHint').textContent, /1 more player\b/);
    edit(el('RoomName'), 'Guest', 'input');
    n.updateRoomSettings();
    assert.deepEqual(peer.messages('room_settings'), []);
    const leave = el('Disconnect');
    leave.click();
    assert.equal(leave.disabled, true);
    peer.onclose({});
    assert.equal(leave.disabled, false);
    assert.equal(leave.getAttribute('aria-label'), 'Leave game');
    assert.equal(n.state, 'idle');
    assert.deepEqual(enabled, [1, 0]);
    const next = new Peer('serverless');
    n.beginTransportSession('client', next, room);
    next.open();
    next.receive('room_join', { room, role: 'client', player: 2, player_slots: [1, 2] });
    next.receive('room_started', { room, player_slots: [1, 2] });
    next.receive('resume', { player: 1, initial: true, frame: 0, input_delay: 10 });
    next.onclose({});
    assert.equal(n.state, 'paused');
    assert.equal(n.inputDelay, 2);
    assert.equal(n.sendJson({ type: 'pause' }), false);
    assert.deepEqual(enabled, [1, 0, 1]);
    n.disconnect(true);
    assert.deepEqual(enabled, [1, 0, 1, 0]);
});

test('malformed control data, unknown messages and server errors stop the session with a reason', async t => {
    const { n, peer, app, el } = await lobby(t);
    for (const [data, reason] of [['{', /malformed JSON/], ['{"type":"extra"}', /Unknown.*extra/],
        ['{"type":"error"}', /Coordinator\/peer error/], ['{"type":"error","message":"busy"}', /busy/]]) {
        peer.onmessage({ data });
        assert.equal(n.state, 'error');
        assert.match(app.rivetsData.lblError, reason);
        assert.match(el('Status').textContent, reason);
    }
});

test('join approval and role transfer restrict decisions and slot swaps to the current host', async t => {
    const { n, peer, el, tick } = await lobby(t, 'host', [1, 3]);
    const roster = el('PlayerRoster');
    for (const request of [{ request_id: 1.5, player_name: 'Kai' }, { request_id: 1, player_name: '<bad>' }])
        peer.receive('join_request', request);
    n.decideJoinRequest(1, true);
    assert.equal(n.pendingJoinRequests.size, 0);
    for (const id of [1, 2]) peer.receive('join_request', { request_id: id, player_name: '  Kai  ' });
    assert.match(roster.textContent, /Kaiwants to join/);
    assert.match(document.getElementById('mobileNetplayButton').textContent, /2 requests/);
    roster.querySelector('[data-join-approved="false"]').click();
    peer.receive('join_resolved', { request_id: 1, approved: false });
    roster.querySelector('[data-join-approved="true"]').click();
    assert.deepEqual(peer.messages('join_decision'), [
        { type: 'join_decision', request_id: 1, approved: false },
        { type: 'join_decision', request_id: 2, approved: true }
    ]);
    edit(roster.querySelector('[data-move-player="3"]'), '3');
    assert.deepEqual(peer.messages('player_move'), []);
    const select = roster.querySelector('[data-move-player="3"]');
    select.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    peer.receive('quality_report', { player: 3, rtt_ms: 17, jitter_ms: 2 });
    assert.equal(select.isConnected, true);
    edit(select, '1');
    select.dispatchEvent(new window.Event('focusout', { bubbles: true }));
    tick(1);
    assert.deepEqual(peer.messages('player_move'), [{ type: 'player_move', player: 3, target: 1 }]);
    for (const [from, to] of [[2, 1], [3, 1.5], [1, 0], [1, 4]]) n.movePlayer(from, to);
    peer.receive('player_assignment', { room, player: 3 });
    assert.equal(n.role, 'client');
    assert.equal(n.pendingJoinRequests.size, 0);
    n.movePlayer(3, 1);
    n.decideJoinRequest(2, false);
    peer.receive('join_request', { request_id: 3, player_name: 'Kai' });
    assert.equal(n.pendingJoinRequests.size, 0);
    assert.equal(peer.messages('player_move').length, 1);
    assert.equal(peer.messages('join_decision').length, 2);
    peer.receive('player_assignment', { room, player: 1 });
    n.movePlayer(1, 2);
    assert.match(n.app.rivetsData.lblError, /only be swapped/);
    assert.equal(peer.messages('player_move').length, 1);
});

test('roster refreshes retain keyboard focus until the selected request disappears', async t => {
    const { n, peer, el } = await lobby(t, 'host', [1, 2, 3]);
    n.showPanel();
    const roster = el('PlayerRoster');
    const action = () => roster.querySelector('[data-join-approved="false"]');
    const editName = () => roster.querySelector('[data-edit-player-name]');
    edit(el('MaxPlayers'), '2');
    assert.equal(n.validateRoomInputs(), null);
    assert.match(el('MaxPlayers').validationMessage, /excluded/);
    edit(el('MaxPlayers'), '4');
    editName().focus();
    peer.receive('join_request', { request_id: 9, player_name: 'Sam' });
    assert.equal(document.activeElement, editName());
    action().focus();
    peer.receive('quality_report', { player: 2, rtt_ms: 40, jitter_ms: 3 });
    assert.equal(document.activeElement, action());
    peer.receive('join_resolved', { request_id: 9, approved: false });
    assert.equal(document.activeElement, el('ClosePanel'));
    edit(roster.querySelector('[data-move-player="2"]'), '3');
    n.movePlayer(1, 2);
    assert.deepEqual(peer.messages('player_move'), [
        { type: 'player_move', player: 2, target: 3 },
        { type: 'player_move', player: 1, target: 2 }
    ]);
});

test('a rejected pending request never enters a room or starts the emulator', async t => {
    const { n, load, enabled, failures } = fixture(t);
    await load();
    await n.connectDedicated('client', room);
    const peer = n.transport;
    peer.open();
    peer.receive('join_pending', { request_id: 'bad' });
    assert.equal(n.state, 'connected');
    peer.receive('join_pending', { request_id: 4 });
    peer.receive('join_resolved', { request_id: null, approved: false });
    assert.equal(n.state, 'awaiting_approval');
    peer.receive('join_resolved', { request_id: 4, approved: false });
    assert.match(failures[0][1], /host declined/);
    assert.equal(n.state, 'idle');
    assert.deepEqual(enabled, []);
});

test('a mobile guest cannot edit host settings and sees a specific refusal when approval fails', async t => {
    const { n, load, el, app } = fixture(t, { mobile: true });
    await load();
    n.beginPlayerNameEdit(null);
    n.updateRoomSettings();
    n.armJoinWatchdog();
    assert.equal(n.joinWatchdogTimer, null);
    const peer = new Peer();
    n.beginTransportSession('client', peer, room);
    peer.open();
    peer.receive('join_pending', { request_id: 7, room, status: 'running' });
    assert.equal(n.roomStatus, 'running');
    peer.receive('join_resolved', { request_id: 7, approved: false, message: 'Invitation only' });
    assert.match(app.rivetsData.lblError, /Invitation only/);
    assert.equal(el('Dock').hidden, true);
    n.disconnect(true);
    await n.connectDedicated('client', room);
    n.transport.onclose({});
    assert.equal(n.state, 'idle');
    assert.doesNotMatch(app.rivetsData.lblError, /close code|Server reason/);
});

test('a room restart and coordinator update remove departed players and release the last host', async t => {
    const { n, peer, enabled } = await running(t);
    peer.receive('room_update', { room, player_slots: [1, 2], status: 'running', input_delay: 5 });
    assert.equal(n.inputDelay, 2);
    assert.equal(n.roomInputDelay, 5);
    peer.receive('room_join', { room, player: 1, role: 'host', player_slots: [1], status: 'lobby' });
    assert.equal(n.state, 'lobby');
    assert.deepEqual(enabled, [1, 0]);
    assert.deepEqual(n.roomPlayers, [1]);
});

test('room membership ignores stale updates, validates assignments and preserves valid names', async t => {
    const { n, peer, enabled, el } = await lobby(t, 'host', [1]);
    assert.deepEqual(enabled, []);
    assert.match(el('Status').textContent, /game continues/);
    peer.receive('room_update', { room, player_slots: [2, 1], room_name: 'Race', hidden: true,
        wait_for_full: true, approval_required: true, max_players: 4, input_delay: 4,
        player_list: [null, { player: 1, name: 'Sky' }, { player: 2, name: '<invalid>' }] });
    assert.deepEqual([...n.roomPlayerNames], [[1, 'Sky'], [2, 'Player_2']]);
    assert.deepEqual(enabled, [1]);
    assert.equal(el('RoomName').value, 'Race');
    assert.equal(el('RoomHidden').checked, true);
    assert.equal(el('ApprovalRequired').checked, true);
    assert.match(el('LobbyHint').textContent, /2 more players/);
    for (const player of [0, 2.5, 5]) peer.receive('player_assignment', { room, player });
    for (const type of ['room_update', 'room_started', 'player_assignment'])
        peer.receive(type, { room: 99, player_slots: [1, 2, 3], player: 2 });
    for (const slots of [null, [], [1, 1], [1, 5], [1, 0], [1, 2.5], [1, 2, 3, 4, 5], [2]])
        peer.receive('room_update', { room, player_slots: slots });
    assert.equal(n.player, 1);
    assert.equal(n.state, 'lobby');
    assert.deepEqual(n.roomPlayers, [1, 2]);
    peer.receive('room_update', { room, player_slots: [1], input_delay: 31, max_players: 1 });
    assert.equal(n.inputDelay, 4);
    assert.equal(n.maxPlayers, 4);
    assert.equal(n.roomPlayerNames.get(1), 'Sky');
    assert.deepEqual(enabled, [1, 0]);
});

test('invalid room, player and start lists cannot grant a client a slot', async t => {
    const { n, load, app, enabled } = fixture(t);
    await load();
    const peer = new Peer();
    n.beginTransportSession('client', peer, room);
    peer.open();
    for (const wrong of [0, 1.2, 19])
        peer.receive('room_join', { room: wrong, player: 2, player_slots: [1, 2] });
    assert.equal(n.state, 'connected');
    peer.receive('room_join', { room, player: 2, player_slots: [2, 2] });
    assert.match(app.rivetsData.lblError, /assigned an invalid player list/);
    peer.receive('room_join', { room, player: 3, player_slots: [1, 2] });
    assert.match(app.rivetsData.lblError, /assigned an invalid player list/);
    assert.deepEqual(enabled, []);
    peer.invitationUrl = () => { throw new Error('invalid URL'); };
    peer.receive('room_join', { room, role: 'client', player: 2, player_slots: [1, 2] });
    assert.match(document.getElementById('netplayInviteStatus').textContent, /Could not generate/);
    for (const slots of [[1], [1, 3], [1, 1]]) {
        peer.receive('room_started', { room, player_slots: slots });
        assert.match(app.rivetsData.lblError, /started with an invalid player list/);
    }
    assert.deepEqual(peer.messages('hello'), []);
});

function compatible(peer, player) {
    peer.receive('hello', { ...peer.messages('hello').at(-1), player });
    peer.receive('peer_ready', { phase: 'compatibility', player });
}

test('the host gates the snapshot and resume on every remote, deduplicating readiness', async t => {
    const { n, peer, state, restores } = await started(t, 'host', [1, 2, 4]);
    assert.equal(n.state, 'handshaking');
    peer.receive('hello', { ...n.compatibilityHello(), player: 2, rom_hash: digest('different') });
    assert.equal(n.peerHellos.size, 0);
    compatible(peer, 2);
    compatible(peer, 2);
    assert.deepEqual(peer.messages('peer_ready'), []);
    peer.receive('peer_ready', { phase: 'compatibility', player: 1 });
    peer.receive('peer_ready', { phase: 'compatibility', player: 3 });
    assert.deepEqual([...n.compatibilityReady], [2]);
    compatible(peer, 4);
    await Promise.resolve();
    assert.deepEqual(peer.messages('peer_ready'), [{ type: 'peer_ready', phase: 'compatibility' }]);
    assert.deepEqual(restores, [state.length]);
    assert.equal(n.state, 'paused');
    assert.deepEqual(peer.messages('state_transfer_start'), [{ type: 'state_transfer_start',
        encoding: 'identity', bytes: 8219, uncompressed_bytes: 8219 }]);
    const packet = peer.sent.at(-1);
    assert.deepEqual([...packet.subarray(0, 8)], [78, 54, 52, 83, 7, 1, 0, 0]);
    assert.deepEqual(packet.subarray(24), state);
    const ready = { phase: 'initial_state_loaded', frame: 0, hash };
    peer.receive('peer_ready', { ...ready, player: 2 });
    assert.equal(n.state, 'paused');
    peer.receive('peer_ready', { ...ready, player: 4 });
    assert.deepEqual(peer.messages('resume'), [{ type: 'resume', frame: 0, initial: true,
        input_delay: 2, input_epoch: 1 }]);
    assert.equal(n.state, 'running');
    assert.equal(n.deltaBaseReady(), true);
    n.lastLocalHash = otherHash;
    peer.receive('peer_ready', { ...ready, player: 4 });
    assert.equal(n.state, 'running');
    assert.equal(peer.messages('resume').length, 1);
    assert.equal(n.compatibilityHello().host_frames, true);
    assert.equal('host_frames' in JSON.parse(n.matchmakingKey()), false);
});

test('one legacy guest keeps a large match in delayed lockstep', async t => {
    const { n, peer, animate, frames } = await started(t, 'host', [1, 2, 3]);
    compatible(peer, 2);
    const legacy = n.compatibilityHello();
    delete legacy.host_frames;
    peer.receive('hello', { ...legacy, player: 3 });
    peer.receive('peer_ready', { phase: 'compatibility', player: 3 });
    await Promise.resolve();
    for (const player of [1, 2, 3])
        n.connectionQuality.set(player, { rtt: 100, jitter: 0 });
    for (const player of [2, 3])
        peer.receive('peer_ready', { phase: 'initial_state_loaded', frame: 0, hash, player });
    assert.deepEqual(peer.messages('resume'), [
        { type: 'resume', frame: 0, initial: true, input_delay: 9 }
    ]);
    peer.receive('input', input);
    animate();
    assert.deepEqual(n.missingInputPlayers, [3]);
    assert.deepEqual(frames, []);
});

test('the host can opt into strict lockstep before creating the room', async t => {
    const { n, el, load } = fixture(t);
    await load();
    const toggle = el('HostFrames');
    assert.equal(toggle.checked, true);
    assert.equal(toggle.disabled, false);
    toggle.click();
    const peer = new Peer();
    n.beginTransportSession('host', peer, room);
    peer.open();
    const roster = { room, player_slots: [1, 2, 3], max_players: 3, input_delay: 2 };
    peer.receive('room_join', { ...roster, role: 'host', player: 1 });
    assert.equal(toggle.disabled, true);
    peer.receive('room_started', { ...roster, status: 'running' });
    for (const player of [2, 3]) compatible(peer, player);
    await Promise.resolve();
    for (const player of [2, 3])
        peer.receive('peer_ready', { phase: 'initial_state_loaded', frame: 0, hash, player });
    assert.equal(n.state, 'running');
    assert.equal(n.inputEpoch, 0);
    assert.deepEqual(peer.messages('input').map(m => m.frame), [0, 1]);
});

test('only the host fills gaps, releases stale controls and retries an unsent frame', async t => {
    const { n, peer, animate, tick, ports, el, core } = await started(t, 'host', [1, 2, 4]);
    n.startRunning(0, true, 7);
    const send = peer.send.bind(peer);
    peer.send = () => { throw new Error('busy'); };
    const sample = { player: 4, frame: 0, input_epoch: 7, sample: 0x807f0001 };
    peer.receive('input', sample);
    animate();
    assert.equal(n.currentFrame, 0);
    assert.equal(ports.length, 0);
    peer.send = send;
    core._netplay_capture_local_input = () => 0;
    for (const invalid of [{ player: 3 }, { frame: 1 }, {}, { input_epoch: 6 }])
        peer.receive('input', { ...sample, sample: 99, ...invalid });
    for (let i = 0; i < 8; i++) {
        if (i === 7) peer.receive('input', { ...sample, frame: 4, sample: 5 });
        tick(17);
        animate();
    }
    const packets = peer.messages('input');
    assert.deepEqual(packets.map(p => p.frame), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(packets[2].ports, [0x807f1234, 0, 0, sample.sample]);
    assert.deepEqual(packets.map(p => p.fallback), [0, 0, 2, 10, 10, 10, 10, 2]);
    assert.deepEqual(ports.filter(([slot]) => slot === 3).slice(2), [
        ...Array(4).fill([3, 1, 127, -128]), [3, 0, 0, 0], [3, 5, 0, 0]
    ]);
    assert.deepEqual(n.stats.fallbackFrames, [0, 6, 0, 4]);
    n.updatePanel(false, true);
    assert.match(el('InputPolicy').textContent, /P2 6 · P4 4/);
    assert.match(n.connectionStatsText(), /Fallback frames: P2 6 · P4 4/);
});

test('a partial broadcast is retried unchanged and newly arrived input goes to the next frame', async t => {
    const { n, peer, animate, tick, core } = await started(t, 'host', [1, 2, 3]);
    n.applyNegotiatedInputDelay(0);
    n.startRunning(0, true, 1);
    const send = peer.send.bind(peer);
    peer.send = data => {
        send(data);
        throw new Error('last peer busy');
    };
    animate();
    peer.send = send;
    core._netplay_capture_local_input = () => 0;
    peer.receive('input', { input_epoch: 1, player: 2, frame: 0, sample: 42 });
    animate();
    tick(17);
    animate();
    const [attempt, retry, next] = peer.messages('input');
    assert.deepEqual(attempt, retry);
    assert.deepEqual(attempt.ports, [0x807f1234, 0, 0, 0]);
    assert.deepEqual(next.ports, [0, 42, 0, 0]);
});

test('strict lockstep retries a rejected current input before advancing even with zero delay', async t => {
    const { n, peer, animate, core, frames } = await started(t);
    n.applyNegotiatedInputDelay(0);
    n.startRunning(0, true);
    peer.receive('input', input);
    const send = peer.send.bind(peer);
    peer.send = () => { throw new Error('busy'); };
    animate();
    assert.deepEqual(frames, []);
    peer.send = send;
    core._netplay_capture_local_input = () => 0;
    animate();
    assert.deepEqual(frames, [0]);
    assert.equal(peer.messages('input')[0].buttons, 0x1234);
});

test('guests wait for a complete host frame and discard old input after a repair', async t => {
    const { n, peer, animate, tick, ports, frames } = await started(t, 'client', [1, 2, 3]);
    const resume = { player: 1, frame: 0, initial: true, input_epoch: 1 };
    const packet = { player: 1, frame: 0, input_epoch: 1, ports: [1, 2, 3, 0], fallback: 2 };
    peer.receive('resume', resume);
    peer.receive('input', { ...packet, player: 3 });
    peer.receive('input', { ...input, player: 1 });
    animate();
    animate();
    assert.equal(peer.messages('input').length, 1);
    assert.deepEqual(n.missingInputPlayers, [1]);
    assert.deepEqual(frames, []);
    peer.receive('input', packet);
    peer.receive('input', { ...packet, ports: [9, 9, 9, 0] });
    peer.receive('input', { ...packet, frame: 1 });
    animate();
    assert.deepEqual(ports.map(port => port[1]), [1, 2, 3, 0]);
    assert.deepEqual(n.stats.fallbackFrames, [0, 1, 0, 0]);
    peer.receive('pause', { player: 1 });
    peer.receive('resume', { ...resume, initial: false, input_epoch: 2, frame: 1 });
    peer.receive('input', { ...packet, frame: 1 });
    tick(17);
    animate();
    assert.equal(n.currentFrame, 1);
    peer.receive('input', { ...packet, input_epoch: 2, frame: 1, ports: [0, 7, 0, 0] });
    animate();
    assert.equal(ports[5][1], 7);
    peer.receive('resume', resume);
    peer.receive('resume', { ...resume, input_epoch: 2 });
    assert.equal(n.currentFrame, 2);
    assert.equal(n.inputEpoch, 2);
    peer.receive('input', { ...packet, input_epoch: 2, frame: 2, ports: [0, 0, -1, 0] });
    assert.equal(n.state, 'error');
    assert.equal(n.currentFrame, 2);
});

test('host repairs rotate the input epoch and empty queued guest samples', async t => {
    const { n, peer, animate, tick } = await started(t, 'host', [1, 2, 3]);
    for (const player of [2, 3]) n.peerHellos.set(player, n.compatibilityHello());
    n.resumeAsHost(0, true);
    const sample = { input_epoch: 1, frame: 0, player: 2, sample: 7 };
    peer.receive('input', sample);
    animate();
    assert.equal(n.synchronizeManagedState(), true);
    for (const player of [2, 3])
        peer.receive('state_sync_ack', { player, frame: 1, ok: true, hash });
    assert.deepEqual(peer.messages('resume').map(m => m.input_epoch), [1, 2]);
    peer.receive('input', { ...sample, frame: 1 });
    for (let i = 0; i < 3; i++) {
        tick(17);
        animate();
    }
    assert.deepEqual(peer.messages('input').map(m => m.ports[1]), [0, 0, 0, 0]);
});

test('a suspended guest bounds its pending frames and clears the backlog at restart', async t => {
    const { n, peer, failures } = await started(t, 'client', [1, 2, 3]);
    peer.receive('resume', { player: 1, frame: 0, initial: true, input_epoch: 1 });
    for (let frame = 0; frame <= 601; frame++)
        peer.receive('input', { player: 1, frame, input_epoch: 1, ports: [0, 0, 0, 0], fallback: 0 });
    assert.equal(n.hostFrameQueue.size, 600);
    assert.equal(n.state, 'error');
    assert.match(failures[0][1], /Rejoin/);
    peer.receive('room_started', { room, status: 'running', player_slots: [1, 2] });
    assert.equal(n.inputEpoch, 0);
    assert.equal(n.hostFrameQueue.size, 0);
});

// Run independent frame pumps on a virtual network. Compare every native
// controller call, including inputs chosen while a peer could not render.
for (const count of [3, 4]) {
    test(count + ' players keep pace through a slow link and guest stalls', t => {
        const { n: host, app, core, tick, inject } = fixture(t);
        inject('requestAnimationFrame', () => {});
        const players = Array.from({ length: count }, (_, i) => i + 1);
        const peers = players.map(p => p === 1 ? host : new N64Netplay(app));
        const traces = peers.map(() => []);
        const network = [];
        let step = 0, active;
        core._netplay_capture_local_input = () => active.player * 1000 + active.currentFrame;
        core._netplay_set_controller_input = (...port) => traces[active.player - 1].push(port);
        for (const [index, peer] of peers.entries()) {
            const player = index + 1;
            Object.assign(peer, {
                role: player === 1 ? 'host' : 'client', player, fps: 60,
                state: 'paused', sessionPlayers: players, roomInputDelay: 3,
                hidePanel() {}, updatePanel() {},
                transport: { readyState: 1, send(data) {
                    const message = { ...JSON.parse(data), player };
                    const targets = player === 1 ? peers.slice(1) : [host];
                    for (const target of targets) {
                        // P3 has ~300 ms RTT and a half-second upstream backlog.
                        const lag = player === 3 || target.player === 3 ? 9 : 1;
                        const due = player === 3 && step >= 45 && step < 75 ?
                            75 + lag : step + lag;
                        network.push({ due, target, data: JSON.stringify(message) });
                    }
                } }
            });
            host.connectionQuality.set(player, { rtt: player === 3 ? 300 : 10, jitter: 5 });
            if (player !== 1) host.peerHellos.set(player, peer.compatibilityHello());
        }
        host.resumeAsHost(0, true);
        assert.equal(host.inputDelay, 3);
        for (; step < 210; step++) {
            const ready = network.filter(m => m.due === step);
            for (const m of ready) m.target.onTransportMessage(m.data);
            for (active of peers) {
                // P4's browser stops rendering for a second while P3 is stalled.
                if (active.player === 4 && step >= 40 && step < 100) continue;
                if (active.currentFrame < 180) active.pump(performance.now());
            }
            assert.equal(host.currentFrame, Math.min(180, step + 1));
            assert.equal(peers[1].currentFrame, Math.min(180, step));
            tick(17);
        }
        assert.equal(host.stats.framesStalled, 0);
        assert.equal(peers[1].stats.framesStalled, 0);
        assert.equal(host.stats.fallbackFrames[1], 0);
        assert.equal(host.stats.hashComparisons, 6 * (count - 1));
        assert.equal(host.stats.hashMismatches, 0);
        for (const peer of peers.slice(1)) {
            assert.equal(peer.currentFrame, 180);
            assert.deepEqual(traces[peer.player - 1], traces[0]);
            assert.deepEqual(peer.stats.fallbackFrames, host.stats.fallbackFrames);
        }
        for (const player of players.slice(2)) {
            const buttons = frame => traces[0][frame * 4 + player - 1][1];
            assert.ok(buttons(35) >= player * 1000);
            assert.equal(buttons(70), 0);
            assert.ok(buttons(179) >= player * 1000);
        }
    });
}

test('compressed host snapshots advertise the wire size, and a bad frame cannot acknowledge them', async t => {
    const { n, peer, inject } = await started(t);
    const { n64ServerlessCompress } = require('../dist/netplay-serverless');
    const compressed = Promise.withResolvers();
    inject('n64ServerlessCompress', async bytes => {
        const result = await n64ServerlessCompress(bytes);
        compressed.resolve(result);
        return result;
    });
    compatible(peer, 2);
    const result = await compressed.promise;
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(peer.messages('state_transfer_start'), [{ type: 'state_transfer_start',
        encoding: 'gzip', bytes: result.bytes.length + 12, uncompressed_bytes: 8219 }]);
    assert.equal(n.lastSyncMode, 'full (gzip)');
    peer.receive('peer_ready', { phase: 'initial_state_loaded', player: 2, frame: 1, hash });
    assert.equal(n.state, 'error');
    assert.deepEqual(peer.messages('resume'), []);
});

for (const reason of ['codec unavailable', undefined]) {
    test(`a compressor rejection ${reason ? 'with' : 'without'} details stops the initial transfer`, async t => {
        const { n, peer, inject, app } = await started(t);
        const failure = Promise.withResolvers();
        app.failLoadingStatus = (_, message) => failure.resolve(message);
        inject('n64ServerlessCompress', () => Promise.reject(reason));
        compatible(peer, 2);
        assert.match(await failure.promise, reason ?
            /initial state transfer: codec unavailable/ : /Could not prepare the initial state transfer/);
        assert.equal(n.state, 'error');
        assert.deepEqual(peer.messages('state_transfer_start'), []);
        assert.deepEqual(peer.sent.filter(ArrayBuffer.isView), []);
        assert.deepEqual(peer.messages('resume'), []);
    });
}

test('a disconnect while compressing a snapshot never publishes to the closed peer', async t => {
    const { n, peer, inject } = await started(t);
    const compressing = Promise.withResolvers();
    inject('n64ServerlessCompress', () => compressing.promise);
    compatible(peer, 2);
    assert.equal(n.initialStatePreparing, true);
    n.disconnect(true);
    compressing.resolve({ encoding: 'identity' });
    await compressing.promise;
    await Promise.resolve();
    assert.deepEqual(peer.messages('state_transfer_start'), []);
    assert.equal(n.initialStatePreparing, false);
    assert.equal(n.initialStateSent, false);
    assert.equal(n.state, 'idle');
});

test('failed host serialization and failed local verification stop before announcing the snapshot', async t => {
    const { n, peer, core, app } = await started(t);
    core._netplay_serialize_state = () => 0;
    compatible(peer, 2);
    assert.match(app.rivetsData.lblError, /failed to serialize the initial/);
    assert.equal(n.initialStatePreparing, false);
    peer.receive('room_started', { room, player_slots: [1, 2] });
    core._netplay_serialize_state = () => 1;
    core._netplay_unserialize_state = () => 0;
    compatible(peer, 2);
    assert.match(app.rivetsData.lblError, /verify its own initial snapshot/);
    assert.equal(n.initialStatePreparing, false);
    assert.deepEqual(peer.messages('state_transfer_start'), []);
});

test('neither a premature acknowledgment nor a wrong snapshot hash can start the match', async t => {
    const { n, peer, app } = await started(t);
    const ready = { phase: 'initial_state_loaded', frame: 0, hash, player: 2 };
    peer.receive('peer_ready', ready);
    assert.match(app.rivetsData.lblError, /did not verify/);
    peer.receive('room_started', { room, player_slots: [1, 2] });
    compatible(peer, 2);
    await Promise.resolve();
    peer.receive('peer_ready', { ...ready, hash: otherHash });
    assert.equal(n.state, 'error');
    assert.deepEqual(peer.messages('resume'), []);
});

test('client handshake rejects self, unassigned slots and mismatched builds', async t => {
    const { n, peer, app } = await started(t, 'client');
    for (const player of [2, 4]) {
        peer.receive('hello', { ...n.compatibilityHello(), player });
        assert.match(app.rivetsData.lblError, /invalid player/);
    }
    peer.receive('hello', { ...n.compatibilityHello(), player: 1, build_id: 'other' });
    assert.match(app.rivetsData.lblError, /core build differs/);
    assert.equal(n.sentPeerReady, false);
    assert.deepEqual(peer.messages('peer_ready'), []);
});

test('client progress only accepts well-formed host transfer announcements', async t => {
    const { n, load, loading, tick, el } = fixture(t, { mobile: true });
    await load();
    await n.connectDedicated('client', room);
    const peer = n.transport;
    peer.open();
    peer.receive('room_join', { room, player: 2, role: 'client', player_slots: [1, 2] });
    peer.receive('room_started', { room, player_slots: [1, 2] });
    compatible(peer, 1);
    assert.equal(loading.at(-1)[3], 93);
    const start = { player: 1, bytes: 1024, uncompressed_bytes: 1048576, encoding: 'gzip' };
    for (const bad of [{ player: 2 }, { bytes: 0.5 }, { bytes: 0 }, { uncompressed_bytes: 1.5 },
        { uncompressed_bytes: 100 }, { encoding: 'br' }]) {
        peer.receive('state_transfer_start', { ...start, ...bad });
        assert.equal(loading.at(-1)[3], 93);
    }
    peer.receive('state_transfer_start', start);
    assert.match(loading.at(-1)[2], /Compressed 1.0 MiB to 1.0 KiB/);
    peer.receive('state_transfer_start', { ...start, encoding: 'identity', uncompressed_bytes: 1024 });
    assert.match(loading.at(-1)[2], /without compression/);
    await n.onBinaryMessage(n.makeStatePacket(n.binaryInitialState, 0, hash));
    assert.equal(loading.at(-1)[3], 99);
    peer.receive('resume', { player: 1, frame: 0, initial: true, input_delay: 0 });
    tick(45000);
    assert.equal(n.state, 'running');
    assert.equal(loading.at(-1), 'done');
    assert.equal(el('Dock').hidden, true);
});

test('peer inputs are masked and clamped; stale and paused frames cannot reenter the window', async t => {
    const { n, peer, animate } = await running(t);
    peer.receive('input', { ...input, buttons: 0x12345, stick_x: -129, stick_y: 129 });
    assert.deepEqual(n.inputs.get(0)[2], { buttons: 0x2345, stick_x: -128, stick_y: 127 });
    peer.receive('input', { ...input, stick_x: -1 });
    peer.receive('input', input);
    peer.receive('input', { ...input, stick_y: 7 });
    assert.equal(n.inputs.get(0)[2].stick_y, 7);
    animate();
    peer.receive('input', input);
    assert.equal(n.inputs.has(0), false);
    peer.receive('input', { ...input, frame: 123 });
    assert.equal(n.inputs.get(123)[2].buttons, 1);
    peer.receive('pause', { player: 1 });
    peer.receive('input', { ...input, frame: 124 });
    assert.equal(n.inputs.has(124), false);
    assert.equal(n.state, 'paused');
});

test('invalid fields and runaway future frames stop lockstep without queuing input', async t => {
    const { n, peer, app } = await started(t);
    for (const bad of [{ frame: 1.5 }, { frame: -1 }, { player: 3 }, { player: 1 },
        { buttons: '1' }, { stick_x: null }, { stick_y: 2.5 }, { frame: 123 }]) {
        n.startRunning(0, true);
        peer.receive('input', { ...input, ...bad });
        assert.equal(n.state, 'error');
        assert.match(app.rivetsData.lblError, bad.frame === 123 ? /too far ahead/ : /invalid input/);
        assert.equal(n.inputs.get(0)[2], null);
        assert.deepEqual([...n.inputs.keys()], [0, 1]);
    }
});

test('a client retries the original sample on its own port while waiting for the host', async t => {
    const { peer, animate, core, ports, frames, tick, el } = await running(t, 'client');
    el('ArrowAnalog').remove();
    const send = peer.send.bind(peer);
    let blocked = true;
    peer.send = data => {
        if (blocked && JSON.parse(data).type === 'input') {
            blocked = false;
            throw new Error('send queue full');
        }
        send(data);
    };
    animate();
    assert.deepEqual(peer.messages('input').map(packet => packet.frame), [0, 1]);
    core._netplay_capture_local_input = () => 0x01020003;
    animate();
    assert.deepEqual(peer.messages('input').slice(2), [
        { type: 'input', player: 2, frame: 2, buttons: 0x1234, stick_x: 127, stick_y: -128 }
    ]);
    assert.deepEqual(frames, []);
    for (let frame = 0; frame <= 2; frame++) {
        peer.receive('input', { ...input, player: 1, frame });
        animate();
        if (frame < 2) tick(17);
    }
    assert.deepEqual(ports.slice(-4), [
        [0, 1, -3, 4], [1, 0x1234, 127, -128], [2, 0, 0, 0], [3, 0, 0, 0]
    ]);
    assert.deepEqual(peer.messages('input').map(packet => packet.frame), [0, 1, 2, 3, 4]);
});

test('frame pump counts one stall per frame, fills all ports and preserves the first sample', async t => {
    const { n, peer, animate, tick, frames, ports, el, core } = await running(t);
    tick(110);
    animate();
    tick(5);
    animate();
    assert.equal(n.stats.framesStalled, 1);
    assert.deepEqual(n.missingInputPlayers, [2]);
    assert.match(el('Status').textContent, /missing Player_2 packet for frame 0/);
    assert.deepEqual(frames, []);
    assert.deepEqual(peer.messages('input').map(m => m.frame), [0, 1, 2]);
    assert.deepEqual(n.inputs.get(2)[1], { buttons: 0x1234, stick_x: 127, stick_y: -128 });
    core._netplay_capture_local_input = () => 0xff800001;
    tick(15);
    peer.receive('input', input);
    animate();
    assert.deepEqual(ports, [[0, 0, 0, 0], [1, 1, -3, 4], [2, 0, 0, 0], [3, 0, 0, 0]]);
    assert.deepEqual(frames, [0]);
    assert.equal(n.currentFrame, 1);
    assert.equal(n.stats.waitTotalMs, 20);
    assert.equal(n.stats.waitMaxMs, 20);
    assert.equal(n.localSentFrames.has(0), false);
    assert.equal(n.inputs.get(2)[1].buttons, 0x1234);
    peer.receive('input', { ...input, frame: 1 });
    animate();
    assert.deepEqual(n.inputs.get(3)[1], { buttons: 1, stick_x: -128, stick_y: -1 });
    animate();
    assert.equal(n.stats.framesStalled, 1);
    assert.equal(n.stats.framesExecuted, 2);
    assert.match(n.connectionStatsText(), /Average wait: 10.0 ms/);
});

test('arrow overrides and opposite directions affect only their own analog axes', async t => {
    const { n, app, el } = await running(t);
    el('ArrowAnalog').checked = true;
    const controller = app.rivetsData.inputController;
    controller.Arrow_Right = controller.Arrow_Down = true;
    assert.deepEqual(n.captureLocalInput(), { buttons: 0x1234, stick_x: 80, stick_y: -80 });
    controller.Arrow_Up = controller.Arrow_Left = true;
    assert.deepEqual(n.captureLocalInput(), { buttons: 0x1234, stick_x: 0, stick_y: 0 });
    controller.Arrow_Right = controller.Arrow_Down = false;
    assert.deepEqual(n.captureLocalInput(), { buttons: 0x1234, stick_x: -80, stick_y: 80 });
});

test('native frame rejection retains queued inputs, reports an error and stops execution', async t => {
    const { n, peer, animate, core, failures } = await running(t);
    core._netplay_run_frame = () => 0;
    peer.receive('input', input);
    animate();
    animate();
    assert.equal(n.state, 'error');
    assert.equal(n.currentFrame, 0);
    assert.equal(n.inputs.get(0)[2].buttons, 1);
    assert.equal(n.stats.framesExecuted, 0);
    assert.match(failures[0][1], /Native core rejected/);
    assert.equal(failures.length, 1);
});

test('a client publishes its own hash but does not act as host on an early mismatch', async t => {
    const { n, peer, animate } = await running(t, 'client');
    n.startRunning(29, false);
    peer.receive('state_hash', { player: 1, frame: 30, hash: otherHash });
    peer.receive('input', { ...input, player: 1, frame: 29 });
    animate();
    assert.equal(peer.messages('state_hash')[0].frame, 30);
    assert.equal(n.state, 'running');
    assert.equal(n.stats.hashComparisons, 0);
    assert.deepEqual(peer.messages('desync'), []);
    peer.receive('checkpoint_digest', { player: 1, frame: 300, hash, snapshot_hash: digest(rom) });
    peer.receive('checkpoint_ready', { player: 1, frame: 300, hash });
    assert.equal(n.checkpointDigests.size, 0);
    assert.equal(n.checkpointReady.size, 0);
});

test('the host confirms a checkpoint only after matching both the core and serialized hashes', async t => {
    const { n, peer, state, animate, frames } = await running(t);
    n.startRunning(299, false);
    const checkpoint = { player: 2, frame: 300, hash, snapshot_hash: digest(state) };
    peer.receive('checkpoint_ready', checkpoint);
    assert.equal(n.deltaBaseReady(), false);
    peer.receive('state_hash', checkpoint);
    peer.receive('input', { ...input, frame: 299 });
    animate();
    assert.deepEqual(frames, [1]);
    assert.deepEqual(peer.messages('state_hash'), [{ type: 'state_hash', frame: 300, hash,
        rdram_hash: hash, cpu_hash: hash, rsp_hash: hash, save_hash: hash }]);
    assert.equal(n.stats.hashComparisons, 1);
    await Promise.resolve();
    await Promise.resolve();
    for (const bad of [{ frame: 1.5 }, { player: 4 }, { hash: 'xyz' }, { snapshot_hash: hash }])
        peer.receive('checkpoint_digest', { ...checkpoint, ...bad });
    assert.equal(n.checkpointDigests.get(300).has(2), false);
    peer.receive('checkpoint_digest', { ...checkpoint, snapshot_hash: digest('different') });
    assert.deepEqual(peer.messages('checkpoint_confirm'), []);
    peer.receive('checkpoint_digest', checkpoint);
    assert.deepEqual(peer.messages('checkpoint_confirm'), [{ type: 'checkpoint_confirm',
        frame: 300, hash, snapshot_hash: digest(state) }]);
    peer.receive('checkpoint_digest', checkpoint);
    assert.equal(n.checkpointDigests.size, 0);
    for (const bad of [{ player: 3 }, { frame: 0 }, { hash: otherHash }, { snapshot_hash: digest('bad') }]) {
        peer.receive('checkpoint_ready', { ...checkpoint, ...bad });
        assert.equal(n.deltaBaseReady(), false);
    }
    peer.receive('checkpoint_ready', checkpoint);
    assert.equal(n.deltaBaseReady(), true);
});

test('checkpoint confirmation also waits for late core hashes and ignores older digests', async t => {
    const { n, peer, state } = await running(t);
    n.startRunning(299, false);
    peer.receive('checkpoint_digest', { player: 2, frame: 300, hash, snapshot_hash: digest(state) });
    peer.receive('input', { ...input, frame: 299 });
    n.pump(performance.now());
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(n.confirmedCheckpoint, null);
    peer.receive('state_hash', { player: 2, frame: 300, hash });
    assert.equal(n.confirmedCheckpoint.frame, 300);
    peer.receive('checkpoint_digest', { player: 2, frame: 0, hash, snapshot_hash: digest(state) });
    assert.equal(n.checkpointDigests.size, 0);
    assert.equal(peer.messages('checkpoint_confirm').length, 1);
});

test('the client discards stale checkpoint digests and never acknowledges a foreign snapshot', async t => {
    const { n, peer, state, core, diagnostics } = await running(t, 'client');
    const signature = { player: 1, frame: 900, hash, snapshot_hash: digest(state) };
    core._netplay_serialize_state = () => 0;
    assert.equal(n.captureCheckpointCandidate(300, hash), false);
    core._netplay_serialize_state = () => 1;
    assert.equal(n.captureCheckpointCandidate(300, otherHash), false);
    for (const frame of [300, 600, 900]) n.captureCheckpointCandidate(frame, hash);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(peer.messages('checkpoint_digest').map(m => m.frame), [600, 900]);
    assert.equal(peer.sent.at(-1).snapshot_hash, signature.snapshot_hash);
    for (const bad of [{ player: 2 }, { frame: null }, { hash: '' }, { snapshot_hash: hash },
        { frame: 300 }, { hash: otherHash }, { snapshot_hash: digest('bad') }])
        peer.receive('checkpoint_confirm', { ...signature, ...bad });
    assert.deepEqual(peer.messages('checkpoint_ready'), []);
    peer.receive('checkpoint_confirm', signature);
    assert.deepEqual(peer.sent.at(-1), { type: 'checkpoint_ready', frame: 900, hash,
        snapshot_hash: signature.snapshot_hash });
    assert.equal(n.confirmedCheckpoint.frame, 900);
    window.crypto.subtle.digest = async () => { throw new Error('unavailable'); };
    n.captureCheckpointCandidate(1200, hash);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(diagnostics.some(([text]) => /checkpoint digest failed at frame 1200/.test(text)));
    assert.equal(n.confirmedCheckpoint.frame, 900);
});

test('a late hash mismatch triggers one full repair and waits for all distinct acknowledgments', async t => {
    const { n, peer, state, animate } = await running(t, 'host', [1, 2, 3]);
    n.startRunning(29, false);
    for (const player of [2, 3]) peer.receive('input', { ...input, player, frame: 29 });
    animate();
    assert.equal(n.stats.hashComparisons, 0);
    peer.receive('state_hash', { player: 3, frame: 30, hash });
    peer.receive('state_hash', { player: 2, frame: 30, hash: otherHash });
    assert.equal(n.state, 'resynchronizing');
    assert.equal(n.stats.hashComparisons, 2);
    assert.equal(n.stats.hashMismatches, 1);
    assert.deepEqual(peer.sent.slice(-3, -1), [
        { type: 'desync', frame: 30, host_hash: hash, client_hash: otherHash, client_player: 2 },
        { type: 'pause', frame: 30 }
    ]);
    const snapshot = peer.sent.at(-1);
    assert.equal(snapshot[5], 2);
    assert.deepEqual(snapshot.subarray(24), state);
    assert.equal(n.stats.fullStateSyncs, 1);
    peer.receive('state_hash', { player: 2, frame: 30, hash: otherHash });
    assert.equal(n.remoteHashSummary(), `P2 ${otherHash} · P3 ${hash}`);
    assert.equal(peer.messages('desync').length, 1);
    const ack = { frame: 30, hash, ok: true };
    for (const player of [4, 2, 2]) peer.receive('state_sync_ack', { ...ack, player });
    assert.equal(n.state, 'resynchronizing');
    peer.receive('state_sync_ack', { ...ack, player: 3 });
    peer.receive('state_sync_ack', { ...ack, player: 3 });
    assert.equal(n.stats.successfulResyncs, 1);
    assert.equal(n.pendingSyncFrame, null);
    assert.equal(n.deltaBaseReady(), true);
    assert.deepEqual(peer.messages('resume'), [{ type: 'resume', frame: 30, initial: false, input_delay: 2 }]);
    assert.equal(n.state, 'running');
    assert.deepEqual([...n.inputs.keys()], [30, 31, 32]);
});

test('after an agreed snapshot the host sends only a changed partial page and rejects a bad ack', async t => {
    const { n, peer, state, app } = await started(t);
    compatible(peer, 2);
    await Promise.resolve();
    peer.receive('peer_ready', { player: 2, phase: 'initial_state_loaded', hash, frame: 0 });
    state[8194] = 0x5a;
    n.startRunning(30, false);
    n.beginAuthoritativeSync(30, hash, otherHash, 2);
    const delta = peer.sent.at(-1);
    assert.equal(delta[5], 3);
    assert.equal(delta.byteLength, 51);
    assert.deepEqual([...delta.subarray(44)], [2, 0, 0, 0, 0, 0, 0x5a]);
    assert.equal(n.stats.deltaStateSyncs, 1);
    assert.equal(n.stats.stateSyncBytesAvoided, 8168);
    peer.receive('state_sync_ack', { player: 2, ok: true, hash: otherHash, frame: 30 });
    assert.match(app.rivetsData.lblError, /Player 2 failed/);
    assert.equal(n.stats.successfulResyncs, 0);
    assert.equal(peer.messages('resume').length, 1);
});

test('bad state hashes, unauthorized resumes and invalid delay or frame never advance a client', async t => {
    const { n, peer, app } = await running(t, 'client');
    for (const bad of [{ frame: 0.5 }, { player: 4 }, { player: 2 }, { hash: 'bad' }]) {
        peer.receive('state_hash', { frame: 30, hash, player: 1, ...bad });
        assert.match(app.rivetsData.lblError, /invalid state hash/);
    }
    assert.equal(n.remoteHashes.size, 0);
    for (const [bad, reason] of [[{ player: 2 }, /Only the host/], [{ frame: -1 }, /invalid resume/],
        [{ frame: 1.5 }, /invalid resume/], [{ input_delay: -1 }, /input-delay/],
        [{ input_delay: 31 }, /input-delay/], [{ input_delay: 1.5 }, /input-delay/]]) {
        peer.receive('resume', { player: 1, frame: 32, ...bad });
        assert.match(app.rivetsData.lblError, reason);
        assert.equal(n.currentFrame, 0);
        assert.equal(n.inputDelay, 2);
    }
    n.beginAuthoritativeSync(30, hash, otherHash, 2);
    assert.deepEqual(peer.messages('desync'), []);
    assert.equal(n.synchronizeManagedState(), false);
    assert.match(app.rivetsData.lblError, /Only the room host/);
});

test('a rejected repair, or an otherwise good ack for the wrong frame, never resumes the host', async t => {
    const { n, peer } = await running(t);
    for (const ack of [{ frame: 30, ok: false }, { frame: 29, ok: true }]) {
        peer.receive('room_started', { room, player_slots: [1, 2] });
        n.startRunning(30, false);
        n.synchronizeManagedState();
        peer.receive('state_sync_ack', { player: 2, hash, ...ack });
        assert.equal(n.state, 'error');
        assert.equal(n.stats.successfulResyncs, 0);
    }
    assert.deepEqual(peer.messages('resume'), []);
});

test('host save loads are local outside play and become authoritative during play', async t => {
    const { n, peer, state } = await lobby(t);
    assert.equal(n.synchronizeManagedState(), true);
    assert.match(n.saveStatus, /ready for the room/);
    assert.deepEqual(peer.messages('pause'), []);
    peer.receive('room_started', { room, player_slots: [1, 2] });
    n.startRunning(15, false);
    state[15] = 77;
    assert.equal(n.synchronizeManagedState(), true);
    assert.deepEqual(peer.sent.at(-2), { type: 'pause', frame: 15 });
    assert.equal(peer.sent.at(-1)[24 + 15], 77);
    assert.equal(n.stats.stateSyncBytesSent, 8219);
    peer.receive('state_sync_ack', { player: 2, frame: 15, hash, ok: true });
    assert.equal(n.confirmedCheckpoint.state[15], 77);
    n.disconnect(true);
    assert.equal(n.synchronizeManagedState(), true);
});

test('host failures during repair or save synchronization never publish unverified bytes', async t => {
    const { n, peer, core, app } = await running(t);
    for (const action of ['repair', 'load']) {
        for (const serializes of [false, true]) {
            n.startRunning(30, false);
            core._netplay_serialize_state = () => Number(serializes);
            core._netplay_unserialize_state = () => 0;
            if (action === 'load') assert.equal(n.synchronizeManagedState(), false);
            else n.beginAuthoritativeSync(30, hash, otherHash, 2);
            assert.equal(n.state, 'error');
            assert.match(app.rivetsData.lblError, serializes ? /verify/ : /serialize|synchronized/);
            assert.equal(n.pendingSyncFrame, null);
            assert.equal(n.stats.stateSyncBytesSent, 0);
        }
    }
    assert.equal(peer.sent.some(packet => packet instanceof Uint8Array), false);
});

function changed(packet, offset, value) {
    const copy = packet.slice();
    copy[offset] = value;
    return copy.buffer;
}

test('bad full packets fail before native deserialization regardless of input view type', async t => {
    const { n, restores, app } = await started(t, 'client');
    const packet = n.makeStatePacket(n.binaryInitialState, 0, hash);
    assert.throws(() => n.makeStatePacket(n.binaryInitialState, 0, hash, Uint8Array.of(1)), /invalid emulator state/);
    const padded = new Uint8Array(packet.length + 2);
    padded.set(packet, 1);
    assert.deepEqual(new Uint8Array(await n.decompressStatePacket(padded.subarray(1, -1))), packet);
    await assert.rejects(n.decompressStatePacket('not bytes'), /not binary/);
    for (const [buffer, reason] of [
        [packet.buffer.slice(0, 11), /too short/], [changed(packet, 3, 0), /magic/],
        [changed(packet, 4, 6), /protocol version/], [changed(packet, 12, 0), /size is incompatible/],
        [changed(packet, 5, 0), /length\/type/], [changed(packet, 5, 255), /length\/type/],
        [packet.buffer.slice(0, -1), /length\/type/],
        [changed(packet, 8, 1), /Unexpected initial/]
    ]) {
        await n.onBinaryMessage(buffer);
        assert.match(app.rivetsData.lblError, reason);
    }
    assert.deepEqual(restores, []);
});

test('delta metadata rejects truncated, duplicate, out-of-range and trailing page data', async t => {
    const { n, state, restores } = await started(t, 'client');
    assert.equal(n.makeDeltaStatePacket(30, hash, state), null);
    await n.onBinaryMessage(n.makeStatePacket(n.binaryInitialState, 0, hash));
    state[0] = 1;
    state[8194] = 2;
    const { packet } = n.makeDeltaStatePacket(30, hash, state);
    const extra = new Uint8Array(packet.length + 1);
    extra.set(packet);
    for (const [buffer, reason] of [
        [packet.buffer.slice(0, 43), /packet is too short/],
        [changed(packet, 36, 1), /page metadata/], [changed(packet, 40, 4), /page metadata/],
        [packet.buffer.slice(0, 47), /index is truncated/], [changed(packet, 44, 3), /order is invalid/],
        [changed(packet, 4144, 0), /order is invalid/], [packet.buffer.slice(0, -1), /data is truncated/],
        [extra.buffer, /trailing data/]
    ]) assert.throws(() => n.parseStatePacket(buffer), reason);
    assert.deepEqual(restores, [state.length]);
});

test('leaving while binary transfers are pending drops both snapshots and decode failures', async t => {
    const { n, peer, restores, failures, core } = await started(t, 'client');
    const snapshot = n.makeStatePacket(n.binaryInitialState, 0, hash);
    const before = core.HEAPU8.slice();
    peer.onmessage({ data: new Blob([snapshot]) });
    const valid = n.onBinaryMessage(snapshot.buffer);
    const invalid = n.onBinaryMessage(Uint8Array.of(
        0x4e, 0x36, 0x34, 0x5a, 7, 0xff, 0, 0, 0, 0, 0, 0).buffer);
    n.disconnect(true);
    await Promise.all([valid, invalid]);
    assert.equal(n.state, 'idle');
    assert.deepEqual(core.HEAPU8, before);
    assert.deepEqual(restores, []);
    assert.deepEqual(failures, []);
    assert.deepEqual(peer.messages('peer_ready'), []);
});

test('a previous match’s delta cannot restore into a client without its base', async t => {
    const { n, peer, state, restores } = await started(t, 'client');
    await n.onBinaryMessage(n.makeStatePacket(n.binaryInitialState, 0, hash));
    const next = state.slice();
    next[0] = 1;
    const { packet } = n.makeDeltaStatePacket(30, hash, next);
    peer.receive('room_started', { room, player_slots: [1, 2] });
    await n.onBinaryMessage(packet);
    assert.equal(state[0], 0);
    assert.deepEqual(restores, [state.length]);
    assert.equal(peer.messages('state_sync_ack').at(-1).ok, false);
    assert.equal(n.state, 'error');
});

test('a restart of the same game requires a fresh host snapshot and fresh frame-zero input', async t => {
    const { n, peer, frames, ports, animate, tick, el } = await running(t, 'client');
    peer.receive('input', { ...input, player: 1 });
    peer.receive('room_restart', { room, rom_hash: romHash });
    animate();
    assert.deepEqual(frames, []);
    assert.equal(n.state, 'handshaking');
    assert.match(n.saveStatus, /waiting for the host save/);
    assert.equal(peer.sent.at(-1).type, 'hello');
    assert.equal(peer.sent.at(-1).rom_hash, romHash);

    compatible(peer, 1);
    await n.onBinaryMessage(n.makeStatePacket(n.binaryInitialState, 0, hash));
    assert.equal(peer.sent.at(-1).phase, 'initial_state_loaded');
    peer.receive('resume', { player: 1, frame: 0, initial: true, input_delay: 2 });
    tick(101);
    animate();
    assert.deepEqual(frames, []);
    assert.match(el('Status').textContent, /missing P1 packet for frame 0/);
    peer.receive('input', { ...input, player: 1, buttons: 7 });
    animate();
    assert.deepEqual(frames, [0]);
    assert.deepEqual(ports[0], [0, 7, -3, 4]);
});

test('losing a player during an input stall still identifies the missing port until restart', async t => {
    const { peer, animate, tick, el, frames } = await running(t, 'host', [1, 2, 3]);
    peer.receive('input', input);
    tick(101);
    animate();
    assert.match(el('Status').textContent, /missing Player_3 packet for frame 0/);
    tick(101);
    peer.receive('room_update', { room, status: 'running', player_slots: [1, 2] });
    assert.match(el('Status').textContent, /missing P3 packet for frame 0/);
    assert.deepEqual(frames, []);
});

test('a guest ignores another client’s completion messages and cannot resume the room', async t => {
    const { n, peer } = await started(t, 'client', [1, 2, 3]);
    peer.receive('peer_ready', { player: 3, phase: 'initial_state_loaded', frame: 0, hash });
    peer.receive('peer_ready', { player: 3, phase: 'unknown' });
    peer.receive('state_sync_ack', { player: 3, frame: 0, hash, ok: true });
    assert.deepEqual(peer.messages('resume'), []);
    assert.equal(n.state, 'handshaking');
});

test('duplicate coordinator pauses cannot count as host divergence or permit client corruption', async t => {
    const { n, peer, app } = await running(t);
    peer.receive('pause');
    peer.receive('pause');
    peer.receive('desync', { player: 1, frame: 0, host_hash: hash, client_hash: otherHash, client_player: 2 });
    assert.equal(n.state, 'paused');
    assert.equal(n.stats.hashMismatches, 0);
    assert.deepEqual(peer.messages('resume'), []);
    n.corruptClientRdram();
    assert.match(app.rivetsData.lblError, /only on a running client/);
});

test('compressed packet checks reject unknown protocol, codec and expansion size before decompression', async t => {
    const { n, inject, restores } = await started(t, 'client');
    const packet = n.makeStatePacket(n.binaryInitialState, 0, hash);
    const { n64ServerlessCompress, n64ServerlessDecompress } = require('../dist/netplay-serverless');
    inject('n64ServerlessCompress', n64ServerlessCompress);
    const compressed = await n.compressDedicatedStatePacket(packet);
    assert.ok(compressed.length < packet.length);
    for (const [bad, reason] of [[changed(compressed, 4, 0), /protocol version/],
        [changed(compressed, 5, 2), /encoding/], [changed(compressed, 8, 0), /size is invalid/],
        [compressed.buffer, /cannot decompress/]])
        await assert.rejects(n.decompressStatePacket(bad), reason);
    assert.deepEqual(restores, []);
    inject('n64ServerlessDecompress', n64ServerlessDecompress);
    await n.onBinaryMessage(compressed.buffer);
    assert.deepEqual(restores, [8195]);
    assert.equal(n.state, 'paused');
});

test('non-client peers cannot restore a received initial snapshot or repair', async t => {
    const { n, peer, restores, app } = await started(t);
    peer.onmessage({ data: n.makeStatePacket(n.binaryInitialState, 0, hash).buffer });
    await Promise.resolve();
    assert.match(app.rivetsData.lblError, /Unexpected initial/);
    const blob = new Blob([n.makeStatePacket(n.binaryStateSync, 30, hash)]);
    const bytes = blob.arrayBuffer();
    blob.arrayBuffer = () => bytes;
    peer.onmessage({ data: blob });
    await bytes;
    await Promise.resolve();
    assert.match(app.rivetsData.lblError, /Only the client/);
    assert.deepEqual(restores, []);
});

test('a failed native load or hash mismatch cannot acknowledge an initial snapshot', async t => {
    const { n, core, peer, app } = await started(t, 'client');
    await n.onBinaryMessage(n.makeStatePacket(n.binaryInitialState, 0, otherHash));
    assert.equal(n.lastRestoredState, null);
    core._netplay_unserialize_state = () => 0;
    await n.onBinaryMessage(n.makeStatePacket(n.binaryInitialState, 0, hash));
    assert.equal(n.stats.failedStateRestores, 2);
    assert.match(app.rivetsData.lblError, /not a local-save mismatch/);
    assert.equal(n.confirmedCheckpoint, null);
    assert.deepEqual(peer.messages('peer_ready'), []);
});

test('failed save persistence is visible but does not veto a verified snapshot', async t => {
    const { n, peer, app, core } = await started(t, 'client');
    const snapshot = n.makeStatePacket(n.binaryInitialState, 0, hash);
    for (const result of [async () => false, async () => { throw new Error('quota'); },
        () => { throw new Error('denied'); }, null]) {
        peer.receive('room_started', { room, player_slots: [1, 2] });
        if (result) app.SaveSram = result;
        else core._netplay_write_save_memory = () => 0;
        await n.onBinaryMessage(snapshot);
        await Promise.resolve();
        assert.match(n.saveStatus, /storage unavailable/);
        assert.equal(n.state, 'paused');
        assert.deepEqual(peer.sent.at(-1), { type: 'peer_ready', phase: 'initial_state_loaded', frame: 0, hash });
    }
});

test('a client applies a verified delta against the saved checkpoint, not current memory', async t => {
    const { n, state, core, peer, restores } = await running(t, 'client');
    peer.receive('pause', { player: 2 });
    peer.receive('desync', { player: 3 });
    assert.equal(n.state, 'running');
    peer.receive('desync', { player: 1, frame: 30, host_hash: hash, client_hash: otherHash, client_player: 2 });
    assert.equal(n.stats.hashMismatches, 1);
    peer.receive('pause', { player: 1 });
    peer.receive('state_hash', { frame: 1, player: 1, hash });
    await n.onBinaryMessage(n.makeStatePacket(n.binaryStateSync, 30, hash));
    assert.equal(n.state, 'resynchronizing');
    assert.equal(n.stats.fullStateSyncs, 1);
    assert.equal(n.stats.successfulResyncs, 0);
    assert.equal(n.remoteHashes.get(1).size, 0);
    assert.equal(n.inputs.size, 0);
    peer.receive('resume', { player: 1, frame: 30 });
    assert.equal(n.stats.successfulResyncs, 1);
    const next = state.slice();
    next[8194] = 0x4e;
    const { packet } = n.makeDeltaStatePacket(60, hash, next);
    state.fill(0xff);
    await n.onBinaryMessage(packet.buffer);
    assert.deepEqual(state, next);
    assert.deepEqual([core.HEAPU8[0], core.HEAPU8.at(-1)], [0xaa, 0xbb]);
    assert.deepEqual(restores, [8195, 8195]);
    assert.equal(n.stats.deltaStateSyncs, 1);
    assert.deepEqual(peer.sent.at(-1), { type: 'state_sync_ack', frame: 60, hash, ok: true });
    peer.receive('resume', { player: 1, frame: 60, input_delay: 1 });
    assert.equal(n.stats.successfulResyncs, 2);
    assert.deepEqual([...n.inputs.keys()], [60, 61]);
    assert.equal(n.confirmedCheckpoint.frame, 60);
});

test('stale deltas and bad full repairs are negatively acknowledged without promoting the base', async t => {
    const { n, state, peer, restores } = await running(t, 'client');
    await n.onBinaryMessage(n.makeStatePacket(n.binaryStateSync, 30, hash));
    const { packet } = n.makeDeltaStatePacket(60, hash, state);
    for (const mismatch of [changed(packet, 24, 0), changed(packet, 28, 0)]) {
        await n.onBinaryMessage(mismatch);
        assert.deepEqual(peer.sent.at(-1), { type: 'state_sync_ack', frame: 60, hash, ok: false });
    }
    assert.equal(restores.length, 1);
    await n.onBinaryMessage(n.makeStatePacket(n.binaryStateSync, 60, otherHash));
    assert.equal(n.confirmedCheckpoint.frame, 30);
    assert.equal(n.stats.failedStateRestores, 3);
    assert.equal(n.currentFrame, 30);
    assert.equal(n.state, 'error');
});

test('deliberate corruption is restricted to a running client and refreshes its visible hash', async t => {
    const { n, peer, core, app, tick, el } = await started(t, 'client');
    let corrupted = false;
    core._netplay_corrupt_rdram = () => (corrupted = true);
    n.corruptClientRdram();
    assert.equal(corrupted, false);
    assert.match(app.rivetsData.lblError, /only on a running client/);
    peer.receive('resume', { player: 1, frame: 30 });
    tick(101);
    const previous = el('LocalHash').textContent;
    core._netplay_corrupt_rdram = () => 0;
    n.corruptClientRdram();
    assert.equal(el('LocalHash').textContent, previous);
    core._netplay_corrupt_rdram = () => (corrupted = true);
    n.corruptClientRdram();
    assert.equal(corrupted, true);
    assert.equal(el('LocalHash').textContent, hash);
});

test('join progress works when the app omits its optional loading-status hooks', t => {
    const { n, app, failures } = fixture(t);
    delete app.beginLoadingStatus;
    delete app.completeLoadingStatus;
    delete app.failLoadingStatus;
    n.beginJoinProgress('Joining', 'Detail', 25);
    assert.equal(n.joinProgressActive, true);
    assert.equal(n.joinProgressPercent, 25);
    assert.equal(document.getElementById('romLoadingCancel').hidden, false);
    n.updateJoinProgress('Waiting', '', 10);
    assert.equal(n.joinProgressPercent, 25);
    n.completeJoinProgress();
    assert.equal(n.joinProgressActive, false);
    assert.equal(n.joinProgressPercent, 100);
    assert.equal(document.getElementById('romLoadingCancel').hidden, true);
    n.beginJoinProgress('Retrying');
    n.failJoinProgress('Host unavailable');
    assert.equal(n.joinProgressActive, false);
    assert.ok(!n.returnToRooms);
    assert.deepEqual(failures, []);
});

test('an unselected room size is rejected by room validation', async t => {
    const host = await lobby(t, 'host', [1, 2]);
    host.el('InputDelay').value = '2';
    host.el('MaxPlayers').value = '';
    assert.equal(host.n.validateRoomInputs(), null);
    assert.match(host.app.rivetsData.lblError, /Room size must be between 2 and 4/);
    assert.match(host.el('Status').textContent, /Room size must be between 2 and 4/);
});

test('an unselected room size cannot open a dedicated transport', async t => {
    const { n, load, el, app, sockets } = fixture(t);
    await load();
    el('ServerUrl').value = 'unit.invalid/netplay';
    el('InputDelay').value = '2';
    el('MaxPlayers').value = '';
    await n.connectDedicated('host', null);
    assert.equal(n.transport, null);
    assert.deepEqual(sockets, []);
    assert.match(app.rivetsData.lblError, /Room size must be between 2 and 4/);
});

test('a room ROM change fails closed when the cache endpoint is not configured', async t => {
    const { n, peer, el, failures } = await lobby(t);
    el('ServerUrl').value = '';
    await n.changeRoomRom(rom, 'Demo.z64');
    assert.match(failures.at(-1), /rejected the ROM upload/);
    assert.deepEqual(peer.messages('room_rom_change'), []);
});

test('recommended input delay falls back through missing delay, player and quality state', async t => {
    const { n } = await lobby(t, 'host', [1]);
    n.roomInputDelay = 'later';
    n.inputDelay = 4;
    assert.equal(n.recommendedInputDelay(), 4);
    n.inputDelay = 2.5;
    assert.equal(n.recommendedInputDelay(), 6);
    n.roomInputDelay = 3;
    n.sessionPlayers = null;
    n.connectionQuality = null;
    assert.equal(n.recommendedInputDelay(), 3);
    n.sessionPlayers = [2];
    n.connectionQuality = new Map([[2, { rtt: 100, jitter: 10 }]]);
    n.roomInputDelay = 2;
    n.inputDelay = 2;
    delete n.fps;
    // One report: the slowest report is also the second-slowest, and the
    // missing fps defaults to 60, so ceil((100 + 2*10) / (1000/60)) + 3 = 11.
    assert.equal(n.recommendedInputDelay(), 11);
    n.connectionQuality = new Map();
    n.sessionPlayers = [];
});

test('join progress works when the optional loading-status app is absent', t => {
    const { n, app, failures } = fixture(t);
    const realApp = n.app;
    n.app = null;
    n.beginJoinProgress('Joining', 'Detail', 25);
    assert.equal(n.joinProgressActive, true);
    assert.equal(n.joinProgressPercent, 25);
    assert.equal(document.getElementById('romLoadingCancel').hidden, false);
    n.updateJoinProgress('Waiting', '', 10);
    assert.equal(n.joinProgressPercent, 25);
    n.completeJoinProgress();
    assert.equal(n.joinProgressActive, false);
    assert.equal(n.joinProgressPercent, 100);
    assert.equal(document.getElementById('romLoadingCancel').hidden, true);
    n.beginJoinProgress('Retrying');
    n.failJoinProgress('Host unavailable');
    assert.equal(n.joinProgressActive, false);
    assert.ok(!n.returnToRooms);
    assert.deepEqual(failures, []);
    n.app = realApp;
    assert.equal(app, realApp);
});

test('a watchdog that fires after progress ended does not fail the session', t => {
    const { n, tick, failures } = fixture(t);
    n.beginJoinProgress('Joining');
    n.joinProgressActive = false;
    tick(45001);
    assert.equal(n.state, 'idle');
    assert.deepEqual(failures, []);
});

test('module readiness resolves without an app hook and rejects without rivets data', async t => {
    const { n, app } = fixture(t);
    const realApp = n.app;
    n.app = { rivetsData: { moduleInitializing: false } };
    await n.waitForModuleReady(1000);
    n.app = null;
    await assert.rejects(n.waitForModuleReady(1000), /rivetsData/);
    n.app = realApp;
    assert.equal(n.app, app);
});

test('a dedicated invitation with an empty location href publishes no invite URL', t => {
    const invite = { room, endpoint: 'unit.invalid/netplay',
        serverUrl: 'https://unit.invalid/netplay' };
    const { n, tick, sockets, el, inject } = fixture(t, { invite });
    inject('location', { href: '', hash: '' });
    tick(1);
    assert.equal(n.roomInviteUrl, '');
    assert.equal(el('CopyInvite').disabled, true);
    assert.match(el('InviteStatus').textContent,
        /Finding the invited room on its dedicated server/);
    const list = sockets.at(-1);
    list.open();
    assert.deepEqual(list.sent,
        [{ type: 'room_info_request', room, protocol: 7 }]);
});

test('a direct invitation with an empty location href publishes no invite URL', async t => {
    const { n, inject, el } = fixture(t);
    inject('location', { href: '', hash: '' });
    await n.joinDirectInvitation(invitation);
    assert.equal(n.roomInviteUrl, '');
    assert.equal(el('CopyInvite').disabled, true);
    assert.equal(el('InviteStatus').textContent,
        'Joining this private direct invitation…');
    assert.notEqual(n.pendingDirectTransport, null);
});

test('a room ROM change proceeds when no cache upload is pending', async t => {
    const { n, peer, failures } = await lobby(t);
    n.beginRomCacheUpload = () => null;
    await n.changeRoomRom(rom, 'Demo.z64');
    assert.equal(n.romCacheUpload, null);
    assert.deepEqual(failures, []);
    const change = peer.messages('room_rom_change').at(-1);
    assert.equal(change.rom_hash, romHash);
    assert.equal(change.file_name, 'Demo.z64');
});

test('a matching loaded ROM joins directly without re-sending cached bytes', async t => {
    const { n, direct, load, loads } = fixture(t);
    await load();
    n.directRomBytes = null;
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    await direct.client.onromoffer(offer);
    assert.equal(n.transport, peer);
    assert.equal(peer.updated, undefined);
    assert.equal(peer.sent[0].room, 1);
    assert.deepEqual(loads, []);
});

test('a direct offer callback without a transport leaves the pending peer alone', async t => {
    const { n, failures } = fixture(t);
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    await n.handleDirectRomOffer(null, offer);
    assert.equal(peer.readyState, 1);
    assert.equal(n.pendingDirectTransport, peer);
    assert.deepEqual(failures, []);
});

test('direct ROM loading uses fallback names when the transferred offer omits them', async t => {
    const { n, app, direct, loads } = fixture(t);
    await n.joinDirectInvitation(invitation);
    const peer = n.pendingDirectTransport;
    const transferred = { ...offer };
    await direct.client.onromoffer(transferred);
    assert.equal(peer.requested, true);
    transferred.file_name = '';
    transferred.game_name = '';
    await direct.client.onrom(rom, transferred);
    assert.equal(app.rom_name, 'netplay-game.z64');
    assert.equal(app.rom_display_name, 'Direct netplay game');
    assert.deepEqual(loads, [rom]);
});

test('missing compatibility configs compare as empty and reset the graphics plugin', t => {
    const { n, app } = fixture(t);
    n.compatibilityHello = () => ({ type: 'hello', protocol: 7, rom_hash: romHash });
    const differences = n.compatibilityDifferences({
        protocol: 7, rom_hash: romHash, build_id: 'other-build',
        expansion_pak: true, rdram_size: 0x800000,
        config: { core: 'cached_interpreter', gfx_plugin: 'rice',
            cheats: [], input_delay: 2 } });
    const graphics = differences.find(difference =>
        difference.label === 'graphics plugin');
    assert.equal(graphics.local, undefined);
    assert.equal(graphics.remote, 'rice');
    assert.match(n.compatibilityError(differences),
        /graphics plugin differs \(reported values: missing vs rice\)/);
    app.rivetsData.forceAngry = true;
    app.rivetsData.ricePlugin = true;
    n.applyRoomCompatibility({}, [{ label: 'graphics plugin' }]);
    assert.equal(app.rivetsData.forceAngry, false);
    assert.equal(app.rivetsData.ricePlugin, false);
    assert.equal(app.rivetsData.pluginTemp, 'glide');
    assert.equal(localStorage.getItem('n64wasm-ricePlugin'), 'false');
});

test('a stale room-list timer does not fail a replaced list socket', async t => {
    const { n, el, sockets, tick, load, failures } = fixture(t);
    await load();
    n.showPanel();
    const first = sockets[0];
    first.open();
    assert.equal(first.sent[0].type, 'room_list_request');
    n.roomListSocket = new Peer();
    tick(5000);
    assert.equal(n.roomListSocket.readyState, 0);
    assert.doesNotMatch(el('RoomListStatus').textContent, /timed out/);
    assert.deepEqual(failures, []);
});

test('closing a transport while idle stays idle without a disconnect diagnostic', async t => {
    const { n, peer, enabled, diagnostics } = await lobby(t, 'client');
    n.completeJoinProgress();
    n.setState('idle');
    peer.onclose({});
    assert.equal(n.state, 'idle');
    assert.equal(n.transport, null);
    assert.equal(enabled.at(-1), 0);
    assert.equal(diagnostics.flat().some(part =>
        String(part).includes('netplay lobby disconnected')), false);
});

test('a pause without a message still pauses a running host', async t => {
    const { n, peer } = await running(t);
    n.onPause(null);
    assert.equal(n.state, 'paused');
    peer.receive('pause', { player: 2 });
    assert.equal(n.state, 'paused');
});

test('a repair acknowledgement without a pending checkpoint still resumes', async t => {
    const { n, peer } = await running(t);
    n.startRunning(15, false);
    assert.equal(n.synchronizeManagedState(), true);
    assert.equal(n.pendingRepairCheckpoint.frame, 15);
    n.pendingRepairCheckpoint = null;
    peer.receive('state_sync_ack', { player: 2, frame: 15, hash, ok: true });
    assert.equal(n.stats.successfulResyncs, 1);
    assert.deepEqual(peer.messages('resume'),
        [{ type: 'resume', frame: 15, initial: false, input_delay: 2 }]);
    assert.equal(n.state, 'running');
    assert.equal(n.confirmedCheckpoint, null);
});

test('errors are visible when the app or its rivets data is omitted', async t => {
    const { n, peer, app, el } = await lobby(t);
    el('StatsBar').remove();
    el('DirectDiagnostics').remove();
    const realApp = n.app;
    n.app = {};
    peer.receive('error', { message: 'boom without rivets data' });
    assert.equal(n.state, 'error');
    assert.equal(el('Status').textContent, 'error: boom without rivets data');
    assert.equal(realApp.rivetsData.lblError, undefined);
    n.app = null;
    peer.receive('error', { message: 'boom without an app' });
    assert.equal(n.state, 'error');
    assert.equal(el('Status').textContent, 'error: boom without an app');
    n.app = realApp;
    assert.equal(n.app, app);
});

test('a stalled frame with no missing list still names a peer in the status', async t => {
    const { n, tick, animate, el } = await running(t, 'host', [1, 2, 3]);
    tick(101);
    animate();
    assert.equal(n.waitingForInput, true);
    n.missingInputPlayers = [];
    n.updatePanel(false, true);
    assert.equal(el('Status').textContent,
        'network catch-up — missing a peer packet for frame 0');
});

test('an out-of-range room size selected in the DOM is rejected by room validation', async t => {
    const host = await lobby(t, 'host', [1, 2]);
    const input = host.el('MaxPlayers');
    input.append(new window.Option('5', '5'));
    input.value = '5';
    assert.equal(input.value, '5');
    assert.equal(input.selectedOptions[0].value, '5');
    host.el('InputDelay').value = '2';
    assert.equal(host.n.validateRoomInputs(), null);
    assert.match(host.app.rivetsData.lblError, /Room size must be between 2 and 4/);
    assert.match(host.el('Status').textContent, /Room size must be between 2 and 4/);
});

test('an out-of-range room size selected in the DOM cannot open a dedicated transport', async t => {
    const { n, load, el, app, sockets } = fixture(t);
    await load();
    const input = el('MaxPlayers');
    input.append(new window.Option('5', '5'));
    input.value = '5';
    assert.equal(input.value, '5');
    assert.equal(input.selectedOptions[0].value, '5');
    el('ServerUrl').value = 'unit.invalid/netplay';
    el('InputDelay').value = '2';
    await n.connectDedicated('host', null);
    assert.equal(n.transport, null);
    assert.deepEqual(sockets, []);
    assert.match(app.rivetsData.lblError, /Room size must be between 2 and 4/);
});
