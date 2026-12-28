'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { N64Netplay } = require('../dist/netplay');
const {
    n64ServerlessCompress,
    n64ServerlessDecompress
} = require('../dist/netplay-serverless');

test('derives the default relay URL from the page origin', () => {
    const netplay = Object.create(N64Netplay.prototype);

    assert.equal(netplay.defaultServerUrl({}, {
        protocol: 'https:',
        host: 'my.site.com'
    }), 'my.site.com/netplay');
    assert.equal(netplay.defaultServerUrl({}, {
        protocol: 'http:',
        host: 'localhost:8000'
    }), 'localhost:8000/netplay');
});

test('an explicit relay URL overrides the page-derived default', () => {
    const netplay = Object.create(N64Netplay.prototype);

    assert.equal(netplay.defaultServerUrl({
        NETPLAY_SERVER_URL: ' wss://relay.example/netplay '
    }, {
        protocol: 'https:',
        host: 'my.site.com'
    }), 'relay.example/netplay');
});

test('matchmaking keys include deterministic compatibility data', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.compatibilityHello = () => ({
        type: 'hello',
        protocol: 1,
        rom_hash: 'rom',
        config: { input_delay: 6 }
    });

    assert.equal(netplay.matchmakingKey(),
        '{"protocol":1,"rom_hash":"rom","config":{"input_delay":6}}');
});

test('legacy save hashes are ignored by compatibility checks', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.compatibilityHello = () => ({
        protocol: 1,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: { input_delay: 6 },
        expansion_pak: true,
        rdram_size: 0x800000
    });

    assert.deepEqual(netplay.compatibilityDifferences({
        protocol: 1,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: { input_delay: 6 },
        expansion_pak: true,
        rdram_size: 0x800000,
        initial_save_memory_hash: 'different-phone-save'
    }), []);
});

test('compatibility errors identify values, likely cause, and remedy', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.compatibilityHello = () => ({
        protocol: 1,
        rom_hash: 'desktop-rom-hash',
        build_id: 'same-build',
        config: { input_delay: 6 },
        expansion_pak: true,
        rdram_size: 0x800000
    });
    const differences = netplay.compatibilityDifferences({
        protocol: 1,
        rom_hash: 'phone-rom-hash',
        build_id: 'same-build',
        config: { input_delay: 6 },
        expansion_pak: true,
        rdram_size: 0x800000
    });
    const message = netplay.compatibilityError(differences);

    assert.match(message, /ROM file differs/);
    assert.match(message, /desktop-rom-hash vs phone-rom-hash/);
    assert.match(message, /exact same ROM dump/);
});

test('configuration errors name the exact setting that differs', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.compatibilityHello = () => ({
        protocol: 1,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: {
            core: 'cached_interpreter',
            gfx_plugin: 'glide64',
            use_vbo: false,
            mouse_mode: false,
            cheats: [],
            input_delay: 6
        },
        expansion_pak: true,
        rdram_size: 0x800000
    });
    const differences = netplay.compatibilityDifferences({
        protocol: 1,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: {
            core: 'cached_interpreter',
            gfx_plugin: 'glide64',
            use_vbo: false,
            mouse_mode: false,
            cheats: [],
            input_delay: 3
        },
        expansion_pak: true,
        rdram_size: 0x800000
    });
    const message = netplay.compatibilityError(differences);

    assert.equal(differences.length, 1);
    assert.match(message, /input delay differs/);
    assert.match(message, /6 vs 3/);
    assert.match(message, /same Input delay value/);
});

test('VBO is a local rendering optimization, not room compatibility', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.compatibilityHello = () => ({
        protocol: 7,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: {
            core: 'cached_interpreter',
            gfx_plugin: 'glide64',
            cheats: [],
            input_delay: 6
        },
        expansion_pak: true,
        rdram_size: 0x800000
    });

    assert.deepEqual(netplay.compatibilityDifferences({
        protocol: 7,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: {
            core: 'cached_interpreter',
            gfx_plugin: 'glide64',
            use_vbo: true,
            cheats: [],
            input_delay: 6
        },
        expansion_pak: true,
        rdram_size: 0x800000
    }), []);
});

