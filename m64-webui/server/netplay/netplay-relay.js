'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PROTOCOL_VERSION = 7;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 4;
const ROM_HASH_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_TYPES = new Set([
    'hello',
    'peer_ready',
    'input',
    'state_hash',
    'checkpoint_digest',
    'checkpoint_confirm',
    'checkpoint_ready',
    'quality_report',
    'desync',
    'state_sync_ack',
    'state_transfer_start',
    'pause',
    'resume',
    'rom_ready',
    'room_restart',
    'error'
]);
const HOST_ONLY_TYPES = new Set([
    'checkpoint_confirm',
    'desync',
    'pause',
    'resume',
    'room_restart'
]);
const STALE_LOBBY_TYPES = new Set([
    'hello',
    'peer_ready',
    'input',
    'state_hash',
    'checkpoint_digest',
    'checkpoint_confirm',
    'checkpoint_ready',
    'desync',
    'state_sync_ack',
    'state_transfer_start',
    'pause',
    'resume'
]);

function sendJson(socket, message) {
    if (socket && socket.readyState === 1)
        socket.send(JSON.stringify(message));
}

function createNetplayRelay(options = {}) {
    const port = options.port === undefined ? 5500 : options.port;
    const host = options.host || '0.0.0.0';
    const path = options.path || '/netplay';
    const romCacheEnabled = options.romCacheEnabled === true;
    const maxRomBytes = options.maxRomBytes || 64 * 1024 * 1024;
    const maxRomCacheBytes =
        options.maxRomCacheBytes || 256 * 1024 * 1024;
    const romCacheTtlMs = options.romCacheTtlMs || 30 * 60 * 1000;
    const emptyRoomTtlMs = options.emptyRoomTtlMs || 10 * 60 * 1000;
    const romPathPrefix = path.replace(/\/$/, '') + '/roms/';
    const rooms = new Map();
    const romCache = new Map();
    const peers = new WeakMap();
    let nextRoomId = 1;
    let nextJoinRequestId = 1;
    let romCacheBytes = 0;

    function connectedPlayers(room) {
        return Array.from(room.players.entries())
            .filter((entry) => entry[1] && entry[1].readyState === 1)
            .map((entry) => entry[0])
            .sort((left, right) => left - right);
    }

    function roomSummary(roomId, room) {
        expireRomCache();
        const players = connectedPlayers(room);
        return {
            room: roomId,
            room_name: room.name,
            hidden: room.hidden,
            game_name: room.gameName,
            rom_hash: room.romHash,
            rom_available: romCache.has(room.romHash),
            players: players.length,
            player_slots: players,
            player_list: players.map((player) => ({
                player: player,
                name: room.playerNames.get(player) || 'Player_' + player
            })),
            max_players: room.maxPlayers,
            input_delay: room.inputDelay,
            wait_for_full: room.waitForFull,
            approval_required: room.approvalRequired,
            status: room.state
        };
    }

    function expireEmptyRooms() {
        const now = Date.now();
        for (const [roomId, room] of rooms) {
            if (room.emptySince &&
                now - room.emptySince > emptyRoomTtlMs)
                rooms.delete(roomId);
        }
    }

    function expireRomCache() {
        const now = Date.now();
        for (const [hash, entry] of romCache) {
            if (now - entry.lastAccess > romCacheTtlMs) {
                romCache.delete(hash);
                romCacheBytes -= entry.bytes.length;
            }
        }
    }

    function roomUsesRom(hash) {
        for (const room of rooms.values()) {
            if (room.romHash === hash)
                return true;
        }
        return false;
    }

    function cacheRom(hash, bytes) {
        expireRomCache();
        const existing = romCache.get(hash);
        if (existing) {
            existing.lastAccess = Date.now();
            return true;
        }
        while (romCacheBytes + bytes.length > maxRomCacheBytes &&
            romCache.size) {
            let oldestHash = null;
            let oldestTime = Infinity;
            for (const [candidateHash, entry] of romCache) {
                if (entry.lastAccess < oldestTime) {
                    oldestHash = candidateHash;
                    oldestTime = entry.lastAccess;
                }
            }
            const removed = romCache.get(oldestHash);
            romCache.delete(oldestHash);
            romCacheBytes -= removed.bytes.length;
        }
        if (romCacheBytes + bytes.length > maxRomCacheBytes)
            return false;
        romCache.set(hash, { bytes: bytes, lastAccess: Date.now() });
        romCacheBytes += bytes.length;
        return true;
    }

    function corsHeaders(extra = {}) {
        return Object.assign({
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, HEAD, PUT, OPTIONS',
            'access-control-allow-headers': 'content-type',
            'access-control-max-age': '86400',
            'x-content-type-options': 'nosniff'
        }, extra);
    }

    function sendHttpJson(response, status, value) {
        response.writeHead(status, corsHeaders({
            'content-type': 'application/json'
        }));
        response.end(JSON.stringify(value));
    }

    function handleRomRequest(request, response, hash) {
        if (request.method === 'OPTIONS') {
            response.writeHead(204, corsHeaders());
            response.end();
            return;
        }
        if (!romCacheEnabled) {
            sendHttpJson(response, 403, {
                error: 'Temporary ROM sharing is disabled on this relay.'
            });
            return;
        }
        if (!ROM_HASH_PATTERN.test(hash)) {
            sendHttpJson(response, 400, {
                error: 'ROM URL must contain a lowercase SHA-256 hash.'
            });
            return;
        }
        if (request.method === 'GET' || request.method === 'HEAD') {
            expireEmptyRooms();
            expireRomCache();
            const entry = romCache.get(hash);
            // Cached ROMs are downloadable only while an active room
            // references the content hash.
            if (!entry || !roomUsesRom(hash)) {
                sendHttpJson(response, 404, {
                    error: 'This ROM is not available from an active room.'
                });
                return;
            }
            entry.lastAccess = Date.now();
            response.writeHead(200, corsHeaders({
                'content-type': 'application/octet-stream',
                'content-length': String(entry.bytes.length),
                'cache-control': 'private, no-store'
            }));
            response.end(request.method === 'HEAD' ? undefined : entry.bytes);
            return;
        }
        if (request.method !== 'PUT') {
            sendHttpJson(response, 405, { error: 'Method not allowed.' });
            return;
        }

        const chunks = [];
        let length = 0;
        let tooLarge = false;
        request.on('data', (chunk) => {
            if (tooLarge)
                return;
            length += chunk.length;
            if (length > maxRomBytes) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => {
            if (tooLarge) {
                sendHttpJson(response, 413, {
                    error: 'ROM exceeds this relay\'s upload limit.'
                });
                return;
            }
            const bytes = Buffer.concat(chunks);
            if (!bytes.length) {
                sendHttpJson(response, 400, { error: 'ROM body is empty.' });
                return;
            }
            const actualHash =
                crypto.createHash('sha256').update(bytes).digest('hex');
            if (actualHash !== hash) {
                sendHttpJson(response, 422, {
                    error: 'ROM contents do not match the URL hash.'
                });
                return;
            }
            if (!cacheRom(hash, bytes)) {
                sendHttpJson(response, 507, {
                    error: 'The temporary ROM cache is full.'
                });
                return;
            }
            sendHttpJson(response, 201, {
                cached: true,
                hash: hash,
                bytes: bytes.length,
                expires_in_seconds: Math.floor(romCacheTtlMs / 1000)
            });
        });
        request.on('error', () => {
            if (!response.headersSent)
                sendHttpJson(response, 400, { error: 'ROM upload failed.' });
        });
    }

    const server = http.createServer((request, response) => {
        const requestPath = new URL(
            request.url, 'http://relay.invalid').pathname;
        if (requestPath.startsWith(romPathPrefix)) {
            handleRomRequest(
                request, response, requestPath.slice(romPathPrefix.length));
            return;
        }
        expireEmptyRooms();
        const available = [];
        for (const [roomId, room] of rooms) {
            if (connectedPlayers(room).length && nextPlayerSlot(room))
                available.push(roomSummary(roomId, room));
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
            service: 'n64wasm-netplay-relay',
            protocol: PROTOCOL_VERSION,
            rom_cache_enabled: romCacheEnabled,
            rooms: rooms.size,
            available_rooms: available
        }));
    });

    const websocketServer = new WebSocketServer({
        server: server,
        path: path,
        maxPayload: 32 * 1024 * 1024,
        perMessageDeflate: false
    });

    function reject(socket, message) {
        sendJson(socket, { type: 'error', message: message });
    }

    function validMatchKey(matchKey) {
        return typeof matchKey === 'string' &&
            matchKey.length >= 1 && matchKey.length <= 4096;
    }

    function readPath(value, pathParts) {
        let current = value;
        for (const part of pathParts) {
            if (!current || typeof current !== 'object')
                return undefined;
            current = current[part];
        }
        return current;
    }

    function formatCompatibilityValue(value) {
        const text = value === undefined ? 'missing' : JSON.stringify(value);
        return text.length > 100 ? text.slice(0, 97) + '...' : text;
    }

    function matchKeyError(roomKey, joiningKey) {
        try {
            const room = JSON.parse(roomKey);
            const joining = JSON.parse(joiningKey);
            const fields = [
                ['netplay protocol', ['protocol']],
                ['ROM SHA-256', ['rom_hash']],
                ['emulator build', ['build_id']],
                ['CPU core', ['config', 'core']],
                ['graphics plugin', ['config', 'gfx_plugin']],
                ['active cheats', ['config', 'cheats']],
                ['input delay', ['config', 'input_delay']],
                ['Expansion Pak setting', ['expansion_pak']],
                ['RDRAM size', ['rdram_size']]
            ];
            const differences = fields.filter((field) =>
                JSON.stringify(readPath(room, field[1])) !==
                JSON.stringify(readPath(joining, field[1])));
            if (!differences.length)
                return 'Room compatibility key differs.';
            return differences.map((field) =>
                field[0] + ' (room ' +
                formatCompatibilityValue(readPath(room, field[1])) +
                ', this device ' +
                formatCompatibilityValue(readPath(joining, field[1])) + ')')
                .join('; ');
        } catch (error) {
            return 'Room compatibility key differs.';
        }
    }

    function validGameName(gameName) {
        return typeof gameName === 'string' &&
            gameName.trim().length >= 1 && gameName.trim().length <= 120;
    }

    function validRoomName(name) {
        return typeof name === 'string' &&
            name.length <= 32 &&
            /^[A-Za-z0-9_]+(?:[A-Za-z0-9_ ]*[A-Za-z0-9_])?$/.test(name);
    }

    function validPlayerName(name) {
        return typeof name === 'string' && name.length <= 24 &&
            /^[A-Za-z0-9_ -]{1,24}$/.test(name.trim());
    }

    function playerName(message, player) {
        return validPlayerName(message.player_name) ?
            message.player_name.trim() : 'Player_' + player;
    }

    function validMaxPlayers(maxPlayers) {
        return Number.isInteger(maxPlayers) &&
            maxPlayers >= MIN_PLAYERS && maxPlayers <= MAX_PLAYERS;
    }

    function validInputDelay(inputDelay) {
        return Number.isInteger(inputDelay) &&
            inputDelay >= 0 && inputDelay <= 30;
    }

    function validRomHash(romHash) {
        return typeof romHash === 'string' &&
            ROM_HASH_PATTERN.test(romHash);
    }

    function forEachParticipant(room, callback, exceptSocket) {
        for (const socket of room.players.values()) {
            if (socket !== exceptSocket && socket.readyState === 1)
                callback(socket);
        }
    }

    function broadcastJson(room, message, exceptSocket) {
        forEachParticipant(
            room, (socket) => sendJson(socket, message), exceptSocket);
    }

    function sendToPlayer(room, player, message) {
        sendJson(room.players.get(player), message);
    }

    function publishRoomUpdate(roomId, room) {
        broadcastJson(room, Object.assign(
            { type: 'room_update' }, roomSummary(roomId, room)));
    }

    function createRoom(socket, message) {
        const roomId = nextRoomId++;
        const maxPlayers = validMaxPlayers(message.max_players) ?
            message.max_players : MAX_PLAYERS;
        const room = {
            players: new Map([[1, socket]]),
            playerNames: new Map([[1, playerName(message, 1)]]),
            matchKey: message.match_key,
            name: validRoomName(message.room_name) ?
                message.room_name : 'Room_' + roomId,
            hidden: message.hidden === true,
            gameName: message.game_name.trim(),
            romHash: message.rom_hash,
            maxPlayers: maxPlayers,
            inputDelay: message.input_delay,
            waitForFull: message.wait_for_full === true,
            approvalRequired: message.approval_required === true,
            pendingJoins: new Map(),
            emptySince: null,
            state: 'lobby'
        };
        rooms.set(roomId, room);
        peers.set(socket, { room: roomId, role: 'host', player: 1 });
        sendJson(socket, Object.assign({
            type: 'room_join',
            role: 'host',
            player: 1
        }, roomSummary(roomId, room)));
        publishRoomUpdate(roomId, room);
        return room;
    }

    function nextPlayerSlot(room) {
        for (let player = 2; player <= room.maxPlayers; player++) {
            const socket = room.players.get(player);
            if (!socket || socket.readyState !== 1)
                return player;
        }
        return 0;
    }

    function startRoom(roomId, room) {
        if (room.state !== 'lobby')
            return false;
        const players = connectedPlayers(room);
        if (players.length < MIN_PLAYERS ||
            (room.waitForFull && players.length < room.maxPlayers))
            return false;
        room.state = 'running';
        broadcastJson(room, Object.assign({
            type: 'room_started'
        }, roomSummary(roomId, room)));
        return true;
    }

    function addClient(socket, roomId, room, message) {
        const player = nextPlayerSlot(room);
        if (!player) {
            reject(socket, 'Room is full.');
            return;
        }
        if (room.state === 'running') {
            room.state = 'lobby';
            broadcastJson(room, { type: 'pause', reason: 'player_joining' });
        }
        room.players.set(player, socket);
        room.playerNames.set(player, playerName(message, player));
        peers.set(socket, { room: roomId, role: 'client', player: player });
        sendJson(socket, Object.assign({
            type: 'room_join',
            role: 'client',
            player: player
        }, roomSummary(roomId, room)));
        publishRoomUpdate(roomId, room);
        startRoom(roomId, room);
    }

    function requestJoin(socket, roomId, room, message) {
        if (!room.approvalRequired) {
            addClient(socket, roomId, room, message);
            return;
        }
        for (const pending of room.pendingJoins.values()) {
            if (pending.socket === socket) {
                reject(socket, 'A join request is already pending.');
                return;
            }
        }
        const requestId = nextJoinRequestId++;
        room.pendingJoins.set(requestId, { socket: socket, message: message });
        sendJson(socket, Object.assign({
            type: 'join_pending',
            request_id: requestId
        }, roomSummary(roomId, room)));
        sendToPlayer(room, 1, {
            type: 'join_request',
            request_id: requestId,
            room: roomId,
            player_name: playerName(message, connectedPlayers(room).length + 1)
        });
    }

    function decideJoin(socket, message) {
        const [meta, room] = roomForSocket(socket);
        if (!room || meta.player !== 1) {
            reject(socket, 'Only the host may approve players.');
            return;
        }
        if (!Number.isSafeInteger(message.request_id) ||
            typeof message.approved !== 'boolean') {
            reject(socket, 'Join decision is invalid.');
            return;
        }
        const pending = room.pendingJoins.get(message.request_id);
        if (!pending) {
            reject(socket, 'That join request is no longer pending.');
            return;
        }
        room.pendingJoins.delete(message.request_id);
        sendJson(socket, {
            type: 'join_resolved',
            request_id: message.request_id,
            approved: message.approved
        });
        if (!message.approved) {
            sendJson(pending.socket, {
                type: 'join_resolved',
                request_id: message.request_id,
                approved: false,
                message: 'The host declined your join request.'
            });
            reject(pending.socket, 'The host declined your join request.');
            return;
        }
        if (pending.socket.readyState !== 1)
            return;
        if (!nextPlayerSlot(room)) {
            reject(pending.socket, 'Room is full.');
            return;
        }
        addClient(pending.socket, meta.room, room, pending.message);
    }

    function addHost(socket, roomId, room, message) {
        room.emptySince = null;
        room.players.set(1, socket);
        room.playerNames.set(1, playerName(message, 1));
        peers.set(socket, { room: roomId, role: 'host', player: 1 });
        sendJson(socket, Object.assign({
            type: 'room_join',
            role: 'host',
            player: 1
        }, roomSummary(roomId, room)));
        publishRoomUpdate(roomId, room);
    }

    function availableRoom(matchKey, maxPlayers) {
        expireEmptyRooms();
        for (const [roomId, room] of rooms) {
            if (room.matchKey === matchKey &&
                room.maxPlayers === maxPlayers &&
                nextPlayerSlot(room))
                return [roomId, room];
        }
        return null;
    }

    function validateCreation(socket, message) {
        if (!validMatchKey(message.match_key)) {
            reject(socket, 'Creating a room requires a valid compatibility key.');
            return false;
        }
        if (!validGameName(message.game_name)) {
            reject(socket, 'Creating a room requires a game name.');
            return false;
        }
        if (message.max_players !== undefined &&
            !validMaxPlayers(message.max_players)) {
            reject(socket, 'Room size must be between 2 and 4 players.');
            return false;
        }
        if (!validInputDelay(message.input_delay)) {
            reject(socket, 'Input delay must be an integer from 0 to 30.');
            return false;
        }
        if (!validRomHash(message.rom_hash)) {
            reject(socket,
                'Creating a room requires a valid ROM SHA-256 hash.');
            return false;
        }
        if (message.room_name !== undefined &&
            !validRoomName(message.room_name)) {
            reject(socket,
                'Room names may contain letters, numbers, spaces, and underscores.');
            return false;
        }
        if (message.hidden !== undefined &&
            typeof message.hidden !== 'boolean') {
            reject(socket, 'Hidden-room setting is invalid.');
            return false;
        }
        if (message.wait_for_full !== undefined &&
            typeof message.wait_for_full !== 'boolean') {
            reject(socket, 'Wait-for-full setting is invalid.');
            return false;
        }
        if (message.approval_required !== undefined &&
            typeof message.approval_required !== 'boolean') {
            reject(socket, 'Join-approval setting is invalid.');
            return false;
        }
        return true;
    }

    function listRooms(socket, message) {
        if (message.protocol !== PROTOCOL_VERSION) {
            reject(socket,
                'Unsupported netplay protocol version. Refresh the page so ' +
                'the browser and relay use the same release.');
            return;
        }
        const hasMatchKey = validMatchKey(message.match_key);
        expireEmptyRooms();
        const available = [];
        for (const [roomId, room] of rooms) {
            if (room.hidden || !connectedPlayers(room).length ||
                !nextPlayerSlot(room))
                continue;
            const summary = roomSummary(roomId, room);
            summary.match_key = room.matchKey;
            if (hasMatchKey)
                summary.compatible = room.matchKey === message.match_key;
            available.push(summary);
        }
        sendJson(socket, { type: 'room_list', rooms: available });
    }

    function roomInfo(socket, message) {
        expireEmptyRooms();
        if (message.protocol !== PROTOCOL_VERSION) {
            reject(socket, 'Unsupported netplay protocol version.');
            return;
        }
        if (!Number.isSafeInteger(message.room) || message.room < 1) {
            reject(socket, 'Room ID must be a positive integer.');
            return;
        }
        const room = rooms.get(message.room);
        if (!room) {
            reject(socket, 'Room does not exist.');
            return;
        }
        if (!nextPlayerSlot(room)) {
            reject(socket, 'That room is not accepting players.');
            return;
        }
        const summary = roomSummary(message.room, room);
        summary.match_key = room.matchKey;
        sendJson(socket, Object.assign({ type: 'room_info' }, summary));
    }

    function updateRoomSettings(socket, message) {
        const [meta, room] = roomForSocket(socket);
        if (!room) {
            reject(socket, 'Join a room first.');
            return;
        }
        if (meta.player !== 1) {
            reject(socket, 'Only the host may change room settings.');
            return;
        }
        if (!validRoomName(message.room_name)) {
            reject(socket,
                'Room names may contain letters, numbers, spaces, and underscores.');
            return;
        }
        if (typeof message.hidden !== 'boolean') {
            reject(socket, 'Hidden-room setting is invalid.');
            return;
        }
        const waitForFull = message.wait_for_full === undefined ?
            room.waitForFull : message.wait_for_full;
        const approvalRequired = message.approval_required === undefined ?
            room.approvalRequired : message.approval_required;
        if (typeof waitForFull !== 'boolean' ||
            typeof approvalRequired !== 'boolean') {
            reject(socket, 'Room policy setting is invalid.');
            return;
        }
        const maxPlayers = message.max_players === undefined ?
            room.maxPlayers : message.max_players;
        if (!validMaxPlayers(maxPlayers) ||
            maxPlayers < Math.max(...connectedPlayers(room))) {
            reject(socket,
                'Room size cannot exclude a connected player slot.');
            return;
        }
        const wasRunning = room.state === 'running';
        room.name = message.room_name;
        room.hidden = message.hidden;
        room.maxPlayers = maxPlayers;
        room.waitForFull = waitForFull;
        room.approvalRequired = approvalRequired;
        if (wasRunning && room.waitForFull &&
            connectedPlayers(room).length < room.maxPlayers) {
            room.state = 'lobby';
            broadcastJson(room,
                { type: 'pause', reason: 'waiting_for_room' });
        }
        publishRoomUpdate(meta.room, room);
        startRoom(meta.room, room);
    }

    function updatePlayerSettings(socket, message) {
        const [meta, room] = roomForSocket(socket);
        if (!room) {
            reject(socket, 'Join a room first.');
            return;
        }
        if (!validPlayerName(message.player_name)) {
            reject(socket, 'Player name is invalid.');
            return;
        }
        room.playerNames.set(meta.player, message.player_name.trim());
        publishRoomUpdate(meta.room, room);
    }

    function movePlayer(socket, message) {
        const [meta, room] = roomForSocket(socket);
        if (!room || meta.player !== 1) {
            reject(socket, 'Only the host may move players.');
            return;
        }
        const player = message.player;
        const target = message.target;
        if (!Number.isInteger(player) || !Number.isInteger(target) ||
            player < 1 || player > room.maxPlayers ||
            target < 1 || target > room.maxPlayers || player === target) {
            reject(socket, 'Player slot move is invalid.');
            return;
        }
        const sourceSocket = room.players.get(player);
        const targetSocket = room.players.get(target);
        if (!sourceSocket ||
            ((player === 1 || target === 1) && !targetSocket)) {
            reject(socket,
                'Player 1 can only be swapped with another connected player.');
            return;
        }
        const sourceName = room.playerNames.get(player) ||
            'Player_' + player;
        const targetName = targetSocket ?
            room.playerNames.get(target) || 'Player_' + target : '';
        const wasRunning = room.state === 'running';
        if (wasRunning) {
            room.state = 'lobby';
            broadcastJson(room, { type: 'pause', reason: 'players_moved' });
        }
        room.players.delete(player);
        room.players.delete(target);
        room.playerNames.delete(player);
        room.playerNames.delete(target);
        room.players.set(target, sourceSocket);
        room.playerNames.set(target, sourceName);
        peers.set(sourceSocket, {
            room: meta.room,
            role: target === 1 ? 'host' : 'client',
            player: target
        });
        if (targetSocket) {
            room.players.set(player, targetSocket);
            room.playerNames.set(player, targetName);
            peers.set(targetSocket, {
                room: meta.room,
                role: player === 1 ? 'host' : 'client',
                player: player
            });
        }
        for (const [assignedPlayer, participant] of room.players) {
            sendJson(participant, {
                type: 'player_assignment',
                room: meta.room,
                player: assignedPlayer,
                role: assignedPlayer === 1 ? 'host' : 'client'
            });
        }
        publishRoomUpdate(meta.room, room);
        for (const [requestId, pending] of room.pendingJoins) {
            sendToPlayer(room, 1, {
                type: 'join_request',
                request_id: requestId,
                room: meta.room,
                player_name: playerName(
                    pending.message, connectedPlayers(room).length + 1)
            });
        }
        startRoom(meta.room, room);
    }

    function changeRoomRom(socket, message) {
        const [meta, room] = roomForSocket(socket);
        if (!room) {
            reject(socket, 'Join a room first.');
            return;
        }
        if (meta.player !== 1) {
            reject(socket, 'Only the host may change the ROM.');
            return;
        }
        if (!validGameName(message.game_name) ||
            typeof message.file_name !== 'string' ||
            !message.file_name.length || message.file_name.length > 180 ||
            !validRomHash(message.rom_hash) ||
            !validMatchKey(message.match_key)) {
            reject(socket, 'New ROM metadata is invalid.');
            return;
        }
        room.gameName = message.game_name.trim();
        room.romHash = message.rom_hash;
        room.matchKey = message.match_key;
        broadcastJson(room, Object.assign({
            type: 'rom_change',
            file_name: message.file_name
        }, roomSummary(meta.room, room)));
    }

    function joinRoom(socket, message) {
        expireEmptyRooms();
        if (message.protocol !== PROTOCOL_VERSION) {
            reject(socket,
                'Unsupported netplay protocol version. Refresh the page so ' +
                'the browser and relay use the same release.');
            return;
        }
        if (message.player_name !== undefined &&
            !validPlayerName(message.player_name)) {
            reject(socket, 'Player name is invalid.');
            return;
        }
        if (peers.get(socket).room) {
            reject(socket, 'This socket already joined a room.');
            return;
        }

        if (message.matchmake) {
            if (!validateCreation(socket, message))
                return;
            const maxPlayers = validMaxPlayers(message.max_players) ?
                message.max_players : MAX_PLAYERS;
            const available = availableRoom(
                message.match_key, maxPlayers);
            if (available) {
                if (connectedPlayers(available[1]).length)
                    requestJoin(socket, available[0], available[1], message);
                else
                    addHost(socket, available[0], available[1], message);
            }
            else
                createRoom(socket, message);
            return;
        }

        if (message.create) {
            if (validateCreation(socket, message))
                createRoom(socket, message);
            return;
        }

        const roomId = message.room;
        if (!Number.isSafeInteger(roomId) || roomId < 1) {
            reject(socket, 'Room ID must be a positive integer.');
            return;
        }
        const room = rooms.get(roomId);
        if (!room) {
            reject(socket, 'Room does not exist.');
            return;
        }
        if (room.matchKey !== message.match_key) {
            reject(socket,
                'Room compatibility does not match: ' +
                matchKeyError(room.matchKey, message.match_key));
            return;
        }
        if (connectedPlayers(room).length)
            requestJoin(socket, roomId, room, message);
        else
            addHost(socket, roomId, room, message);
    }

    function roomForSocket(socket) {
        const meta = peers.get(socket);
        if (!meta.room)
            return [meta, null];
        // A CLOSING socket's slot can be reassigned before its close event.
        // Its old metadata must not authorize messages or remove the new owner.
        const room = rooms.get(meta.room);
        return [meta, room && room.players.get(meta.player) === socket ? room : null];
    }

    function forwardJson(socket, message) {
        const [meta, room] = roomForSocket(socket);
        const allowedInLobby = message.type === 'quality_report' ||
            message.type === 'rom_ready' || message.type === 'room_restart';
        if (!room) {
            reject(socket, 'The room has not started.');
            return;
        }
        if (room.state !== 'running' && !allowedInLobby) {
            // A browser may have already queued one final input/hash packet
            // when another player disconnects and the room returns to its
            // lobby. Those timeline packets are obsolete, not a room error.
            if (STALE_LOBBY_TYPES.has(message.type))
                return;
            reject(socket, 'The room has not started.');
            return;
        }
        if (HOST_ONLY_TYPES.has(message.type) && meta.player !== 1) {
            reject(socket, 'Only the host may send ' + message.type + '.');
            return;
        }
        if (message.type === 'state_sync_ack' && meta.player === 1) {
            reject(socket, 'The host cannot acknowledge its own state sync.');
            return;
        }
        if ((message.type === 'checkpoint_ready' ||
             message.type === 'checkpoint_digest') &&
            meta.player === 1) {
            reject(socket,
                'The host cannot acknowledge its own checkpoint.');
            return;
        }
        if (message.type === 'quality_report' &&
            (!Number.isFinite(message.rtt_ms) ||
             !Number.isFinite(message.jitter_ms) ||
             message.rtt_ms < 0 || message.rtt_ms > 60000 ||
             message.jitter_ms < 0 || message.jitter_ms > 60000)) {
            reject(socket, 'Connection quality report is invalid.');
            return;
        }
        if (message.type === 'input' &&
            message.player !== undefined && message.player !== meta.player) {
            reject(socket, 'Input player does not match the assigned player.');
            return;
        }
        const forwarded = Object.assign({}, message, { player: meta.player });
        // Only the host consumes guest samples in a host-paced match.
        // Untagged lockstep inputs still go to every other player.
        if (meta.player !== 1 &&
            ((message.type === 'input' && message.input_epoch !== undefined) ||
             message.type === 'state_hash' ||
             message.type === 'state_sync_ack' ||
             message.type === 'checkpoint_digest' ||
             message.type === 'checkpoint_ready' ||
             message.type === 'rom_ready')) {
            sendToPlayer(room, 1, forwarded);
            return;
        }
        broadcastJson(room, forwarded, socket);
    }

    websocketServer.on('connection', (socket) => {
        peers.set(socket, { room: null, role: null, player: 0 });

        socket.on('message', (data, isBinary) => {
            if (isBinary) {
                const [meta, room] = roomForSocket(socket);
                if (!room || room.state !== 'running') {
                    reject(socket,
                        'Cannot forward state data before the match starts.');
                    return;
                }
                if (meta.player !== 1) {
                    reject(socket,
                        'Only the host may send authoritative state data.');
                    return;
                }
                forEachParticipant(
                    room,
                    (participant) => participant.send(data, { binary: true }),
                    socket);
                return;
            }

            if (data.length > 64 * 1024) {
                reject(socket, 'JSON message is too large.');
                return;
            }

            let message;
            try {
                message = JSON.parse(data.toString('utf8'));
            } catch (error) {
                reject(socket, 'Malformed JSON message.');
                return;
            }

            if (message.type === 'room_list_request') {
                listRooms(socket, message);
                return;
            }
            if (message.type === 'room_info_request') {
                roomInfo(socket, message);
                return;
            }
            if (message.type === 'latency_ping') {
                if (!Number.isSafeInteger(message.id) ||
                    !Number.isFinite(message.sent_at)) {
                    reject(socket, 'Latency probe is invalid.');
                    return;
                }
                sendJson(socket, {
                    type: 'latency_pong',
                    id: message.id,
                    sent_at: message.sent_at
                });
                return;
            }
            if (message.type === 'room_join') {
                joinRoom(socket, message);
                return;
            }
            if (message.type === 'room_settings') {
                updateRoomSettings(socket, message);
                return;
            }
            if (message.type === 'player_settings') {
                updatePlayerSettings(socket, message);
                return;
            }
            if (message.type === 'player_move') {
                movePlayer(socket, message);
                return;
            }
            if (message.type === 'room_rom_change') {
                changeRoomRom(socket, message);
                return;
            }
            if (message.type === 'join_decision') {
                decideJoin(socket, message);
                return;
            }
            if (!CONTROL_TYPES.has(message.type)) {
                reject(socket, 'Unknown message type.');
                return;
            }
            forwardJson(socket, message);
        });

        socket.on('close', () => {
            const [meta, room] = roomForSocket(socket);
            if (!meta.room) {
                for (const room of rooms.values()) {
                    for (const [requestId, pending] of room.pendingJoins) {
                        if (pending.socket === socket)
                            room.pendingJoins.delete(requestId);
                    }
                }
                return;
            }
            if (!room)
                return;
            const wasRunning = room.state === 'running';
            room.state = 'lobby';
            room.players.delete(meta.player);
            room.playerNames.delete(meta.player);
            peers.set(socket, { room: null, role: null, player: 0 });
            if (wasRunning)
                broadcastJson(room,
                    { type: 'pause', reason: 'player_disconnected' });
            if (meta.player === 1) {
                const replacementPlayer = connectedPlayers(room)[0];
                if (replacementPlayer) {
                    const replacement = room.players.get(replacementPlayer);
                    room.players.delete(replacementPlayer);
                    room.players.set(1, replacement);
                    const replacementName =
                        room.playerNames.get(replacementPlayer) ||
                        'Player_' + replacementPlayer;
                    room.playerNames.delete(replacementPlayer);
                    room.playerNames.set(1, replacementName);
                    peers.set(replacement, {
                        room: meta.room,
                        role: 'host',
                        player: 1
                    });
                    sendJson(replacement, Object.assign({
                        type: 'room_join',
                        role: 'host',
                        player: 1
                    }, roomSummary(meta.room, room)));
                }
                if (!replacementPlayer)
                    room.emptySince = Date.now();
            }
            if (!connectedPlayers(room).length)
                room.emptySince = Date.now();
            publishRoomUpdate(meta.room, room);
            if (connectedPlayers(room).length) {
                for (const [requestId, pending] of room.pendingJoins) {
                    sendToPlayer(room, 1, {
                        type: 'join_request',
                        request_id: requestId,
                        room: meta.room,
                        player_name: playerName(
                            pending.message,
                            connectedPlayers(room).length + 1)
                    });
                }
                startRoom(meta.room, room);
            } else {
                for (const pending of room.pendingJoins.values())
                    reject(pending.socket, 'The room host disconnected.');
                room.pendingJoins.clear();
            }
        });
    });

    const ready = new Promise((resolve, rejectReady) => {
        server.once('error', rejectReady);
        server.listen(port, host, () => {
            server.removeListener('error', rejectReady);
            resolve(server.address());
        });
    });

    return {
        server: server,
        websocketServer: websocketServer,
        rooms: rooms,
        romCache: romCache,
        ready: ready,
        async close() {
            for (const client of websocketServer.clients)
                client.terminate();
            await new Promise((resolve) => websocketServer.close(resolve));
            await new Promise((resolve) => server.close(resolve));
        }
    };
}

if (require.main === module) {
    const port = Number(process.env.NETPLAY_PORT || 5500);
    const relay = createNetplayRelay({
        port: port,
        romCacheEnabled: process.env.NETPLAY_ROM_CACHE === '1',
        maxRomBytes:
            Number(process.env.NETPLAY_MAX_ROM_BYTES) || 64 * 1024 * 1024,
        maxRomCacheBytes:
            Number(process.env.NETPLAY_ROM_CACHE_BYTES) || 256 * 1024 * 1024,
        romCacheTtlMs:
            Number(process.env.NETPLAY_ROM_CACHE_TTL_MS) || 30 * 60 * 1000,
        emptyRoomTtlMs:
            Number(process.env.NETPLAY_EMPTY_ROOM_TTL_MS) || 10 * 60 * 1000
    });
    relay.ready.then(() => {
        console.log('n64wasm netplay relay listening on ws://0.0.0.0:' +
            port + '/netplay');
    }).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { createNetplayRelay };
