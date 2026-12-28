'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDOM, loadScript } = require('../../tools/coverage/web-loader.cjs');

function browser(t, constructors) {
    const page = createDOM();
    t.after(() => page.window.close());
    const queue = [];
    Object.assign(page.window, {
        WebSocket: undefined, WebTransport: undefined, TextDecoder, TextEncoder,
        queueMicrotask: job => queue.push(job), ...constructors
    });
    loadScript(page, 'm64-webui/dist/netplay-dedicated.js');
    return { Transport: page.window.N64DedicatedNetplayTransport, queue };
}

test('relay endpoints require a secure scheme, hostname and usable port', t => {
    const { Transport } = browser(t);
    assert.equal(Transport.normalizeServerUrl('Relay.Example:443/game'), 'https://relay.example/game');
    assert.equal(Transport.normalizeServerUrl('WSS://Relay.Example:8443/rooms'), 'wss://relay.example:8443/rooms');
    for (const endpoint of ['', 'http://relay.example', 'https://relay.example:0',
        'https://relay.example:65536', 'https://user@relay.example',
        'https://relay.example/game?query=1', 'https://relay.example/#room'])
        assert.equal(Transport.normalizeServerUrl(endpoint), null, endpoint);
});

test('a browser without secure transports fails directly or reports failed negotiation', async t => {
    const { Transport, queue } = browser(t);
    assert.throws(() => new Transport('wss://relay.example'), /neither WebTransport nor WebSocket/);
    const transport = new Transport('relay.example', {
        WebTransport: class { constructor() { throw new Error('HTTP/3 disabled'); } }
    });
    const events = [];
    transport.onerror = event => events.push(event.message);
    transport.onclose = event => events.push(event.wasClean);
    await queue.shift()();
    assert.deepEqual(events, ['This browser supports neither WebTransport nor WebSocket.', false]);
    assert.equal(transport.readyState, 3);
});

test('a browser WebSocket works without listeners and cannot restart once closed', t => {
    const connections = [];
    class Socket {
        constructor(url) { connections.push(url); }
        close() { this.onclose({ code: 1000 }); }
    }
    const { Transport } = browser(t, { WebSocket: Socket });
    const transport = new Transport('relay.example/room');
    transport.socket.onopen({});
    assert.equal(transport.readyState, 1);
    transport.socket.onmessage({ data: 'before-subscribe' });
    transport.socket.onerror({ message: 'lost' });
    transport.close();
    transport.openWebSocket(true);
    assert.deepEqual(connections, ['wss://relay.example/room']);
    assert.equal(transport.readyState, 3);
});

test('a failed handshake without an error object reports a cleanly typed failure event', async t => {
    const { Transport, queue } = browser(t, {
        WebTransport: class { constructor() { throw new Error('HTTP/3 unavailable'); } },
        WebSocket: class { constructor() { throw null; } }
    });
    const transport = new Transport('relay.example');
    const closes = [];
    transport.onclose = ({ code, reason, wasClean }) => closes.push([code, reason, wasClean]);
    await queue.shift()();
    assert.deepEqual(closes, [[0, '', false]]);
});

test('failed fallback before subscription leaves a closed transport', async t => {
    const { Transport, queue } = browser(t, {
        WebTransport: class { constructor() { throw new Error('blocked'); } },
        WebSocket: class { constructor() { throw new Error(); } }
    });
    const transport = new Transport('relay.example');
    await queue.shift()();
    assert.equal(transport.readyState, 3);
    assert.throws(() => transport.send('discard'), /not open/);
});

function sessionFixture(t, { preload = true } = {}) {
    const shutdown = Promise.withResolvers();
    const writes = [];
    const closed = [];
    function channel(name, bytes) {
        const writable = { getWriter: () => ({
            async write(data) {
                writes.push([...data]);
                if (writes.length > 1) throw new Error('connection reset');
            },
            async close() {
                closed.push(name);
                throw new Error('already closed');
            }
        }) };
        const readable = new ReadableStream({ start(controller) {
            if (preload) controller.enqueue(bytes.buffer);
            controller.close();
        } });
        return { readable, writable };
    }
    class Session {
        ready = Promise.resolve();
        closed = shutdown.promise;
        datagrams = channel('datagram', new TextEncoder().encode('{"type":"latency_ping","id":1}'));
        createBidirectionalStream() { return channel('stream', new Uint8Array([1, 0, 0, 0, 1, 65])); }
        close(details) { shutdown.resolve(details); }
    }
    const { Transport, queue } = browser(t, { WebTransport: Session });
    const transport = new Transport('relay.example');
    return { transport, start: queue.shift(), shutdown, writes, closed };
}

async function pausedHandshake(t, step) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const shutdown = Promise.withResolvers();
    const pause = () => { entered.resolve(); return resume.promise; };
    const writes = [];
    const events = [];
    const connections = [];
    const closeCalls = [];
    class Session {
        ready = step === 'ready' ? pause() : Promise.resolve();
        closed = shutdown.promise;
        async createBidirectionalStream() {
            if (step === 'create') await pause();
            return {
                readable: new ReadableStream({ start(controller) { controller.close(); } }),
                writable: { getWriter: () => ({
                    write(data) {
                        writes.push([...data]);
                        if (step === 'write') return pause();
                    },
                    close() {}
                }) }
            };
        }
        close({ closeCode, reason }) { closeCalls.push([closeCode, reason]); }
    }
    class Socket {
        constructor(url) { connections.push(url); }
        close(code, reason) { this.onclose({ code, reason }); }
    }
    const { Transport, queue } = browser(t, { WebTransport: Session, WebSocket: Socket });
    const transport = new Transport('relay.example/room');
    transport.onopen = () => events.push(transport.transportName);
    transport.onerror = () => events.push('error');
    transport.onclose = ({ code, reason }) => events.push([code, reason]);
    const start = queue.shift()();
    await entered.promise;
    return { transport, start, resume, shutdown, writes, events, connections, closeCalls };
}

