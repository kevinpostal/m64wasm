'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const WebSocket = require('ws');
const { createNetplayRelay } = require('./netplay-relay');

function messages(socket) {
    const queue = [];
    const waiters = [];
    socket.on('message', (data, binary) => {
        const value = binary ? Buffer.from(data) : JSON.parse(data.toString('utf8'));
        if (waiters.length)
            waiters.shift()(value);
        else
            queue.push(value);
    });
    return () => queue.length ? Promise.resolve(queue.shift()) :
        new Promise((resolve) => waiters.push(resolve));
}

function open(url) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        socket.once('open', () => resolve(socket));
        socket.once('error', reject);
    });
}

test('assigns monotonic room IDs and forwards JSON, binary state, and disconnects', async () => {
    const relay = createNetplayRelay({ host: '127.0.0.1', port: 0 });
    const address = await relay.ready;
    const url = 'ws://127.0.0.1:' + address.port + '/netplay';
    const host = await open(url);
    const client = await open(url);
    const hostMessage = messages(host);
    const clientMessage = messages(client);

    host.send(JSON.stringify({
        type: 'room_join', create: true, protocol: 1
    }));
    assert.deepEqual(await hostMessage(), {
        type: 'room_join', room: 1, role: 'host', player: 1
    });

    client.send(JSON.stringify({
        type: 'room_join', room: 1, create: false, protocol: 1
    }));
    assert.deepEqual(await clientMessage(), {
        type: 'room_join', room: 1, role: 'client', player: 2
    });
    assert.deepEqual(await hostMessage(), { type: 'peer_ready', phase: 'transport' });
    assert.deepEqual(await clientMessage(), { type: 'peer_ready', phase: 'transport' });

    client.send(JSON.stringify({
        type: 'input', frame: 6, player: 2,
        buttons: 0x8000, stick_x: 12, stick_y: -30
    }));
    assert.deepEqual(await hostMessage(), {
        type: 'input', frame: 6, player: 2,
        buttons: 0x8000, stick_x: 12, stick_y: -30
    });

    const statePacket = Buffer.from([0x4e, 0x36, 0x34, 0x53, 1, 2, 3, 4]);
    host.send(statePacket);
    assert.deepEqual(await clientMessage(), statePacket);

    client.close();
    assert.deepEqual(await hostMessage(), {
        type: 'pause', reason: 'peer_disconnected'
    });
    assert.deepEqual(await hostMessage(), {
        type: 'error', message: 'Peer disconnected.'
    });

    host.close();
    const secondHost = await open(url);
    const secondHostMessage = messages(secondHost);
    secondHost.send(JSON.stringify({
        type: 'room_join', create: true, protocol: 1
    }));
    assert.deepEqual(await secondHostMessage(), {
        type: 'room_join', room: 2, role: 'host', player: 1
    });
    secondHost.close();
    await relay.close();
});
