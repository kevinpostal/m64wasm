'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { loadServer } = require('../../tools/coverage/web-loader.cjs');

const login = { password: 'mypassword' };
const slot = { ...login, name: "player's save" };

function startServer(port) {
    const routes = new Map();
    const middleware = [];
    let listening;
    function express() {
        return {
            use(...args) { middleware.push(args.at(-1)); },
            get(path, handler) { routes.set(`GET ${path}`, handler); },
            post(path, handler) { routes.set(`POST ${path}`, handler); },
            listen(value) { listening = value; }
        };
    }
    express.json = express.static = () => assert.fail;

    let db;
    class Database {
        rows = [];
        reads = [];
        writes = [];
        constructor(filename, opened) {
            db = this;
            this.open = opened;
        }
        all(sql, params, done) {
            this.reads.push({ sql, params });
            queueMicrotask(() => done(null, this.rows));
        }
        run(sql, params, done) {
            this.writes.push({ sql, params });
            queueMicrotask(() => done(null));
        }
    }

    const previous = process.env.PORT;
    let server;
    try {
        if (port === undefined) delete process.env.PORT;
        else process.env.PORT = port;
        server = loadServer(name => {
            if (name === 'express') return express;
            if (name === 'sqlite3') return { Database };
            assert.fail(`Unexpected server dependency: ${name}`);
        });
    } finally {
        if (previous === undefined) delete process.env.PORT;
        else process.env.PORT = previous;
    }

    // Express wrappers don't return the async handlers' promises. Drain the
    // scripted SQLite callbacks and promise continuations before counting replies.
    async function request(route, query = {}, rawData) {
        const replies = [];
        routes.get(route)({ query, rawData }, {
            send(body) { replies.push({ send: body }); },
            json(body) { replies.push({ json: body }); }
        });
        await nextTurn();
        assert.equal(replies.length, 1, route);
        return replies[0];
    }
    return { db, listening, rawBody: middleware[0], request, N64Backend: server.N64Backend };
}

test('startup uses the default or configured port and creates the save table on open', async () => {
    const { db, listening } = startServer();
    assert.equal(listening, 5500);
    assert.equal(startServer('8432').listening, '8432');
    await db.open(null);
    assert.equal(db.writes.length, 1);
    const schema = db.writes[0].sql;
    assert.match(schema, /create table if not exists savestates\b/i);
    assert.match(schema, /\bID integer primary key autoincrement\b/i);
    assert.match(schema, /\bName text\b/i);
    assert.match(schema, /\bDate text\b/i);
    assert.match(schema, /\bData blob\b/i);
    assert.deepEqual(db.writes[0].params, {});
});

test('raw upload middleware waits for end and preserves binary chunks in order', () => {
    const { rawBody } = startServer();
    const req = new EventEmitter();
    req.url = '/api/SendStaveState?name=slot';
    const received = [];
    rawBody(req, {}, () => received.push(req.rawData));
    req.emit('data', Buffer.from([0x00]));
    req.emit('data', Buffer.from([0xff]));
    assert.deepEqual(received, []);
    req.emit('end');
    assert.deepEqual(received, [Uint8Array.of(0x00, 0xff)]);
});

test('unrelated requests continue immediately without consuming the body', () => {
    const { rawBody } = startServer();
    const req = new EventEmitter();
    req.url = '/api/Login';
    let calls = 0;
    rawBody(req, {}, () => calls++);
    assert.equal(calls, 1);
    assert.equal(req.listenerCount('data'), 0);
    req.emit('end');
    assert.equal(calls, 1);
    assert.equal(req.rawData, undefined);
});

test('health check and login work without querying saves; denied requests cannot read or write', async () => {
    const { db, request } = startServer();
    assert.deepEqual(await request('GET /api/GetTest'), { json: { message: 'API Working' } });
    assert.deepEqual(await request('GET /api/Login', login), { send: 'Success' });
    for (const route of ['GET /api/Login', 'GET /api/GetSaveStates', 'GET /api/LoadStaveState', 'POST /api/SendStaveState']) {
        const reply = await request(route, { ...slot, password: 'denied' }, Uint8Array.of(1));
        assert.deepEqual(reply, { send: 'Wrong Password' }, route);
    }
    assert.deepEqual(db.reads, []);
    assert.deepEqual(db.writes, []);
});