test('room video and cheat differences can be applied automatically', () => {
    const previousStorage = global.localStorage;
    const saved = new Map();
    let savedCheats = 0;
    const netplay = Object.create(N64Netplay.prototype);
    netplay.protocolVersion = 7;
    netplay.romHash = 'same-rom';
    netplay.buildId = 'same-build';
    netplay.inputDelay = 6;
    netplay.rdramSize = 0x800000;
    netplay.app = {
        rivetsData: {
            forceAngry: false,
            ricePlugin: false,
            cheats: [{
                name: 'Old code', address: '80000000',
                value: '0001', active: true
            }]
        },
        saveCheats: () => { savedCheats++; }
    };
    global.localStorage = {
        setItem: (key, value) => saved.set(key, value)
    };
    const room = {
        match_key: JSON.stringify({
            protocol: 7,
            rom_hash: 'same-rom',
            build_id: 'same-build',
            config: {
                core: 'cached_interpreter',
                gfx_plugin: 'rice',
                use_vbo: true,
                cheats: [{ address: '80000004', value: '0002' }],
                input_delay: 6
            },
            expansion_pak: true,
            rdram_size: 0x800000
        })
    };

    const differences = netplay.automaticCompatibilityDifferences(room);
    assert.deepEqual(differences.map((entry) => entry.label),
        ['graphics plugin', 'active cheats']);
    netplay.applyRoomCompatibility(room, differences);

    assert.equal(netplay.app.rivetsData.ricePlugin, true);
    assert.equal(netplay.app.rivetsData.forceAngry, false);
    assert.equal(netplay.app.rivetsData.cheats[0].active, false);
    assert.equal(netplay.app.rivetsData.cheats[1].active, true);
    assert.equal(saved.get('n64wasm-ricePlugin'), 'true');
    assert.equal(savedCheats, 1);
    global.localStorage = previousStorage;
});

test('temporary room compatibility settings are restored after leaving',
    (context) => {
        const previousStorage = global.localStorage;
        const previousSessionStorage = global.sessionStorage;
        const previousDocument = global.document;
        context.after(() => {
            global.localStorage = previousStorage;
            global.sessionStorage = previousSessionStorage;
            global.document = previousDocument;
        });
        const localValues = new Map();
        const sessionValues = new Map();
        const delayInput = { value: '4' };
        global.localStorage = {
            setItem: (key, value) => localValues.set(key, value)
        };
        global.sessionStorage = {
            getItem: (key) => sessionValues.get(key) || null,
            setItem: (key, value) => sessionValues.set(key, value),
            removeItem: (key) => sessionValues.delete(key)
        };
        global.document = {
            getElementById: (id) => id === 'netplayInputDelay' ?
                delayInput : null
        };
        let savedCheats = 0;
        const netplay = Object.create(N64Netplay.prototype);
        netplay.temporaryCompatibilityKey = 'temporary-settings';
        netplay.inputDelay = 4;
        netplay.app = {
            rivetsData: {
                forceAngry: false,
                ricePlugin: true,
                cheats: [{ name: 'Original', active: true }]
            },
            saveCheats: () => { savedCheats++; }
        };

        assert.equal(netplay.captureTemporaryCompatibilitySettings(), true);
        netplay.app.rivetsData.forceAngry = true;
        netplay.app.rivetsData.ricePlugin = false;
        netplay.app.rivetsData.cheats = [{ name: 'Room code', active: true }];
        delayInput.value = '9';
        netplay.inputDelay = 9;

        assert.equal(netplay.restoreTemporaryCompatibilitySettings(), true);
        assert.equal(netplay.app.rivetsData.forceAngry, false);
        assert.equal(netplay.app.rivetsData.ricePlugin, true);
        assert.deepEqual(netplay.app.rivetsData.cheats,
            [{ name: 'Original', active: true }]);
        assert.equal(delayInput.value, '4');
        assert.equal(netplay.inputDelay, 4);
        assert.equal(localValues.get('n64wasm-ricePlugin'), 'true');
        assert.equal(savedCheats, 1);
        assert.equal(sessionValues.has('temporary-settings'), false);
    });

test('leaving requires two presses of the same button with a safety gate',
    (context) => {
        const previousDocument = global.document;
        context.after(() => { global.document = previousDocument; });
        const classes = new Set();
        const icon = { textContent: 'exit_to_app' };
        const button = {
            disabled: false,
            title: '',
            classList: {
                add: (name) => classes.add(name),
                remove: (name) => classes.delete(name)
            },
            setAttribute: () => {},
            querySelector: () => icon
        };
        global.document = {
            getElementById: (id) => id === 'netplayDisconnect' ?
                button : null
        };
        const netplay = Object.create(N64Netplay.prototype);
        netplay.leaveConfirmationArmed = false;
        netplay.leaveConfirmationReadyTimer = null;
        netplay.leaveConfirmationExpiryTimer = null;
        let disconnected = 0;
        netplay.disconnect = () => { disconnected++; };

        netplay.showLeaveConfirmation();
        assert.equal(netplay.leaveConfirmationArmed, true);
        assert.equal(button.disabled, true);
        assert.equal(classes.has('netplay-leave-armed'), true);
        assert.equal(icon.textContent, 'priority_high');
        assert.equal(disconnected, 0);

        button.disabled = false;
        netplay.showLeaveConfirmation();
        assert.equal(netplay.leaveConfirmationArmed, false);
        assert.equal(classes.has('netplay-leave-armed'), false);
        assert.equal(icon.textContent, 'exit_to_app');
        assert.equal(disconnected, 1);
    });

