'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');

const CONTROL_TYPES = new Set([
    'hello',
    'peer_ready',
    'input',
    'state_hash',
    'desync',
    'state_sync_ack',
    'pause',
    'resume',
    'error'
]);

function sendJson(socket, message) {
    if (socket && socket.readyState === 1)
        socket.send(JSON.stringify(message));
}

function createNetplayRelay(options = {}) {
    const port = options.port === undefined ? 5500 : options.port;
    const host = options.host || '0.0.0.0';
    const path = options.path || '/netplay';
    const rooms = new Map();
    const peers = new WeakMap();
    let nextRoomId = 1;

    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ service: 'n64wasm-netplay-relay', rooms: rooms.size }));
    });

    const websocketServer = new WebSocketServer({
        server: server,
        path: path,
        maxPayload: 32 * 1024 * 1024,
        perMessageDeflate: false
    });

    function peerFor(meta) {
        if (!meta || !meta.room)
            return null;
        const room = rooms.get(meta.room);
        if (!room)
            return null;
        return meta.role === 'host' ? room.client : room.host;
    }

    function reject(socket, message) {
        sendJson(socket, { type: 'error', message: message });
    }

    function joinRoom(socket, message) {
        if (message.protocol !== 1) {
            reject(socket, 'Unsupported netplay protocol version.');
            return;
        }
        if (peers.get(socket).room) {
            reject(socket, 'This socket already joined a room.');
            return;
        }

        if (message.create) {
            const roomId = nextRoomId++;
            rooms.set(roomId, { host: socket, client: null });
            peers.set(socket, { room: roomId, role: 'host', player: 1 });
            sendJson(socket, {
                type: 'room_join', room: roomId, role: 'host', player: 1
            });
            return;
        }

        const roomId = message.room;
        if (!Number.isSafeInteger(roomId) || roomId < 1) {
            reject(socket, 'Room ID must be a positive integer.');
            return;
        }
        const room = rooms.get(roomId);
        if (!room || !room.host || room.host.readyState !== 1) {
            reject(socket, 'Room does not exist.');
            return;
        }
        if (room.client && room.client.readyState === 1) {
            reject(socket, 'Room is full.');
            return;
        }

        room.client = socket;
        peers.set(socket, { room: roomId, role: 'client', player: 2 });
        sendJson(socket, {
            type: 'room_join', room: roomId, role: 'client', player: 2
        });
        sendJson(room.host, { type: 'peer_ready', phase: 'transport' });
        sendJson(room.client, { type: 'peer_ready', phase: 'transport' });
    }

    function forwardJson(socket, message) {
        const meta = peers.get(socket);
        const other = peerFor(meta);
        if (!other || other.readyState !== 1) {
            reject(socket, 'Waiting for the other peer.');
            return;
        }
        if (message.type === 'input' && message.player !== meta.player) {
            reject(socket, 'Input player does not match the assigned player.');
            return;
        }
        other.send(JSON.stringify(message));
    }

    websocketServer.on('connection', (socket) => {
        peers.set(socket, { room: null, role: null, player: 0 });

        socket.on('message', (data, isBinary) => {
            const meta = peers.get(socket);
            if (isBinary) {
                const other = peerFor(meta);
                if (!other || other.readyState !== 1) {
                    reject(socket, 'Cannot forward state data without another peer.');
                    return;
                }
                other.send(data, { binary: true });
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

            if (message.type === 'room_join') {
                joinRoom(socket, message);
                return;
            }
            if (!CONTROL_TYPES.has(message.type)) {
                reject(socket, 'Unknown message type.');
                return;
            }
            forwardJson(socket, message);
        });

        socket.on('close', () => {
            const meta = peers.get(socket);
            if (!meta || !meta.room)
                return;
            const other = peerFor(meta);
            if (other && other.readyState === 1) {
                sendJson(other, { type: 'pause', reason: 'peer_disconnected' });
                sendJson(other, { type: 'error', message: 'Peer disconnected.' });
                peers.set(other, { room: null, role: null, player: 0 });
            }
            rooms.delete(meta.room);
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
    const relay = createNetplayRelay({ port: port });
    relay.ready.then(() => {
        console.log('n64wasm netplay relay listening on ws://0.0.0.0:' +
            port + '/netplay');
    }).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { createNetplayRelay };
