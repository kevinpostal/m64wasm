/* Minimum viable two-player delayed-lockstep netplay.
 * Serialized states use binary WebSocket packets; control traffic is JSON. */
class N64Netplay {
    constructor(app) {
        this.app = app;
        this.protocolVersion = 1;
        this.binaryHeaderSize = 24;
        this.binaryMagic = [0x4e, 0x36, 0x34, 0x53]; // N64S
        this.binaryKinds = Object.freeze({ initial_state: 1, state_sync: 2 });
        this.binaryInitialState = this.binaryKinds.initial_state;
        this.binaryStateSync = this.binaryKinds.state_sync;
        this.debugPackets = false;
        this.emulatorLoaded = false;
        this.compatibilityPrepared = false;
        this.socket = null;
        this.state = 'idle';
        this.role = '';
        this.player = 0;
        this.remotePlayer = 0;
        this.currentFrame = 0;
        this.inputDelay = 6;
        this.inputs = new Map();
        this.localSentFrames = new Set();
        this.localHashes = new Map();
        this.remoteHashes = new Map();
        this.peerHello = null;
        this.sentPeerReady = false;
        this.gotPeerReady = false;
        this.initialStateSent = false;
        this.pendingSyncFrame = null;
        this.pendingClientRestore = false;
        this.waitingForInput = false;
        this.nextFrameTime = 0;
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
        this.rafStarted = false;
        this.lastPanelUpdate = 0;
        this.panelUpdateIntervalMs = 100;
        this.lastLocalHash = '-';
        this.lastRemoteHash = '-';
        this.stats = this.newStats();
        this.bindPanel();
        this.updatePanel();
    }

    newStats() {
        return {
            framesExecuted: 0,
            framesStalled: 0,
            hashComparisons: 0,
            hashMismatches: 0,
            stateSyncBytesSent: 0,
            successfulStateRestores: 0,
            failedStateRestores: 0,
            successfulResyncs: 0,
            waitTotalMs: 0,
            waitSamples: 0,
            waitMaxMs: 0
        };
    }

    bindPanel() {
        const settings = this.app.rivetsData.settings || {};
        const defaultUrl = settings.NETPLAY_SERVER_URL ||
            ((location.protocol === 'https:' ? 'wss://' : 'ws://') +
             location.hostname + ':5500/netplay');
        const serverInput = document.getElementById('netplayServerUrl');
        const delayInput = document.getElementById('netplayInputDelay');
        const roomInput = document.getElementById('netplayRoomId');
        serverInput.value = defaultUrl;
        roomInput.value = '';
        delayInput.value = '6';
        for (const input of [serverInput, roomInput, delayInput]) {
            for (const eventName of ['keydown', 'keyup', 'keypress'])
                input.addEventListener(eventName, (event) => event.stopPropagation());
        }
        document.getElementById('netplayCreateHost').addEventListener(
            'click', () => this.connect('host'));
        document.getElementById('netplayJoinClient').addEventListener(
            'click', () => this.connect('client'));
        document.getElementById('netplayDisconnect').addEventListener(
            'click', () => this.disconnect(true));
        document.getElementById('netplayCorruptRdram').addEventListener(
            'click', () => this.corruptClientRdram());
    }

    async prepareCompatibility(romBytes) {
        try {
            this.romHash = await this.sha256(romBytes);
            this.saveMemoryHash = await this.hashInitialSaveMemory();
            this.compatibilityPrepared = true;
        } catch (error) {
            this.compatibilityPrepared = false;
            console.error('netplay compatibility hashing failed', error);
        }
    }

    onEmulatorLoaded() {
        this.emulatorLoaded = true;
        this.buildId = Module.cwrap('netplay_get_build_id', 'string', [])();
        this.rdramSize = Module._netplay_get_rdram_size() >>> 0;
        this.fps = Math.max(1, Module._netplay_get_fps() | 0);
        document.getElementById('netplayPanel').style.display = 'block';
        if (!this.rafStarted) {
            this.rafStarted = true;
            requestAnimationFrame((time) => this.pump(time));
        }
        this.updatePanel();
    }

    async sha256(bytes) {
        if (!window.crypto || !window.crypto.subtle)
            throw new Error('Web Crypto SHA-256 is unavailable');
        const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const digest = await window.crypto.subtle.digest('SHA-256', view);
        return Array.from(new Uint8Array(digest))
            .map((value) => value.toString(16).padStart(2, '0')).join('');
    }

