'use strict';

// --require runs both in the test runner and in each isolated file process.
if (process.env.NODE_TEST_CONTEXT) {
    const fs = require('node:fs');
    const path = require('node:path');
    const { pathToFileURL } = require('node:url');
    const { registerHooks } = require('node:module');
    const { source } = require('./web-loader.cjs');
    const files = new Map(JSON.parse(process.env.M64_WEB_SOURCES)
        .map(file => [pathToFileURL(file).href, file]));
    const worker = path.relative(process.cwd(), process.argv[1]).replaceAll(path.sep, '-');
    const output = path.join(process.env.M64_WEB_OUT, `${worker}.json`);
    globalThis.__coverage__ = {};
    registerHooks({
        load(url, context, nextLoad) {
            const key = files.get(url);
            if (!key) return nextLoad(url, context);
            const text = fs.readFileSync(key, 'utf8');
            return { format: 'commonjs', source: source({ key, text }), shortCircuit: true };
        }
    });
    process.on('exit', () => fs.writeFileSync(output, JSON.stringify(globalThis.__coverage__), { flag: 'wx' }));
}
