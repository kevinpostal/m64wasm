'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { instrument } = require('../../tools/coverage/web.cjs');

test('unconditional loops retain conditional exits and data-dependent loops retain both outcomes', () => {
    const key = 'loop-control.js';
    const { code } = instrument({ key, text: `
        function read(values) {
            while (true) {
                if (values.length) return values.pop();
                break;
            }
            return null;
        }
        function count(n) { while (n > 0) n--; return n; }
        function unused() { return 1; }
    ` });
    const context = vm.createContext({});
    vm.runInContext(code, context);
    assert.equal(context.read([42]), 42);
    assert.equal(context.count(2), 0);
    const { b, f } = context.__coverage__[key];
    assert.deepEqual(Array.from(Object.values(b), hits => [...hits]), [[1, 0], [2, 1]]);
    assert.deepEqual(Object.values(f), [1, 1, 0]);
    assert.equal(context.read([]), null);
    assert.deepEqual([...b[0]], [1, 1]);
});