test('join errors close the partial room and restore the idle UI', () => {
    const netplay = Object.create(N64Netplay.prototype);
    let closed = 0;
    let disabled = 0;
    let failedMessage = '';
    Object.assign(netplay, {
        app: {
            rivetsData: {},
            failLoadingStatus: (title, message) => {
                failedMessage = message;
            }
        },
        state: 'connecting',
        mode: 'dedicated',
        room: 7,
        role: 'client',
        player: 2,
        roomPlayers: [1, 2],
        roomPlayerNames: new Map(),
        sessionPlayers: [1, 2],
        roomName: 'Test',
        roomHidden: false,
        roomStatus: 'lobby',
        playerNameEditActive: false,
        pendingJoinRequests: new Map(),
        connectionQuality: new Map(),
        pendingDirectTransport: null,
        pendingDirectOffer: null,
        pendingDedicatedInvite: null,
        joinProgressActive: true,
        joinWatchdogTimer: null,
        emulatorLoaded: true,
        transport: {
            onclose: null,
            close: () => { closed++; }
        },
        stopQualityProbes: () => {},
        setNetplayEnabled: () => { disabled++; },
        renderConnectionQuality: () => {},
        hideLeaveConfirmation: () => {},
        setState: (state) => { netplay.state = state; },
        refreshRooms: () => {},
        setRoomInvitation: () => {},
        completeJoinProgress: N64Netplay.prototype.completeJoinProgress,
        clearJoinWatchdog: N64Netplay.prototype.clearJoinWatchdog,
        failJoinProgress: N64Netplay.prototype.failJoinProgress,
        disconnect: N64Netplay.prototype.disconnect
    });

    N64Netplay.prototype.setError.call(netplay, 'settings differ');

    assert.equal(failedMessage, 'settings differ');
    assert.equal(closed, 1);
    assert.equal(disabled, 1);
    assert.equal(netplay.transport, null);
    assert.equal(netplay.roomPlayers.length, 0);
    assert.equal(netplay.state, 'idle');
});

test('local mouse controls do not affect room compatibility', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.compatibilityHello = () => ({
        protocol: 7,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: {
            core: 'cached_interpreter',
            gfx_plugin: 'glide64',
            use_vbo: false,
            cheats: [],
            input_delay: 6
        },
        expansion_pak: true,
        rdram_size: 0x800000
    });

    assert.deepEqual(netplay.compatibilityDifferences({
        protocol: 7,
        rom_hash: 'same-rom',
        build_id: 'same-build',
        config: {
            core: 'cached_interpreter',
            gfx_plugin: 'glide64',
            use_vbo: false,
            mouse_mode: true,
            cheats: [],
            input_delay: 6
        },
        expansion_pak: true,
        rdram_size: 0x800000
    }), []);
});

test('dedicated initial state compression round-trips transparently',
    async () => {
        const previousModule = global.Module;
        const previousCompress = global.n64ServerlessCompress;
        const previousDecompress = global.n64ServerlessDecompress;
        const stateSize = 128 * 1024;
        const netplay = Object.create(N64Netplay.prototype);
        Object.assign(netplay, {
            mode: 'dedicated',
            protocolVersion: 7,
            binaryHeaderSize: 24,
            compressedStateHeaderSize: 12,
            compressedStateMagic: [0x4e, 0x36, 0x34, 0x5a],
            updateJoinProgress: () => {}
        });
        global.Module = {
            _netplay_get_state_size: () => stateSize
        };
        global.n64ServerlessCompress = n64ServerlessCompress;
        global.n64ServerlessDecompress = n64ServerlessDecompress;
        try {
            const packet = new Uint8Array(24 + stateSize);
            packet.set([0x4e, 0x36, 0x34, 0x53, 7, 1]);
            const outgoing =
                await netplay.compressDedicatedStatePacket(packet);
            const restored = await netplay.decompressStatePacket(
                outgoing.buffer.slice(
                    outgoing.byteOffset,
                    outgoing.byteOffset + outgoing.byteLength));
            assert.deepEqual(new Uint8Array(restored), packet);
            if (typeof CompressionStream !== 'undefined')
                assert.ok(outgoing.byteLength < packet.byteLength);
        } finally {
            global.Module = previousModule;
            global.n64ServerlessCompress = previousCompress;
            global.n64ServerlessDecompress = previousDecompress;
        }
    });

test('the compatibility handshake never advertises the local save hash', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.app = {
        rivetsData: {
            cheats: [],
            forceAngry: false,
            ricePlugin: false,
            useVBO: false,
            mouseMode: false
        }
    };
    netplay.protocolVersion = 4;
    netplay.romHash = 'rom-hash';
    netplay.buildId = 'build-id';
    netplay.inputDelay = 6;
    netplay.rdramSize = 0x800000;
    netplay.saveMemoryHash = 'local-save';

    assert.equal(Object.hasOwn(
        netplay.compatibilityHello(), 'initial_save_memory_hash'), false);
});

