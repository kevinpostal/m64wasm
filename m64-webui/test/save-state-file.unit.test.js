'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const SaveStateFile = require('../dist/save-state-file');

const size = 16788288 + 1024 + 0x48800;
const id = 'ABCDEF0123456789'.repeat(2);
function snapshot() {
    const data = Buffer.alloc(size);
    data.write('M64+SAVE\x00\x01\x00\x00' + id);
    data.writeUInt32LE(1, 16788292);
    data.writeUInt32LE(0xffffffff, 16788300);
    return data;
}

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