    async hashInitialSaveMemory() {
        const files = ['/game.savememory', '/game.eep', '/game.sra', '/game.fla'];
        const hashes = {};
        for (const path of files) {
            try {
                if (FS.analyzePath(path).exists)
                    hashes[path] = await this.sha256(FS.readFile(path));
            } catch (error) {
                // A missing optional save file is represented by its absence.
            }
        }
        return this.sha256(new TextEncoder().encode(JSON.stringify(hashes)));
    }

    compatibilityHello() {
        const data = this.app.rivetsData;
        const activeCheats = (data.cheats || [])
            .filter((cheat) => cheat.active)
            .map((cheat) => ({ address: cheat.address, value: cheat.value }));
        return {
            type: 'hello',
            protocol: this.protocolVersion,
            rom_hash: this.romHash,
            build_id: this.buildId,
            config: {
                core: 'cached_interpreter',
                gfx_plugin: data.forceAngry ? 'angrylion' :
                    (data.ricePlugin ? 'rice' : 'glide64'),
                use_vbo: !!data.useVBO,
                mouse_mode: !!data.mouseMode,
                cheats: activeCheats,
                input_delay: this.inputDelay
            },
            expansion_pak: this.rdramSize === 0x800000,
            rdram_size: this.rdramSize,
            initial_save_memory_hash: this.saveMemoryHash
        };
    }

    compatibilityDifferences(peer) {
        const local = this.compatibilityHello();
        const fields = [
            ['protocol', local.protocol, peer.protocol],
            ['ROM hash', local.rom_hash, peer.rom_hash],
            ['core build', local.build_id, peer.build_id],
            ['emulator configuration', JSON.stringify(local.config), JSON.stringify(peer.config)],
            ['Expansion Pak', local.expansion_pak, peer.expansion_pak],
            ['RDRAM size', local.rdram_size, peer.rdram_size],
            ['initial save memory', local.initial_save_memory_hash,
                peer.initial_save_memory_hash]
        ];
        return fields.filter((field) => field[1] !== field[2])
            .map((field) => field[0]);
    }

    resetSession() {
        this.currentFrame = 0;
        this.inputs.clear();
        this.localSentFrames.clear();
        this.localHashes.clear();
        this.remoteHashes.clear();
        this.peerHello = null;
        this.sentPeerReady = false;
        this.gotPeerReady = false;
        this.initialStateSent = false;
        this.pendingSyncFrame = null;
        this.pendingClientRestore = false;
        this.waitingForInput = false;
        this.lastLocalHash = '-';
        this.lastRemoteHash = '-';
        this.stats = this.newStats();
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
    }

    connect(desiredRole) {
        if (!this.emulatorLoaded) {
            this.setError('Load a ROM before starting netplay.');
            return;
        }
        if (!this.compatibilityPrepared) {
            this.setError('ROM/save hashing is unavailable; netplay cannot verify compatibility.');
            return;
        }

        const serverUrl = document.getElementById('netplayServerUrl').value.trim();
        const roomText = document.getElementById('netplayRoomId').value.trim();
        const room = Number(roomText);
        const delay = Number(document.getElementById('netplayInputDelay').value);
        if (!serverUrl) {
            this.setError('Server URL is required.');
            return;
        }
        if (desiredRole === 'client' &&
            (!Number.isSafeInteger(room) || room < 1)) {
            this.setError('Enter the host\'s numeric room ID.');
            return;
        }
        if (!Number.isInteger(delay) || delay < 0 || delay > 30) {
            this.setError('Input delay must be an integer from 0 to 30.');
            return;
        }

        this.disconnect(false);
        this.inputDelay = delay;
        this.desiredRole = desiredRole;
        this.room = desiredRole === 'host' ? null : room;
        this.resetSession();
        Module._netplay_set_enabled(1);
        this.setState('connecting');

        try {
            this.socket = new WebSocket(serverUrl);
            this.socket.binaryType = 'arraybuffer';
        } catch (error) {
            this.setError('Could not open WebSocket: ' + error.message);
            return;
        }

        this.socket.onopen = () => {
            console.log('connected');
            this.setState('connected');
            const join = {
                type: 'room_join',
                create: this.desiredRole === 'host',
                protocol: this.protocolVersion
            };
            if (this.desiredRole === 'client')
                join.room = this.room;
            this.sendJson(join);
        };
        this.socket.onmessage = (event) => this.onSocketMessage(event.data);
        this.socket.onerror = () => this.setError('WebSocket transport error.');
        this.socket.onclose = () => {
            if (this.state !== 'idle' && this.state !== 'error') {
                this.setState('paused');
                console.log('netplay disconnected; emulation remains paused');
            }
            this.socket = null;
            this.updatePanel();
        };
    }