test('preparing a direct ROM never uploads it to the dedicated cache', async () => {
    const netplay = Object.create(N64Netplay.prototype);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    let uploads = 0;
    netplay.mode = 'serverless';
    netplay.app = {
        romSource: 'custom',
        romShareable: true
    };
    netplay.sha256 = async () => 'a'.repeat(64);
    netplay.beginRomCacheUpload = () => { uploads++; };

    await netplay.prepareCompatibility(bytes);

    assert.equal(uploads, 0);
    assert.strictEqual(netplay.directRomBytes, bytes);
    assert.strictEqual(netplay.customRomBytes, bytes);
});

test('joining a room prefers its persistent browser ROM cache', async () => {
    const netplay = Object.create(N64Netplay.prototype);
    let loadedBytes;
    let networkRequests = 0;
    const originalFetch = global.fetch;
    netplay.emulatorLoaded = false;
    netplay.catalogRomForRoom = () => null;
    netplay.app = {
        beginRomLoad: () => true,
        getCachedRomByHash: async () => ({
            fileName: 'cached.z64',
            displayName: 'Cached game',
            sourceUrl: '',
            shareable: true,
            bytes: new Uint8Array([9, 8, 7])
        }),
        updateRomLoad: () => {},
        LoadEmulator: async (bytes) => {
            loadedBytes = bytes;
            return true;
        }
    };
    global.document = {
        getElementById: () => ({ value: '' })
    };
    global.fetch = async () => {
        networkRequests++;
        throw new Error('network should not be used');
    };

    await netplay.joinAvailableRoom({
        room: 22,
        game_name: 'Cached game',
        rom_hash: 'cached-hash',
        rom_available: true,
        input_delay: 6
    });

    assert.deepEqual(loadedBytes, new Uint8Array([9, 8, 7]));
    assert.equal(netplay.app.romSource, 'browser-cache');
    assert.equal(netplay.app.romShareable, true);
    assert.equal(networkRequests, 0);
    netplay.clearJoinWatchdog();

    global.fetch = originalFetch;
    delete global.document;
});

test('a verified initial snapshot always persists the authoritative host save',
    () => {
    const netplay = Object.create(N64Netplay.prototype);
    let persisted = 0;
    let acknowledgement;
    netplay.role = 'client';
    netplay.stats = {
        failedStateRestores: 0,
        successfulStateRestores: 0
    };
    netplay.inputs = new Map([[1, []]]);
    netplay.localSentFrames = new Set([1]);
    netplay.app = { SaveSram: () => persisted++ };
    netplay.restoreStatePacket = () => true;
    netplay.readHash = () => 'host-save-hash';
    netplay.promoteCheckpoint = () => {};
    netplay.sendJson = (message) => { acknowledgement = message; };
    netplay.setState = () => {};
    netplay.updatePanel = () => {};
    global.Module = { _netplay_write_save_memory: () => 1 };

    netplay.loadInitialState({
        frame: 0,
        hash: 'state-hash',
        state: new Uint8Array([1, 2, 3])
    });

    assert.equal(persisted, 1);
    assert.equal(netplay.saveMemoryHash, 'host-save-hash');
    assert.match(netplay.saveStatus, /host save applied/);
    assert.equal(netplay.stats.successfulStateRestores, 1);
    assert.deepEqual(acknowledgement, {
        type: 'peer_ready',
        phase: 'initial_state_loaded',
        frame: 0,
        hash: 'state-hash'
    });

    delete global.Module;
});

test('a local save persistence failure never blocks the host snapshot', () => {
    const netplay = Object.create(N64Netplay.prototype);
    let acknowledgement;
    netplay.role = 'client';
    netplay.stats = {
        failedStateRestores: 0,
        successfulStateRestores: 0
    };
    netplay.inputs = new Map();
    netplay.localSentFrames = new Set();
    netplay.app = {
        SaveSram: () => {
            throw new Error('storage denied');
        }
    };
    netplay.restoreStatePacket = () => true;
    netplay.readHash = () => 'host-save-hash';
    netplay.promoteCheckpoint = () => {};
    netplay.sendJson = (message) => { acknowledgement = message; };
    netplay.setState = () => {};
    netplay.updatePanel = () => {};
    global.Module = { _netplay_write_save_memory: () => 1 };

    netplay.loadInitialState({
        frame: 0,
        hash: 'state-hash',
        state: new Uint8Array([1])
    });

    assert.equal(acknowledgement.type, 'peer_ready');
    assert.match(netplay.saveStatus, /browser storage unavailable/);
    assert.equal(netplay.stats.successfulStateRestores, 1);

    delete global.Module;
});

test('optional arrow mode overrides analog axes without changing buttons', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.app = {
        rivetsData: {
            inputController: {
                Arrow_Up: true,
                Arrow_Down: false,
                Arrow_Left: true,
                Arrow_Right: false
            }
        }
    };
    global.Module = {
        _netplay_capture_local_input: () =>
            (0xfa << 24) | (0x05 << 16) | 0x1234
    };
    global.document = {
        getElementById: () => ({ checked: true })
    };

    assert.deepEqual(netplay.captureLocalInput(), {
        buttons: 0x1234,
        stick_x: -80,
        stick_y: 80
    });

    netplay.app.rivetsData.inputController = {
        Arrow_Up: false,
        Arrow_Down: false,
        Arrow_Left: false,
        Arrow_Right: false
    };
    assert.deepEqual(netplay.captureLocalInput(), {
        buttons: 0x1234,
        stick_x: 5,
        stick_y: -6
    });

    delete global.Module;
    delete global.document;
});