test('listing returns an empty array or JSON metadata with every date converted', async () => {
    const { db, request } = startServer();
    assert.deepEqual(await request('GET /api/GetSaveStates', login), { json: [] });
    db.rows = [
        { ID: 2, Name: 'a', Date: '2026-01-05 07:30:00' },
        { ID: 4, Name: 'b', Date: '2026-01-06 10:15:30' }
    ];
    assert.deepEqual(await request('GET /api/GetSaveStates', login), { json: [
        { ID: 2, Name: 'a', Date: '2026-01-05T07:30:00' },
        { ID: 4, Name: 'b', Date: '2026-01-06T10:15:30' }
    ] });
    assert.match(db.reads[1].sql, /select ID,\s*Name,\s*Date from savestates/i);
    assert.deepEqual(db.reads[1].params, {});
});

test('load binds the requested name and sends null for a miss or the exact binary data', async () => {
    const { db, request } = startServer();
    assert.deepEqual(await request('GET /api/LoadStaveState', slot), { send: null });
    db.rows = [{ Data: Buffer.from([0x00, 0xff, 0x80]) }];
    assert.deepEqual(await request('GET /api/LoadStaveState', slot), { send: Buffer.from([0x00, 0xff, 0x80]) });
    assert.match(db.reads[1].sql, /select Data from savestates where name\s*=\s*\$name/i);
    assert.deepEqual(db.reads[1].params, { $name: slot.name });
    assert.deepEqual(db.writes, []);
});

test('upload inserts a new save or replaces only the named save and sends quoted success', async () => {
    const { db, request } = startServer();
    const route = 'POST /api/SendStaveState';
    assert.deepEqual(await request(route, slot, Uint8Array.of(0, 255)), { send: '"Success"' });
    db.rows = [{ ID: 7 }];
    assert.deepEqual(await request(route, slot, Uint8Array.of(254, 1)), { send: '"Success"' });
    assert.equal(db.reads.length, 2);
    for (const read of db.reads) {
        assert.match(read.sql, /select ID from savestates where name\s*=\s*\$name/i);
        assert.deepEqual(read.params, { $name: slot.name });
    }
    assert.equal(db.writes.length, 2);
    const [insert, update] = db.writes;
    assert.match(insert.sql, /insert into savestates\s*\(Name,\s*Date,\s*Data\)/i);
    assert.match(insert.sql, /values\s*\(\$name,\s*datetime\('now'\),\s*\$data\)/i);
    assert.deepEqual(insert.params, { $name: slot.name, $data: Uint8Array.of(0, 255) });
    assert.match(update.sql, /update savestates set Data\s*=\s*\$data,\s*Date\s*=\s*datetime\('now'\)/i);
    assert.match(update.sql, /where Name\s*=\s*\$name/i);
    assert.deepEqual(update.params, { $name: slot.name, $data: Uint8Array.of(254, 1) });
});

test('SQLite callbacks resolve rows and writes or propagate the original failure without sending success', async () => {
    const { N64Backend, db } = startServer();
    const backend = new N64Backend();
    backend.db = db;
    db.rows = [{ ID: 3 }];
    assert.deepEqual(await backend.sqlGetRows('select ID from savestates'), [{ ID: 3 }]);
    assert.equal(await backend.sqlRun('delete from savestates'), null);

    const readError = new Error('read failed');
    const writeError = new Error('write failed');
    const res = { send: assert.fail, json: assert.fail };
    db.run = (sql, params, done) => queueMicrotask(() => done(writeError));
    await assert.rejects(db.open(null), err => err === writeError);
    await assert.rejects(backend.SendStaveState({ query: slot, rawData: Uint8Array.of(1) }, res), err => err === writeError);
    db.all = (sql, params, done) => queueMicrotask(() => done(readError));
    await assert.rejects(backend.GetSaveStates({ query: login }, res), err => err === readError);
    await assert.rejects(backend.LoadStaveState({ query: slot }, res), err => err === readError);
    await assert.rejects(backend.SendStaveState({ query: slot }, res), err => err === readError);
});