test('closing during stream creation or the initial write cannot reopen a cancelled connection', async t => {
    for (const step of ['create', 'write']) {
        const { transport, start, resume, shutdown, writes, events, connections, closeCalls } =
            await pausedHandshake(t, step);
        transport.close(9, 'cancel');
        shutdown.reject(new Error('late session failure'));
        resume.resolve();
        await start;
        assert.equal(transport.readyState, 3);
        assert.deepEqual(writes, step === 'create' ? [] : [[78, 54, 52, 87, 1]]);
        assert.deepEqual(events, [[9, 'cancel']]);
        assert.deepEqual(closeCalls, [[9, 'cancel']]);
        assert.deepEqual(connections, []);
    }
});

test('remote shutdown during the handshake falls back before delayed setup resumes', async t => {
    for (const step of ['ready', 'create', 'write']) {
        for (const method of ['resolve', 'reject']) {
            const { transport, start, resume, shutdown, writes, events, connections, closeCalls } =
                await pausedHandshake(t, step);
            shutdown[method](method === 'resolve' ?
                { closeCode: 43, reason: 'EOF' } : new Error('connection reset'));
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(connections, ['wss://relay.example/room']);
            assert.equal(transport.readyState, 0);
            assert.deepEqual(events, []);
            transport.socket.onopen({});
            resume.resolve();
            await start;
            assert.equal(transport.readyState, 1);
            assert.deepEqual(writes, step === 'write' ? [[78, 54, 52, 87, 1]] : []);
            assert.deepEqual(closeCalls, []);
            assert.deepEqual(connections, ['wss://relay.example/room']);
            transport.close(9, 'done');
            assert.deepEqual(events, ['websocket', [9, 'done']]);
        }
    }
});

test('late session rejection after a failed preface cannot close the fallback socket', async t => {
    const { transport, start, resume, shutdown, events, connections, closeCalls } =
        await pausedHandshake(t, 'write');
    resume.reject(new Error('preface failed'));
    await start;
    transport.socket.onopen({});
    shutdown.reject(new Error('stale failure'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(transport.readyState, 1);
    assert.deepEqual(events, ['websocket']);
    assert.deepEqual(closeCalls, [[0, 'falling back to WebSocket']]);
    assert.deepEqual(connections, ['wss://relay.example/room']);
});

test('closing from a packet listener stops each reader before consuming the next packet', async t => {
    for (const datagram of [false, true]) {
        for (const remote of [false, true]) {
            const { transport, start, shutdown } = sessionFixture(t, { preload: false });
            await start();
            const closed = Promise.withResolvers();
            transport.onclose = closed.resolve;
            const session = transport.session;
            const messages = [];
            transport.onmessage = ({ data }) => {
                messages.push(data);
                if (remote) transport.webTransportClosed(session, { closeCode: 43, reason: 'EOF' });
                else transport.close(43, 'EOF');
            };
            const packets = new ReadableStream({ start(controller) {
                for (const id of [1, 2]) {
                    controller.enqueue(datagram ?
                        new TextEncoder().encode(JSON.stringify({ type: 'latency_ping', id })) :
                        Uint8Array.of(1, 0, 0, 0, 1, 64 + id));
                }
                controller.close();
            } });
            if (datagram) await transport.readWebTransportDatagrams(packets, session);
            else await transport.readWebTransport(packets, session);
            assert.equal((await closed.promise).code, 43);
            assert.deepEqual(messages, [datagram ? '{\"type\":\"latency_pong\",\"id\":1}' : 'A']);
            assert.equal(packets.locked, false);
            const remaining = await packets.getReader().read();
            assert.equal(remaining.done, false);
            shutdown.resolve({});
        }
    }
});

test('invalid framing before error subscription closes and releases the reader', async t => {
    const { transport, start } = sessionFixture(t);
    await start();
    const readable = new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array([9, 0, 0, 0, 1, 0]));
        controller.close();
    } });
    const reasons = [];
    transport.onclose = ({ reason }) => reasons.push(reason);
    await transport.readWebTransport(readable, transport.session);
    assert.deepEqual(reasons, ['Unknown WebTransport message type.']);
    assert.equal(readable.locked, false);
    assert.equal(transport.readyState, 3);
});

test('write failure closes both negotiated writers even when their cleanup rejects', async t => {
    const { transport, start, writes, closed } = sessionFixture(t);
    await start();
    assert.equal(transport.readyState, 1);
    const events = [];
    transport.onclose = event => events.push(event.reason);
    transport.send('out');
    await transport.writeQueue;
    await Promise.resolve();
    assert.deepEqual(writes, [[78, 54, 52, 87, 1], [1, 0, 0, 0, 3, 111, 117, 116]]);
    assert.deepEqual(closed.sort(), ['datagram', 'stream']);
    assert.deepEqual(events, ['connection reset']);
    assert.equal(transport.readyState, 3);
});

test('browser session shutdown with no details or no rejection reason has stable defaults', async t => {
    for (const [method, reason] of [['resolve', ''], ['reject', 'WebTransport closed']]) {
        const { transport, start, shutdown } = sessionFixture(t);
        const event = Promise.withResolvers();
        transport.onclose = event.resolve;
        await start();
        shutdown[method]();
        const close = await event.promise;
        assert.equal(close.code, 0);
        assert.equal(close.reason, reason);
        assert.equal(transport.readyState, 3);
    }
});