test('room player lists support all four slots and reject invalid assignments',
    () => {
        const netplay = Object.create(N64Netplay.prototype);

        assert.deepEqual(netplay.validPlayerList([4, 2, 1, 3]),
            [1, 2, 3, 4]);
        assert.equal(netplay.validPlayerList([1, 2, 2]), null);
        assert.equal(netplay.validPlayerList([2, 3]), null);
        assert.equal(netplay.validPlayerList([1, 5]), null);
    });

test('a dedicated invitation joins the matching room-list entry', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const invitedRoom = {
        room: 42,
        game_name: 'Invited game',
        input_delay: 8
    };
    let joined = null;
    let status = '';
    netplay.pendingDedicatedInvite = {
        serverUrl: 'wss://relay.example/netplay',
        room: 42
    };
    netplay.joinAvailableRoom = (room) => { joined = room; };
    netplay.setText = (id, message) => { status = message; };
    netplay.setError = (message) => {
        throw new Error(message);
    };

    netplay.acceptDedicatedInvitationRooms(
        'wss://relay.example/netplay', [null, { room: 41 }, invitedRoom]);

    assert.strictEqual(joined, invitedRoom);
    assert.equal(netplay.pendingDedicatedInvite, null);
    assert.match(status, /room found/i);
});

test('a dedicated invitation is not consumed by another server response',
    () => {
        const netplay = Object.create(N64Netplay.prototype);
        const invite = {
            serverUrl: 'wss://relay.example/netplay',
            room: 42
        };
        netplay.pendingDedicatedInvite = invite;
        netplay.joinAvailableRoom = () => {
            throw new Error('wrong server must not join');
        };

        netplay.acceptDedicatedInvitationRooms(
            'wss://other.example/netplay', [{ room: 42 }]);

        assert.strictEqual(netplay.pendingDedicatedInvite, invite);
});

test('inputs from every assigned remote player are retained by frame', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.state = 'running';
    netplay.sessionPlayers = [1, 2, 3, 4];
    netplay.player = 1;
    netplay.currentFrame = 10;
    netplay.inputDelay = 6;
    netplay.inputs = new Map();
    netplay.setError = (message) => {
        throw new Error(message);
    };

    for (const player of [2, 3, 4]) {
        netplay.onInput({
            frame: 12,
            player: player,
            buttons: player,
            stick_x: player * 2,
            stick_y: -player
        });
    }

    const frame = netplay.getFrameInputs(12);
    assert.equal(frame.length, 5);
    assert.deepEqual(frame[2],
        { buttons: 2, stick_x: 4, stick_y: -2 });
    assert.deepEqual(frame[3],
        { buttons: 3, stick_x: 6, stick_y: -3 });
    assert.deepEqual(frame[4],
        { buttons: 4, stick_x: 8, stick_y: -4 });
});

test('queued inputs from before a room restart are ignored until resume', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.app = {};
    netplay.sessionPlayers = [1, 2];
    netplay.player = 2;
    netplay.currentFrame = 0;
    netplay.inputDelay = 2;
    netplay.inputs = new Map();
    netplay.localSentFrames = new Set();
    netplay.localHashes = new Map();
    netplay.remoteHashes = new Map();
    netplay.sendJson = () => true;
    netplay.updatePanel = () => {};
    netplay.completeJoinProgress = () => {};
    const errors = [];
    netplay.setError = (message) => errors.push(message);
    const input = { frame: 0, player: 1, buttons: 1, stick_x: 0, stick_y: 0 };

    for (const stage of ['handshaking', 'resynchronizing', 'paused']) {
        netplay.state = stage;
        netplay.onInput({ ...input, frame: 300 });
        netplay.onInput(input);
    }
    assert.deepEqual(errors, []);
    assert.equal(netplay.inputs.size, 0);

    netplay.onResume({ player: 1, frame: 0, initial: true });
    assert.equal(netplay.state, 'running');
    netplay.onInput(input);
    assert.deepEqual(netplay.inputs.get(0)[1],
        { buttons: 1, stick_x: 0, stick_y: 0 });

    netplay.onInput({ ...input, frame: 300 });
    assert.equal(netplay.inputs.has(300), false);
    assert.deepEqual(errors,
        ['Peer sent input too far ahead of the current frame.']);
});

