'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const SaveStateFile = require('../dist/save-state-file');
const { createDOM, loadScript } = require('../../tools/coverage/web-loader.cjs');

const size = 16788288 + 1024 + 0x48800;
const id = 'ABCDEF0123456789'.repeat(2);
function snapshot() {
    const data = Buffer.alloc(size);
    data.write('M64+SAVE\x00\x01\x00\x00' + id);
    data.writeUInt32LE(1, 16788292);
    data.writeUInt32LE(0xffffffff, 16788300);
    return data;
}

test('the browser suggests a usable filename and refuses unverified imports without gzip support', async t => {
    const dom = createDOM();
    t.after(() => dom.window.close());
    delete dom.window.DecompressionStream;
    loadScript(dom, 'm64-webui/dist/save-state-file.js');
    const files = dom.window.eval('SaveStateFile');
    assert.equal(files.filename('', ''), 'Game - Save state.n64wasm');
    assert.equal(files.filename('a'.repeat(61), 'b'.repeat(41)),
        'a'.repeat(60) + ' - ' + 'b'.repeat(40) + '.n64wasm');
    await assert.rejects(files.read(new Blob([gzipSync(snapshot())]), size), /cannot verify gzip/);
});

test('the event queue allows sixteen entries, not an empty or unterminated list', async () => {
    const data = snapshot();
    const read = () => SaveStateFile.read(new Blob([gzipSync(data)]), size);
    data.writeUInt32LE(0xffffffff, 16788292);
    await assert.rejects(read(), /event queue/);
    for (let i = 0; i <= 16; ++i)
        data.writeUInt32LE(0x800, 16788292 + i * 8);
    await assert.rejects(read(), /event queue/);
    data.writeUInt32LE(0xffffffff, 16788292 + 16 * 8);
    assert.equal((await read()).romId, id);
    data.writeUInt32LE(3, 16788292);
    await assert.rejects(read(), /event queue/);
});

test('an exported state retains its gzip payload and ROM identifier', async () => {
    const gzip = gzipSync(snapshot());
    const result = await SaveStateFile.read(new Blob([gzip]), size);
    assert.equal(result.romId, id);
    assert.deepEqual(Buffer.from(result.bytes), gzip);
    assert.equal(SaveStateFile.filename('Game/Name', 'First: save'),
        'Game_Name - First_ save.n64wasm');
});

test('invalid, truncated and oversized uploads are rejected', async () => {
    const read = data => SaveStateFile.read(new Blob([data]), size);
    await assert.rejects(read(''), /nonempty/);
    await assert.rejects(read('invalid'), /gzip/);
    await assert.rejects(read(gzipSync(snapshot()).subarray(0, -4)), /gzip/);
    await assert.rejects(read(gzipSync(Buffer.alloc(size + 1))), /gzip/);
    await assert.rejects(read(Buffer.alloc(size + 65537)), /nonempty/);
    await assert.rejects(read(gzipSync(snapshot().subarray(0, -1))), /compatible/);
});

test('a full-sized file still needs a valid header and terminated event queue', async () => {
    const data = snapshot();
    data[8] = 1;
    await assert.rejects(SaveStateFile.read(new Blob([gzipSync(data)]), size), /compatible/);
    data[8] = 0;
    data.writeUInt32LE(0, 16788300);
    await assert.rejects(SaveStateFile.read(new Blob([gzipSync(data)]), size), /event queue/);
});
