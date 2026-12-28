'use strict';

// Run the same exported Wasm entry points before and after instrumenting only
// the JS bodies. The synthetic C call sites never contribute native counters.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { instrument } = require('../../../tools/coverage/web.cjs');

const out = process.argv[2];
const parts = JSON.parse(fs.readFileSync(0, 'utf8'));
const expected = {
    mymain: ['updateMobileControls', 'localCallback', 'reload', 'loadCloud', 'saveCloud', 'fullscreen'],
    libretronew: ['SaveStateEvent', 'ExportEepEvent', 'ExportSraEvent', 'ExportFlaEvent']
};
const calls = [];
function receiver(methods) {
    const owner = {};
    for (const name of methods) {
        owner[name] = function (...args) {
            assert.equal(this, owner);
            assert.deepEqual(args, []);
            calls.push(name);
        };
    }
    return owner;
}
globalThis.location = receiver(['reload']);
globalThis.myApp = receiver(['localCallback', 'loadCloud', 'saveCloud', 'fullscreen', ...expected.libretronew]);
myApp.rivetsData = { inputController: receiver(['updateMobileControls']) };

async function exercise(file) {
    const wasm = await require(path.join(out, file))();
    for (const [unit, methods] of Object.entries(expected)) {
        for (const [index, method] of methods.entries()) {
            wasm[`_${unit}_${index}`]();
            assert.deepEqual(calls.splice(0), [method]);
        }
    }
    wasm._control();
    assert.deepEqual(calls.splice(0), ['reload']);
}

async function run() {
    const seed = {};
    let glue = fs.readFileSync(path.join(out, 'callbacks.js'), 'utf8');
    for (const part of parts) {
        const { code, coverage } = instrument(part);
        const pieces = glue.split(part.text);
        assert.equal(pieces.length, 2, `Missing or ambiguous emitted callback: ${part.key}`);
        glue = pieces.join(code);
        seed[part.key] = coverage;
    }
    fs.writeFileSync(path.join(out, 'instrumented.js'), glue);
    await exercise('callbacks.js');
    assert.equal(globalThis.__coverage__, undefined);
    await exercise('instrumented.js');
    const hits = globalThis.__coverage__;
    assert.deepEqual(hits.control.b, { 0: [1, 0] });
    assert.deepEqual(hits.control.f, { 0: 0 });
    assert.equal(hits.untouched, undefined);
    assert.deepEqual(seed.untouched.s, { 0: 0 });
    delete seed.control;
    delete seed.untouched;
    delete hits.control;
    fs.writeFileSync(path.join(out, 'inline.json'), JSON.stringify({ seed, hits }));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