test('a locally rejected input send remains eligible for retry', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const attempts = [];
    netplay.player = 2;
    netplay.inputs = new Map();
    netplay.localSentFrames = new Set();
    netplay.sendJson = (message) => {
        attempts.push(message);
        return attempts.length > 1;
    };
    const input = { buttons: 3, stick_x: 4, stick_y: -5 };

    assert.equal(netplay.submitInput(12, input), false);
    assert.equal(netplay.localSentFrames.has(12), false);
    assert.equal(netplay.submitInput(12, input), true);
    assert.equal(netplay.localSentFrames.has(12), true);
    assert.equal(attempts.length, 2);
});

test('a synchronous transport send failure is reported as unsent', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const previousWarn = console.warn;
    netplay.debugPackets = false;
    netplay.transport = {
        readyState: 1,
        send: () => { throw new Error('channel closed'); }
    };
    console.warn = () => {};
    try {
        assert.equal(netplay.sendJson({ type: 'input', frame: 9 }), false);
    } finally {
        console.warn = previousWarn;
    }
});

test('resetting an input window retains earlier inputs and retries only the new window', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const sent = [];
    netplay.player = 2;
    netplay.inputDelay = 2;
    netplay.inputs = new Map();
    netplay.localSentFrames = new Set();
    netplay.captureLocalInput = () =>
        ({ buttons: 99, stick_x: 0, stick_y: 0 });
    netplay.sendJson = (message) => {
        sent.push(message);
        return true;
    };
    const remote = { buttons: 8, stick_x: -5, stick_y: 6 };
    for (let frame = 30; frame <= 33; frame++) {
        netplay.submitInput(frame, { buttons: frame, stick_x: 2, stick_y: 3 });
        netplay.storeInput(frame, 1, remote);
    }
    assert.deepEqual(sent.map(message => message.frame), [30, 31, 32, 33]);
    sent.length = 0;

    netplay.resetInputWindow(31);
    assert.deepEqual([...netplay.inputs.keys()], [30]);
    assert.deepEqual(netplay.inputs.get(30).slice(1, 3),
        [remote, { buttons: 30, stick_x: 2, stick_y: 3 }]);
    netplay.submitInput(30, { buttons: 0, stick_x: 0, stick_y: 0 });
    assert.equal(netplay.inputs.get(30)[2].buttons, 30);
    netplay.fillLocalInputPipeline(31);

    assert.deepEqual(sent.map((message) => ({
        frame: message.frame,
        buttons: message.buttons,
        stick_x: message.stick_x,
        stick_y: message.stick_y
    })), [
        { frame: 31, buttons: 99, stick_x: 0, stick_y: 0 },
        { frame: 32, buttons: 99, stick_x: 0, stick_y: 0 },
        { frame: 33, buttons: 99, stick_x: 0, stick_y: 0 }
    ]);
});

test('a revised queued input does not terminate the room', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.state = 'running';
    const warnings = [];
    const previousWarn = console.warn;
    netplay.sessionPlayers = [1, 2];
    netplay.player = 1;
    netplay.currentFrame = 31;
    netplay.inputDelay = 8;
    netplay.inputs = new Map();
    netplay.setError = (message) => {
        throw new Error(message);
    };
    netplay.storeInput(39, 2,
        { buttons: 1, stick_x: 2, stick_y: 3 });
    console.warn = (message) => warnings.push(message);
    try {
        netplay.onInput({
            frame: 39,
            player: 2,
            buttons: 4,
            stick_x: 5,
            stick_y: 6
        });
    } finally {
        console.warn = previousWarn;
    }

    assert.deepEqual(netplay.getFrameInputs(39)[2],
        { buttons: 4, stick_x: 5, stick_y: 6 });
    assert.match(warnings[0], /replaced queued input/);
});

test('input delay automatically adds enough buffer for measured latency', () => {
    const netplay = Object.create(N64Netplay.prototype);
    netplay.roomInputDelay = 6;
    netplay.inputDelay = 6;
    netplay.fps = 60;
    netplay.sessionPlayers = [1, 2];
    netplay.connectionQuality = new Map([
        [1, { rtt: 40, jitter: 4 }],
        [2, { rtt: 180, jitter: 15 }]
    ]);

    assert.equal(netplay.recommendedInputDelay(), 12);
});

test('all four native controller ports are populated and empty slots are neutral',
    () => {
        const netplay = Object.create(N64Netplay.prototype);
        const applied = [];
        global.Module = {
            _netplay_set_controller_input:
                (slot, buttons, stickX, stickY) =>
                    applied.push([slot, buttons, stickX, stickY])
        };

        netplay.applyControllerInputs([
            null,
            { buttons: 1, stick_x: 10, stick_y: 11 },
            { buttons: 2, stick_x: 20, stick_y: 21 },
            null,
            { buttons: 4, stick_x: 40, stick_y: 41 }
        ]);

        assert.deepEqual(applied, [
            [0, 1, 10, 11],
            [1, 2, 20, 21],
            [2, 0, 0, 0],
            [3, 4, 40, 41]
        ]);
        delete global.Module;
    });

