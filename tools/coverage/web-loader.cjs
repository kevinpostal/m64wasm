'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const html = 'm64-webui/dist/index.html';
const app = 'm64-webui/server/app.ts';
const measured = process.env.M64_WEB_OUT !== undefined;

// Parse actual HTML; never treat markup, empty event attributes or external
// script tags as JS. Babel receives the original starting line and column.
function parts(file, text) {
    if (!file.endsWith('.html')) return [{ key: file, text }];
    const doc = require('parse5').parse(text, { sourceCodeLocationInfo: true });
    const scripts = [];
    function visit(node) {
        const loc = node.sourceCodeLocation;
        if (node.tagName === 'script' && !node.attrs.some(a => a.name === 'src')) {
            const { endOffset, endLine, endCol } = loc.startTag;
            const code = text.slice(endOffset, loc.endTag.startOffset);
            if (code.trim()) scripts.push({ key: `${file}#${endOffset}`, text: code,
                line: endLine, column: endCol - 1 });
        }
        for (const { name, value } of node.attrs || []) {
            if (!name.startsWith('on') || !value.trim()) continue;
            const { startOffset, endOffset, startLine, startCol } = loc.attrs[name];
            const raw = text.slice(startOffset, endOffset);
            const prefix = raw.match(/^[^=]+=[ \t]*["']?/)[0];
            // Fail closed if entity decoding or newline conversion would
            // make a JS offset disagree with the source document.
            assert(raw.startsWith(value, prefix.length), `Unmapped ${name} at ${file}:${startLine}`);
            scripts.push({ key: `${file}#${startOffset}`, text: value, handler: name,
                line: startLine, column: startCol - 1 + prefix.length });
        }
        for (const child of node.childNodes || []) visit(child);
        if (node.content) visit(node.content);
    }
    visit(doc);
    return scripts;
}

function transpile(file, code) {
    const ts = require('typescript');
    const dir = path.dirname(path.resolve(root, file));
    const config = ts.readConfigFile(path.join(dir, 'tsconfig.json'), ts.sys.readFile);
    if (config.error) throw new Error(config.error.messageText);
    const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, dir);
    assert.deepEqual(errors, []);
    const result = ts.transpileModule(code, { fileName: path.basename(file), reportDiagnostics: true,
        compilerOptions: { ...options, newLine: ts.NewLineKind.CarriageReturnLineFeed } });
    assert.deepEqual(result.diagnostics, []);
    return result;
}

function source(part) {
    // Instrument TS on its original AST, before async lowering. Thus map
    // locations refer to app.ts, never to generated __awaiter/helper code.
    const code = measured ? require('./web.cjs').instrument(part).code : part.text;
    return part.key.endsWith('.ts') ? transpile(part.key, code).outputText : code;
}

const realms = new WeakMap();
function createDOM() {
    const { JSDOM } = require('jsdom');
    const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
    const text = fs.readFileSync(path.join(root, html), 'utf8');
    const dom = new JSDOM(text, {
        url: 'https://unit.invalid/', runScripts: 'outside-only', includeNodeLocations: true
    });
    Object.assign(dom.window, { indexedDB: new IDBFactory(), IDBKeyRange });
    if (measured) dom.window.__coverage__ = globalThis.__coverage__;
    realms.set(dom, parts(html, text));
    return dom;
}

function execute(dom, part) {
    return new vm.Script(source(part), { filename: part.key }).runInContext(dom.getInternalVMContext());
}

function loadScript(dom, file) {
    return execute(dom, { key: file, text: fs.readFileSync(path.join(root, file), 'utf8') });
}

function runInline(dom, index) {
    return execute(dom, realms.get(dom).filter(part => !part.handler)[index]);
}

function runHandler(dom, element, name, event) {
    const offset = dom.nodeLocation(element).attrs[name].startOffset;
    const part = realms.get(dom).find(p => p.key === `${html}#${offset}` && p.handler === name);
    assert.equal(part.text, element.getAttribute(name));
    const fn = vm.compileFunction(source(part), ['event'], {
        parsingContext: dom.getInternalVMContext(), filename: part.key
    });
    return fn.call(element, event);
}

function loadServer(requireFn) {
    const filename = path.join(root, app);
    const code = source({ key: app, text: fs.readFileSync(filename, 'utf8') });
    const server = { exports: {} };
    const run = vm.compileFunction(code, ['exports', 'require', 'module', '__filename', '__dirname'], { filename });
    run.call(server.exports, server.exports, requireFn, server, filename, path.dirname(filename));
    return server.exports;
}

module.exports = { createDOM, loadScript, runInline, runHandler, loadServer, parts, source, transpile };