    disconnect(resumeLocal) {
        if (this.socket) {
            this.socket.onclose = null;
            this.socket.close();
            this.socket = null;
        }
        if (resumeLocal && this.emulatorLoaded)
            Module._netplay_set_enabled(0);
        if (resumeLocal) {
            this.role = '';
            this.player = 0;
            this.remotePlayer = 0;
            this.setState('idle');
        }
    }

    sendJson(message) {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN)
            return false;
        if (this.debugPackets || message.type !== 'input')
            console.debug('netplay send', message.type, message.frame === undefined ? '' : message.frame);
        this.socket.send(JSON.stringify(message));
        return true;
    }

    onSocketMessage(data) {
        if (data instanceof ArrayBuffer) {
            this.onBinaryMessage(data);
            return;
        }
        if (data instanceof Blob) {
            data.arrayBuffer().then((buffer) => this.onBinaryMessage(buffer));
            return;
        }

        let message;
        try {
            message = JSON.parse(data);
        } catch (error) {
            this.setError('Relay sent malformed JSON.');
            return;
        }
        if (this.debugPackets || message.type !== 'input')
            console.debug('netplay receive', message.type,
                message.frame === undefined ? '' : message.frame);

        switch (message.type) {
        case 'room_join': this.onRoomJoined(message); break;
        case 'hello': this.onHello(message); break;
        case 'peer_ready': this.onPeerReady(message); break;
        case 'input': this.onInput(message); break;
        case 'state_hash': this.onStateHash(message); break;
        case 'desync': this.onDesync(message); break;
        case 'pause': this.onPause(message); break;
        case 'resume': this.onResume(message); break;
        case 'state_sync_ack': this.onStateSyncAck(message); break;
        case 'error': this.setError(message.message || 'Relay/peer error.'); break;
        default: this.setError('Unknown netplay message type: ' + message.type); break;
        }
    }

    onRoomJoined(message) {
        if (!Number.isSafeInteger(message.room) || message.room < 1)
            return;
        if (this.desiredRole === 'client' && message.room !== this.room)
            return;
        this.room = message.room;
        document.getElementById('netplayRoomId').value = String(this.room);
        this.role = message.role;
        this.player = message.player | 0;
        this.remotePlayer = this.player === 1 ? 2 : 1;
        this.setState('handshaking');
        this.updatePanel();
    }

    onHello(message) {
        const differences = this.compatibilityDifferences(message);
        if (differences.length) {
            const error = 'Compatibility mismatch: ' + differences.join(', ');
            this.sendJson({ type: 'error', message: error });
            this.setError(error);
            return;
        }
        this.peerHello = message;
        if (!this.sentPeerReady) {
            this.sentPeerReady = true;
            this.sendJson({ type: 'peer_ready', phase: 'compatibility' });
        }
        console.log('handshake successful');
        this.maybeSendInitialState();
    }

    onPeerReady(message) {
        if (message.phase === 'transport') {
            // A host may have sent its first hello while the room was empty.
            this.sendJson(this.compatibilityHello());
            return;
        }
        if (message.phase === 'compatibility') {
            this.gotPeerReady = true;
            this.maybeSendInitialState();
            return;
        }
        if (message.phase === 'initial_state_loaded' && this.role === 'host') {
            if (!this.initialStateSent || message.frame !== 0 ||
                message.hash !== this.lastLocalHash) {
                this.setError('Client did not verify the initial authoritative state.');
                return;
            }
            this.sendJson({ type: 'resume', frame: 0, initial: true });
            this.startRunning(0, true);
        }
    }

    maybeSendInitialState() {
        if (this.role !== 'host' || !this.peerHello || !this.gotPeerReady ||
            this.initialStateSent)
            return;
        if (!Module._netplay_serialize_state()) {
            this.setError('Host failed to serialize the initial emulator state.');
            return;
        }
        const hash = this.readCurrentHash();
        const packet = this.makeStatePacket(this.binaryInitialState, 0, hash);
        this.socket.send(packet);
        this.initialStateSent = true;
        this.lastLocalHash = hash;
        this.setState('paused');
    }

    seedInitialInputs() {
        const neutral = { buttons: 0, stick_x: 0, stick_y: 0 };
        for (let frame = 0; frame < this.inputDelay; frame++)
            this.submitInput(frame, neutral);
    }

    fillLocalInputPipeline(frame) {
        const input = this.captureLocalInput();
        for (let pending = frame; pending <= frame + this.inputDelay; pending++)
            this.submitInput(pending, input);
    }

    startRunning(frame, initial) {
        this.currentFrame = frame;
        if (initial)
            this.seedInitialInputs();
        this.discardBefore(frame);
        if (!initial)
            this.fillLocalInputPipeline(frame);
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
        this.nextFrameTime = performance.now();
        this.waitingForInput = false;
        this.setState('running');
    }

    onInput(message) {
        const frame = Number(message.frame);
        const player = Number(message.player);
        if (!Number.isSafeInteger(frame) || frame < 0 ||
            player !== this.remotePlayer ||
            !Number.isInteger(message.buttons) ||
            !Number.isInteger(message.stick_x) ||
            !Number.isInteger(message.stick_y)) {
            this.setError('Peer sent invalid input data.');
            return;
        }
        const input = {
            buttons: message.buttons & 0xffff,
            stick_x: Math.max(-128, Math.min(127, message.stick_x)),
            stick_y: Math.max(-128, Math.min(127, message.stick_y))
        };
        const existing = this.getFrameInputs(frame)[player];
        if (existing && JSON.stringify(existing) !== JSON.stringify(input)) {
            this.setError('Peer changed an already submitted input for frame ' + frame + '.');
            return;
        }
        this.storeInput(frame, player, input);
    }

    getFrameInputs(frame) {
        if (!this.inputs.has(frame))
            this.inputs.set(frame, [null, null, null]);
        return this.inputs.get(frame);
    }

    storeInput(frame, player, input) {
        this.getFrameInputs(frame)[player] = input;
    }

    submitInput(frame, input) {
        if (this.localSentFrames.has(frame))
            return;
        this.localSentFrames.add(frame);
        this.storeInput(frame, this.player, input);
        this.sendJson({
            type: 'input',
            frame: frame,
            player: this.player,
            buttons: input.buttons,
            stick_x: input.stick_x,
            stick_y: input.stick_y
        });
    }

    captureLocalInput() {
        const value = Module._netplay_capture_local_input() >>> 0;
        const signedByte = (byte) => byte > 127 ? byte - 256 : byte;
        return {
            buttons: value & 0xffff,
            stick_x: signedByte((value >>> 16) & 0xff),
            stick_y: signedByte((value >>> 24) & 0xff)
        };
    }

    pump(time) {
        requestAnimationFrame((nextTime) => this.pump(nextTime));
        if (this.state !== 'running' || time < this.nextFrameTime)
            return;

        const targetFrame = this.currentFrame + this.inputDelay;
        this.submitInput(targetFrame, this.captureLocalInput());

        const frameInputs = this.getFrameInputs(this.currentFrame);
        if (!frameInputs[1] || !frameInputs[2]) {
            this.waitingForInput = true;
            if (this.inputWaitStarted === null)
                this.inputWaitStarted = performance.now();
            if (this.stallRecordedFrame !== this.currentFrame) {
                this.stats.framesStalled++;
                this.stallRecordedFrame = this.currentFrame;
                this.updatePanel();
            }
            return;
        }

        this.waitingForInput = false;

        Module._netplay_set_controller_input(
            0, frameInputs[1].buttons, frameInputs[1].stick_x, frameInputs[1].stick_y);
        Module._netplay_set_controller_input(
            1, frameInputs[2].buttons, frameInputs[2].stick_x, frameInputs[2].stick_y);

        if (!Module._netplay_run_frame()) {
            this.setError('Native core rejected a netplay frame request.');
            return;
        }

        const now = performance.now();
        const waitMs = this.inputWaitStarted === null ? 0 :
            Math.max(0, now - this.inputWaitStarted);
        this.stats.waitTotalMs += waitMs;
        this.stats.waitSamples++;
        this.stats.waitMaxMs = Math.max(this.stats.waitMaxMs, waitMs);
        this.stats.framesExecuted++;
        this.currentFrame++;
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
        // Keep cadence relative to the animation deadline. Basing this on
        // `now` after emulation/hash work makes a 60 Hz browser skip the next
        // refresh and effectively run the core at 30 Hz.
        const frameInterval = 1000 / this.fps;
        this.nextFrameTime = Math.max(
            this.nextFrameTime + frameInterval, time);

        const hash = this.readCurrentHash();
        this.lastLocalHash = hash;
        this.localHashes.set(this.currentFrame, hash);
        this.sendJson({
            type: 'state_hash',
            frame: this.currentFrame,
            hash: hash,
            rdram_hash: this.readHash('netplay_get_rdram_hash'),
            cpu_hash: this.readHash('netplay_get_cpu_hash'),
            rsp_hash: this.readHash('netplay_get_rsp_hash')
        });
        if (this.role === 'host')
            this.compareHash(this.currentFrame);

        this.inputs.delete(this.currentFrame - 1);
        this.pruneMap(this.localHashes, this.currentFrame - 120);
        this.pruneMap(this.remoteHashes, this.currentFrame - 120);
        this.updatePanel();
    }

    readHash(prefix) {
        const low = Module['_' + prefix + '_low']() >>> 0;
        const high = Module['_' + prefix + '_high']() >>> 0;
        return high.toString(16).padStart(8, '0') +
               low.toString(16).padStart(8, '0');
    }

    readCurrentHash() {
        return this.readHash('netplay_get_state_hash');
    }

    onStateHash(message) {
        if (!Number.isSafeInteger(message.frame) ||
            !/^[0-9a-f]{16}$/.test(message.hash)) {
            this.setError('Peer sent an invalid state hash.');
            return;
        }
        this.lastRemoteHash = message.hash;
        this.remoteHashes.set(message.frame, message.hash);
        this.remoteComponents = {
            rdram: message.rdram_hash,
            cpu: message.cpu_hash,
            rsp: message.rsp_hash
        };
        if (this.role === 'host')
            this.compareHash(message.frame);
        this.updatePanel();
    }

    compareHash(frame) {
        if (this.state !== 'running')
            return;
        const local = this.localHashes.get(frame);
        const remote = this.remoteHashes.get(frame);
        if (!local || !remote)
            return;
        this.stats.hashComparisons++;
        if (local !== remote) {
            this.stats.hashMismatches++;
            console.error('desync at frame ' + frame + ': host=' + local +
                ' client=' + remote);
            console.error('local components', {
                rdram: this.readHash('netplay_get_rdram_hash'),
                cpu: this.readHash('netplay_get_cpu_hash'),
                rsp: this.readHash('netplay_get_rsp_hash')
            }, 'remote components', this.remoteComponents);
            this.beginAuthoritativeSync(frame, local, remote);
        } else if (frame % 300 === 0) {
            console.log('frame ' + frame + ' hash match');
        }
        this.updatePanel();
    }

    beginAuthoritativeSync(mismatchFrame, hostHash, clientHash) {
        if (this.role !== 'host' || this.state !== 'running')
            return;
        this.setState('resynchronizing');
        this.sendJson({
            type: 'desync',
            frame: mismatchFrame,
            host_hash: hostHash,
            client_hash: clientHash
        });
        this.sendJson({ type: 'pause', frame: this.currentFrame });

        if (!Module._netplay_serialize_state()) {
            this.setError('Host failed to serialize an authoritative state.');
            return;
        }
        const authoritativeHash = this.readCurrentHash();
        const packet = this.makeStatePacket(
            this.binaryStateSync, this.currentFrame, authoritativeHash);
        this.socket.send(packet);
        this.stats.stateSyncBytesSent += packet.byteLength;
        this.pendingSyncFrame = this.currentFrame;
        this.lastLocalHash = authoritativeHash;
        this.updatePanel();
    }

    onDesync(message) {
        console.error('desync at frame ' + message.frame + ': host=' +
            message.host_hash + ' client=' + message.client_hash);
        if (this.role === 'client') {
            this.stats.hashMismatches++;
            this.setState('resynchronizing');
        }
    }

    onPause() {
        if (this.role === 'client')
            this.setState('resynchronizing');
        else if (this.state === 'running')
            this.setState('paused');
    }

    onResume(message) {
        if (!Number.isSafeInteger(message.frame) || message.frame < 0) {
            this.setError('Peer sent an invalid resume frame.');
            return;
        }
        if (this.pendingClientRestore) {
            this.stats.successfulResyncs++;
            this.pendingClientRestore = false;
            console.log('resynchronization successful');
        }
        this.startRunning(message.frame, !!message.initial);
    }

    onStateSyncAck(message) {
        if (this.role !== 'host' || this.pendingSyncFrame === null)
            return;
        if (!message.ok || message.frame !== this.pendingSyncFrame ||
            message.hash !== this.lastLocalHash) {
            this.setError('Client failed to restore the authoritative state.');
            return;
        }
        const frame = this.pendingSyncFrame;
        this.pendingSyncFrame = null;
        this.stats.successfulResyncs++;
        this.discardBefore(frame);
        console.log('resynchronization successful');
        this.sendJson({ type: 'resume', frame: frame, initial: false });
        this.startRunning(frame, false);
    }

    makeStatePacket(kind, frame, hash) {
        const stateSize = Module._netplay_get_state_size() >>> 0;
        const statePointer = Module._netplay_get_state_buffer() >>> 0;
        const packet = new Uint8Array(this.binaryHeaderSize + stateSize);
        packet.set(this.binaryMagic, 0);
        const view = new DataView(packet.buffer);
        view.setUint8(4, this.protocolVersion);
        view.setUint8(5, kind);
        view.setUint16(6, 0, true);
        view.setUint32(8, frame, true);
        view.setUint32(12, stateSize, true);
        view.setUint32(16, parseInt(hash.slice(8), 16), true);
        view.setUint32(20, parseInt(hash.slice(0, 8), 16), true);
        packet.set(Module.HEAPU8.subarray(
            statePointer, statePointer + stateSize), this.binaryHeaderSize);
        return packet;
    }

    parseStatePacket(buffer) {
        if (buffer.byteLength < this.binaryHeaderSize)
            throw new Error('State packet is too short');
        const bytes = new Uint8Array(buffer);
        for (let index = 0; index < this.binaryMagic.length; index++) {
            if (bytes[index] !== this.binaryMagic[index])
                throw new Error('State packet magic is invalid');
        }
        const view = new DataView(buffer);
        if (view.getUint8(4) !== this.protocolVersion)
            throw new Error('State packet protocol version is incompatible');
        const kind = view.getUint8(5);
        const frame = view.getUint32(8, true);
        const stateSize = view.getUint32(12, true);
        const expectedSize = Module._netplay_get_state_size() >>> 0;
        if (stateSize !== expectedSize ||
            buffer.byteLength !== this.binaryHeaderSize + stateSize)
            throw new Error('Serialized state size is incompatible');
        const low = view.getUint32(16, true);
        const high = view.getUint32(20, true);
        const hash = high.toString(16).padStart(8, '0') +
            low.toString(16).padStart(8, '0');
        return {
            kind: kind,
            frame: frame,
            stateSize: stateSize,
            hash: hash,
            state: bytes.subarray(this.binaryHeaderSize)
        };
    }

    onBinaryMessage(buffer) {
        let packet;
        try {
            packet = this.parseStatePacket(buffer);
        } catch (error) {
            this.setError(error.message);
            return;
        }
        if (packet.kind === this.binaryInitialState) {
            this.loadInitialState(packet);
        } else if (packet.kind === this.binaryStateSync) {
            this.loadAuthoritativeState(packet);
        } else {
            this.setError('Unknown binary state packet type.');
        }
    }

    restoreStatePacket(packet) {
        const pointer = Module._netplay_get_state_buffer() >>> 0;
        Module.HEAPU8.set(packet.state, pointer);
        if (!Module._netplay_unserialize_state(packet.stateSize))
            return false;
        const restoredHash = this.readCurrentHash();
        this.lastLocalHash = restoredHash;
        return restoredHash === packet.hash;
    }

    loadInitialState(packet) {
        if (this.role !== 'client' || packet.frame !== 0) {
            this.setError('Unexpected initial state packet.');
            return;
        }
        this.setState('resynchronizing');
        if (!this.restoreStatePacket(packet)) {
            this.stats.failedStateRestores++;
            this.setError('Initial state restored with the wrong state hash.');
            return;
        }
        this.stats.successfulStateRestores++;
        this.currentFrame = 0;
        this.inputs.clear();
        this.localSentFrames.clear();
        console.log('initial state loaded');
        this.sendJson({
            type: 'peer_ready',
            phase: 'initial_state_loaded',
            frame: 0,
            hash: packet.hash
        });
        this.setState('paused');
        this.updatePanel();
    }

    loadAuthoritativeState(packet) {
        if (this.role !== 'client') {
            this.setError('Only the client may receive an authoritative repair state.');
            return;
        }
        this.setState('resynchronizing');
        console.log('received authoritative state for frame ' + packet.frame);
        if (!this.restoreStatePacket(packet)) {
            this.stats.failedStateRestores++;
            this.sendJson({
                type: 'state_sync_ack', frame: packet.frame,
                hash: this.lastLocalHash, ok: false
            });
            this.setError('Authoritative state restore/hash verification failed.');
            return;
        }
        this.stats.successfulStateRestores++;
        this.currentFrame = packet.frame;
        this.discardBefore(packet.frame);
        this.pendingClientRestore = true;
        this.sendJson({
            type: 'state_sync_ack',
            frame: packet.frame,
            hash: packet.hash,
            ok: true
        });
        this.updatePanel();
    }

    discardBefore(frame) {
        for (const key of this.inputs.keys())
            if (key < frame) this.inputs.delete(key);
        for (const key of this.localSentFrames)
            if (key < frame) this.localSentFrames.delete(key);
        this.pruneMap(this.localHashes, frame);
        this.pruneMap(this.remoteHashes, frame);
    }

    pruneMap(map, minimumFrame) {
        for (const key of map.keys())
            if (key < minimumFrame) map.delete(key);
    }

    corruptClientRdram() {
        if (this.role !== 'client' || this.state !== 'running') {
            this.setError('RDRAM corruption is available only on a running client.');
            return;
        }
        if (Module._netplay_corrupt_rdram()) {
            this.lastLocalHash = this.readCurrentHash();
            console.warn('deliberately corrupted one client RDRAM byte');
            this.updatePanel();
        }
    }

    setState(state) {
        this.state = state;
        if (state !== 'running')
            this.waitingForInput = false;
        this.updatePanel(false, true);
    }

    setError(message) {
        console.error('netplay error:', message);
        this.state = 'error';
        const status = document.getElementById('netplayStatus');
        status.textContent = 'error: ' + message;
        this.updatePanel(true, true);
    }

    setText(id, value) {
        const element = document.getElementById(id);
        if (element)
            element.textContent = String(value);
    }

    updatePanel(preserveError, force) {
        const now = performance.now();
        if (!force && !preserveError && this.state === 'running' &&
            now - this.lastPanelUpdate < this.panelUpdateIntervalMs)
            return;
        this.lastPanelUpdate = now;
        if (!preserveError)
            this.setText('netplayStatus',
                this.state === 'running' && this.waitingForInput ?
                    'paused (waiting for input)' : this.state);
        this.setText('netplayPlayer', this.player || '-');
        this.setText('netplayFrame', this.currentFrame);
        this.setText('netplayDelayDisplay', this.inputDelay);
        this.setText('netplayLocalHash', this.lastLocalHash);
        this.setText('netplayRemoteHash', this.lastRemoteHash);
        this.setText('netplayDivergences', this.stats.hashMismatches);
        this.setText('netplayResyncs', this.stats.successfulResyncs);
        this.setText('netplayFramesExecuted', this.stats.framesExecuted);
        this.setText('netplayFramesStalled', this.stats.framesStalled);
        this.setText('netplayHashComparisons', this.stats.hashComparisons);
        this.setText('netplayHashMismatches', this.stats.hashMismatches);
        this.setText('netplaySyncBytes', this.stats.stateSyncBytesSent);
        this.setText('netplayRestoresOk', this.stats.successfulStateRestores);
        this.setText('netplayRestoresFailed', this.stats.failedStateRestores);
        const average = this.stats.waitSamples ?
            this.stats.waitTotalMs / this.stats.waitSamples : 0;
        this.setText('netplayWaitAverage', average.toFixed(1) + ' ms');
        this.setText('netplayWaitMaximum', this.stats.waitMaxMs.toFixed(1) + ' ms');
        document.getElementById('netplayCorruptRdram').disabled =
            this.role !== 'client' || this.state !== 'running';
    }
}

window.N64Netplay = N64Netplay;