test('host starts only after every client verifies the initial snapshot', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const sent = [];
    let started = 0;
    netplay.role = 'host';
    netplay.player = 1;
    netplay.sessionPlayers = [1, 2, 3, 4];
    netplay.roomInputDelay = 6;
    netplay.inputDelay = 6;
    netplay.connectionQuality = new Map();
    netplay.initialStateSent = true;
    netplay.initialStateLoaded = new Set();
    netplay.checkpointReady = new Set([1]);
    netplay.lastLocalHash = 'authoritative-hash';
    netplay.sendJson = (message) => sent.push(message);
    netplay.startRunning = () => started++;
    netplay.setError = (message) => {
        throw new Error(message);
    };

    for (const player of [2, 3]) {
        netplay.onPeerReady({
            player: player,
            phase: 'initial_state_loaded',
            frame: 0,
            hash: 'authoritative-hash'
        });
    }
    assert.equal(started, 0);
    assert.deepEqual(sent, []);

    netplay.onPeerReady({
        player: 4,
        phase: 'initial_state_loaded',
        frame: 0,
        hash: 'authoritative-hash'
    });
    assert.equal(started, 1);
    assert.deepEqual(sent, [{
        type: 'resume',
        frame: 0,
        initial: true,
        input_delay: 6
    }]);
});

test('delta repair packets contain only changed pages and reconstruct state',
    () => {
        const netplay = Object.create(N64Netplay.prototype);
        const stateSize = 4096 * 3;
        const pointer = 64;
        const base = new Uint8Array(stateSize);
        const current = base.slice();
        current[4096 + 17] = 0x7a;
        current[4096 + 200] = 0x31;
        const targetHash = '0123456789abcdef';
        netplay.protocolVersion = 4;
        netplay.binaryHeaderSize = 24;
        netplay.deltaHeaderSize = 44;
        netplay.deltaPageSize = 4096;
        netplay.binaryMagic = [0x4e, 0x36, 0x34, 0x53];
        netplay.binaryInitialState = 1;
        netplay.binaryStateSync = 2;
        netplay.binaryStateDelta = 3;
        netplay.confirmedCheckpoint = {
            frame: 300,
            hash: 'fedcba9876543210',
            state: base
        };
        netplay.readCurrentHash = () => targetHash;
        global.Module = {
            HEAPU8: new Uint8Array(pointer + stateSize + 64),
            _netplay_get_state_size: () => stateSize,
            _netplay_get_state_buffer: () => pointer,
            _netplay_unserialize_state: () => 1
        };

        const delta = netplay.makeDeltaStatePacket(
            360, targetHash, current);
        assert.ok(delta);
        assert.equal(delta.changedPages, 1);
        assert.ok(delta.packet.byteLength < stateSize / 2);

        const parsed = netplay.parseStatePacket(delta.packet.buffer);
        assert.equal(parsed.baseFrame, 300);
        assert.equal(parsed.pages.length, 1);
        assert.equal(netplay.restoreStatePacket(parsed), true);
        assert.deepEqual(
            Module.HEAPU8.slice(pointer, pointer + stateSize),
            current);
        delete global.Module;
    });

test('delta repair falls back when most state pages changed', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const stateSize = 4096 * 2;
    netplay.binaryHeaderSize = 24;
    netplay.deltaHeaderSize = 44;
    netplay.deltaPageSize = 4096;
    netplay.binaryStateDelta = 3;
    netplay.confirmedCheckpoint = {
        frame: 0,
        hash: '0000000000000000',
        state: new Uint8Array(stateSize)
    };

    assert.equal(netplay.makeDeltaStatePacket(
        30,
        '1111111111111111',
        new Uint8Array(stateSize).fill(1)), null);
});

test('connection quality grades account for ping and jitter', () => {
    const netplay = Object.create(N64Netplay.prototype);

    assert.equal(netplay.connectionQualityLevel(70, 8), 'good');
    assert.equal(netplay.connectionQualityLevel(150, 25), 'fair');
    assert.equal(netplay.connectionQualityLevel(80, 60), 'poor');
    assert.equal(netplay.connectionQualityLevel(260, 10), 'poor');
});

test('player and room names accept ordinary spaces but reject markup', () => {
    const netplay = Object.create(N64Netplay.prototype);

    assert.equal(netplay.validPlayerName('Player One'), true);
    assert.equal(netplay.validPlayerName('<Player>'), false);
    assert.equal(netplay.validRoomName('Weekend Racers'), true);
    assert.equal(netplay.validRoomName('Weekend/Racers'), false);
});

