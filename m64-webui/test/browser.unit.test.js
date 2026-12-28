'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDOM, runInline, runHandler } = require('../../tools/coverage/web-loader.cjs');

function page(t) {
    const dom = createDOM();
    t.after(() => dom.window.close());
    return dom;
}

for (const [saved, expected] of [[null, 'true'], ['true', 'true'], ['false', undefined]]) {
    test(`before first paint: dark mode preference ${saved}`, t => {
        const dom = page(t);
        const { localStorage, document } = dom.window;
        if (saved !== null) localStorage.setItem('n64wasm-darkMode', saved);
        runInline(dom, 0);
        assert.equal(document.documentElement.dataset.darkmode, expected);
        assert.equal(localStorage.getItem('n64wasm-darkMode'), saved);
    });
}

test('denied theme storage does not prevent the next script from loading the app', t => {
    const dom = page(t);
    const { document, Storage, DOMException, Math } = dom.window;
    Storage.prototype.getItem = () => { throw new DOMException('denied', 'SecurityError'); };
    assert.throws(() => runInline(dom, 0), { name: 'SecurityError' });
    assert.equal(document.documentElement.dataset.darkmode, undefined);
    Math.random = () => 0.123456;
    runInline(dom, 1);
    const scripts = document.head.querySelectorAll('script[src^="script.js"]');
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].src, 'https://unit.invalid/script.js?v=12345');
});

test('desktop and mobile actions distinguish local, cloud, upload, load and save commands', t => {
    const dom = page(t);
    const { document, MouseEvent } = dom.window;
    const commands = [];
    const record = name => (...args) => commands.push([name, ...args]);
    const app = { netplay: { showPanel: record('showPanel') } };
    dom.window.myApp = dom.window.myClass = app;
    const actions = {
        btnPlayGame: 'loadRom', btnUploadRom: 'uploadBrowse', 'Load ROM': 'requestRomLoad',
        focusLibrary: 'showRomLibrary', 'Game library': 'showRomLibrary', btnRemap: 'showRemapModal',
        'Save states': ['openSaveStateManager', 'save'], 'Load state': ['openSaveStateManager', 'load'],
        focusZoomIn: 'zoomIn', focusZoomOut: 'zoomOut', Fullscreen: 'fullscreen', Settings: 'showSettingsModal',
        Login: 'loginModal', Logout: 'logout', Submit: 'loginSubmit',
        btnUploadEep: 'uploadEepBrowse', btnUploadSra: 'uploadSraBrowse', btnUploadFla: 'uploadFlaBrowse',
        btnLoadRomAndSaveState: 'loadRomAndSavestate', romLibraryBack: 'hideRomLibrary',
        romLoadingDismiss: 'dismissLoadingStatus', Close: ['toggleSaveStateManager', false],
        Save: 'saveManagedState', Netplay: 'showPanel', Controls: 'showRemapModal',
        'Mobile save states': 'toggleSaveStateManager', 'Save Cloud': 'saveCloud', 'Load Cloud': 'loadCloud',
        '2x Speed': 'toggleDoubleSpeed', hideMobileMenu: 'hideMobileMenu'
    };
    const seen = [];
    for (const el of document.querySelectorAll('button[onclick]')) {
        if (el.closest('#buttonsModal')) continue;
        const copy = el.cloneNode(true);
        copy.querySelectorAll('[aria-hidden="true"]').forEach(icon => icon.remove());
        let label = el.id || el.getAttribute('aria-label') || copy.textContent.trim();
        if (label === 'Save states' && !el.hasAttribute('aria-haspopup')) label = 'Mobile save states';
        const expected = actions[label];
        assert.ok(expected, label);
        const [name, ...args] = Array.isArray(expected) ? expected : [expected];
        if (name !== 'showPanel') app[name] = record(name);
        runHandler(dom, el, 'onclick', new MouseEvent('click'));
        assert.deepEqual(commands.splice(0), [[name, ...args]], label);
        seen.push(label);
    }
    assert.deepEqual(seen.sort(), [...Object.keys(actions), 'Load ROM', '2x Speed', 'Save states'].sort());
});