test('a host-loaded save state is synchronized to every running player', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const sentJson = [];
    const sentBinary = [];
    let localRestores = 0;
    netplay.transport = { send: (packet) => sentBinary.push(packet) };
    netplay.role = 'host';
    netplay.roomStatus = 'running';
    netplay.sessionPlayers = [1, 2];
    netplay.player = 1;
    netplay.currentFrame = 120;
    netplay.binaryStateSync = 2;
    netplay.stats = { stateSyncBytesSent: 0, fullStateSyncs: 0 };
    netplay.sendJson = (message) => sentJson.push(message);
    netplay.setState = (state) => { netplay.state = state; };
    netplay.readCurrentHash = () => '0123456789abcdef';
    netplay.serializedStateCopy = () => new Uint8Array([1, 2, 3]);
    netplay.restoreLocalAuthoritativeState = (frame, hash, state) => {
        localRestores++;
        assert.equal(frame, 120);
        assert.equal(hash, '0123456789abcdef');
        assert.deepEqual(state, new Uint8Array([1, 2, 3]));
        return true;
    };
    netplay.makeStatePacket = () => new Uint8Array([4, 5, 6, 7]);
    netplay.updatePanel = () => {};
    global.Module = { _netplay_serialize_state: () => 1 };

    assert.equal(netplay.synchronizeManagedState(), true);
    assert.deepEqual(sentJson[0], { type: 'pause', frame: 120 });
    assert.equal(sentBinary.length, 1);
    assert.equal(localRestores, 1);
    assert.deepEqual(Array.from(netplay.pendingSyncAcks), [2]);
    assert.equal(netplay.state, 'resynchronizing');

    delete global.Module;
});

test('an empty host lobby keeps running and pauses when a player joins', () => {
    const netplay = Object.create(N64Netplay.prototype);
    const enabled = [];
    netplay.desiredRole = 'auto';
    netplay.room = null;
    netplay.roomStatus = '';
    netplay.role = '';
    netplay.startQualityProbes = () => {};
    netplay.applyRoomDetails = (message, players) => {
        netplay.roomPlayers = players;
        netplay.roomStatus = message.status;
    };
    netplay.setNetplayEnabled = (value) => enabled.push(value);
    netplay.setState = () => {};
    netplay.updatePanel = () => {};
    global.document = {
        getElementById: () => ({ value: '' })
    };

    netplay.onRoomJoined({
        room: 9,
        role: 'host',
        player: 1,
        player_slots: [1],
        status: 'lobby'
    });
    assert.deepEqual(enabled, []);

    netplay.onRoomUpdate({
        room: 9,
        player_slots: [1, 2],
        status: 'lobby'
    });
    assert.deepEqual(enabled, [true]);

    netplay.onRoomUpdate({
        room: 9,
        player_slots: [1],
        status: 'lobby'
    });
    assert.deepEqual(enabled, [true, false]);
    delete global.document;
});

test('a lobby ROM switch returns every loaded player to the same lobby', () => {
    const netplay = Object.create(N64Netplay.prototype);
    let enabled = null;
    let state = '';
    netplay.room = 7;
    netplay.romHash = 'c'.repeat(64);
    netplay.roomRomHash = 'c'.repeat(64);
    netplay.roomRomResumeStatus = 'lobby';
    netplay.roomRomReady = new Set([1, 2]);
    netplay.roomPlayers = [1, 2];
    netplay.resetSession = () => { netplay.roomPlayers = []; };
    netplay.setNetplayEnabled = (value) => { enabled = value; };
    netplay.setState = (value) => { state = value; };
    netplay.updatePanel = () => {};

    netplay.onRoomRestart({
        room: 7,
        rom_hash: 'c'.repeat(64)
    });

    assert.deepEqual(netplay.roomPlayers, [1, 2]);
    assert.equal(netplay.roomStatus, 'lobby');
    assert.equal(enabled, true);
    assert.equal(state, 'lobby');
    assert.equal(netplay.roomRomHash, '');
});

test('a delta checkpoint requires identical serialized bytes on every player',
    () => {
        const netplay = Object.create(N64Netplay.prototype);
        const sent = [];
        const frame = 300;
        const stateHash = '0123456789abcdef';
        const snapshotHash = 'a'.repeat(64);
        netplay.role = 'host';
        netplay.player = 1;
        netplay.sessionPlayers = [1, 2];
        netplay.checkpointInterval = 300;
        netplay.confirmedCheckpoint = null;
        netplay.checkpointReady = new Set();
        netplay.checkpointCandidates = new Map([[
            frame,
            {
                frame: frame,
                hash: stateHash,
                snapshotHash: snapshotHash,
                state: new Uint8Array([1])
            }
        ]]);
        netplay.checkpointDigests = new Map([[
            frame,
            new Map([[1, snapshotHash], [2, 'b'.repeat(64)]])
        ]]);
        netplay.remoteHashes = new Map([[
            2, new Map([[frame, stateHash]])
        ]]);
        netplay.sendJson = (message) => sent.push(message);

        netplay.maybeConfirmCheckpoint(frame);
        assert.equal(netplay.confirmedCheckpoint, null);
        assert.deepEqual(sent, []);

        netplay.checkpointDigests.get(frame).set(2, snapshotHash);
        netplay.maybeConfirmCheckpoint(frame);
        assert.equal(netplay.confirmedCheckpoint.frame, frame);
        assert.equal(sent[0].type, 'checkpoint_confirm');
        assert.equal(sent[0].snapshot_hash, snapshotHash);
    });
