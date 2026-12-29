'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { gzipSync } = require('node:zlib');
const { createDOM, loadScript, runHandler } = require('../../tools/coverage/web-loader.cjs');

const hash = 'a'.repeat(64);
const started = 'mupen64plus: Starting R4300 emulator: Cached Interpreter';

// Only the DOM clock is controlled. IndexedDB transactions run to completion
// on their own task queue; advance a deadline explicitly to test a timeout.
function clock(window) {
    const timers = new Map();
    let now = 1000;
    window.Date = class extends window.Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    };
    window.performance.now = () => now;
    function schedule(fn, ms, repeat) {
        const id = Symbol();
        timers.set(id, { fn, ms, repeat, when: now + ms });
        return id;
    }
    window.setTimeout = (fn, ms = 0) => schedule(fn, ms, false);
    window.setInterval = (fn, ms) => schedule(fn, ms, true);
    window.clearInterval = window.clearTimeout = id => timers.delete(id);
    return ms => {
        const end = now + ms;
        while (true) {
            const next = [...timers].sort((a, b) => a[1].when - b[1].when)[0];
            if (!next || next[1].when > end) break;
            const [id, timer] = next;
            now = timer.when;
            if (timer.repeat) timer.when += timer.ms;
            else timers.delete(id);
            timer.fn();
        }
        now = end;
    };
}

function jquery(document) {
    return selector => {
        const element = typeof selector === 'string' ? document.querySelector(selector) : selector;
        return {
            show() { if (element) element.style.display = 'block'; },
            hide() { if (element) element.style.display = 'none'; },
            focus() { element.focus(); },
            appendTo(target) { document.querySelector(target).appendChild(element); },
            modal(action) { element.classList.toggle('show', action !== 'hide'); },
            hasClass(name) { return element.classList.contains(name); },
            css(style) { Object.assign(element.style, style); },
            bind(name, fn) { element.addEventListener(name, fn); },
            on(name, target, fn) {
                element.addEventListener(name, event => {
                    if (event.target.matches(target)) fn.call(event.target, event);
                });
            }
        };
    };
}

async function setup(t, { docker = false, roms = [], storage = {}, prepare } = {}) {
    const dom = createDOM();
    const { window: w } = dom;
    t.after(() => w.close());
    const { document, localStorage } = w;
    w.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    w.HTMLDialogElement.prototype.close ??= function () { this.open = false; };
    const tick = clock(w);
    const id = name => document.getElementById(name);
    const click = el => runHandler(dom, el, 'onclick', new w.MouseEvent('click'));
    const messages = [], events = [], files = new Map(), requests = [];
    const record = type => (...args) => events.push([type, ...args]);
    const bindings = new Map();
    w.Math.random = () => 0.25;
    w.console = { log: record('log'), warn: record('warn'), error: record('error') };
    w.rivets = { formatters: {}, bind: (el, model) => bindings.set(el.id, model.data) };
    w.$ = jquery(document);
    w.toastr = Object.fromEntries(['error', 'success', 'info'].map(type =>
        [type, text => messages.push([type, text])]));
    w.N64Netplay = class {
        displayGameName() { return w.myApp.rom_display_name || w.myApp.rom_name; }
        updatePanel = record('panel');
        cancelPendingRomJoin = record('cancel');
        armJoinWatchdog = record('watchdog');
        onEmulatorLoaded = record('boot');
        onEmulatorReplaced = record('switch');
        changeRoomRom(bytes, name) { events.push(['room', [...bytes], name]); }
        async prepareCompatibility() { this.romHash = hash; }
    };
    w.FS = {
        analyzePath: path => ({ exists: files.has(path) }),
        unlink: path => files.delete(path),
        writeFile: (path, bytes) => files.set(path, bytes),
        readFile: path => files.get(path)
    };
    w.XMLHttpRequest = class {
        open(method, url) { Object.assign(this, { method, url }); }
        overrideMimeType(mime) { this.mime = mime; }
        send(body) { this.body = body; requests.push(this); }
    };
    for (const [name, value] of Object.entries(storage)) localStorage.setItem(name, value);
    loadScript(dom, docker ? 'm64-webui/server/docker/dockersettings.js' : 'm64-webui/dist/settings.js');
    loadScript(dom, 'm64-webui/dist/romlist.js');
    w.ROMLIST.push(...roms);
    if (prepare) await prepare(w);
    loadScript(dom, 'm64-webui/dist/script.js');
    loadScript(dom, 'm64-webui/dist/input_controller.js');
    const app = w.myApp;
    const data = app.rivetsData;
    const mod = w.Module;
    Object.assign(mod, {
        cwrap: name => record(name), callMain: args => events.push(['main', ...args]),
        _neil_reset: record('reset'), _neil_serialize: record('serialize'),
        _neil_unserialize() { events.push(['unserialize']); return true; },
        HEAP16: new w.Int16Array(64000), _neilGetSoundBufferResampledAddress: () => 0
    });
    w.AudioContext = class {
        currentTime = 3;
        destination = {};
        createGain() { return { gain: { setValueAtTime: record('gain') }, connect: record('gain-output') }; }
        createScriptProcessor() { return { connect: record('pcm-output') }; }
    };
    await app.refreshRomLibrary();
    if (app.romDbPromise) {
        const db = await app.romDbPromise;
        t.after(() => db.close());
    }
    return { dom, w, document, localStorage, id, click, tick, messages, events, requests,
        files, bindings, mod, app, data, net: app.netplay };
}

// Observe completion of work started by a DOM callback with no return value.
function nextCall(target, name) {
    const original = target[name];
    const { promise, resolve, reject } = Promise.withResolvers();
    target[name] = function (...args) {
        target[name] = original;
        try {
            const result = original.apply(this, args);
            resolve(result);
            return result;
        } catch (error) {
            reject(error);
            throw error;
        }
    };
    return promise;
}

test('standalone boot binds an empty catalog without a login and queues the controller before wasm', async t => {
    const { w, document, bindings, data, id, app } = await setup(t);
    const toolbar = bindings.get('topPanel');
    assert.equal(toolbar.showLogin, false);
    assert.equal(toolbar.hasRoms, false);
    assert.equal(toolbar.romList.length, 0);
    assert.equal(bindings.get('bottomPanel'), data);
    assert.equal(id('topPanel').style.display, 'block');
    assert.equal(id('romLibraryStatus').textContent, 'Ready for your ROMs');
    assert.equal(document.head.querySelector('script[src^="input_controller"]').src,
        'https://unit.invalid/input_controller.js?v=25000');
    const { ev, ev_string: text } = w.rivets.formatters;
    assert.equal(ev(false, '==false'), true);
    assert.equal(text('game', ' .length > 0 '), true);
    assert.equal(text(null, '.length > 0'), false);
    assert.equal(text('hello', '!== null'), false);
    await app.loginSilent();
    assert.equal(data.loggedIn, false);
});

test('Docker login, custom ROM list and post-load callback see the initialized application', async t => {
    const roms = [{ title: 'One', url: 'a.z64' }, { title: 'Two', url: 'b.n64' }];
    let instance;
    const { app, bindings } = await setup(t, { docker: true, roms, prepare(w) {
        w.postLoad = () => { instance = w.myApp; };
    } });
    assert.equal(instance, app);
    const toolbar = bindings.get('topPanel');
    assert.equal(toolbar.showLogin, true);
    assert.equal(toolbar.hasRoms, true);
    assert.deepEqual([...toolbar.romList], roms);
});

test('control rows remap the named keyboard and joypad fields, save independently, and restore defaults', async t => {
    const { app, w, document, data, click, localStorage, tick, id } = await setup(t, { storage: {
        n64wasm_mappings_v3: JSON.stringify({ Mapping_Action_A: 'g', obsolete: 7 })
    } });
    const controller = data.inputController;
    assert.equal(controller.KeyMappings.Mapping_Action_A, 'g');
    assert.equal('obsolete' in controller.KeyMappings, false);
    app.showRemapModal();
    const rows = {
        'D-Up': 'Up', 'D-Down': 'Down', 'D-Left': 'Left', 'D-Right': 'Right',
        A: 'Action_A', B: 'Action_B', Start: 'Action_Start', Z: 'Action_Z', L: 'Action_L', R: 'Action_R', Menu: 'Menu',
        CUP: 'Action_CUP', CDOWN: 'Action_CDOWN', CLEFT: 'Action_CLEFT', CRIGHT: 'Action_CRIGHT',
        UP: 'Action_Analog_Up', DOWN: 'Action_Analog_Down', LEFT: 'Action_Analog_Left', RIGHT: 'Action_Analog_Right'
    };
    const headers = [...document.querySelectorAll('#buttonsModal th[scope=row]')];
    let button = 0;
    w.navigator.getGamepads = () => [{ buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === button })) }];
    for (const [label, field] of Object.entries(rows)) {
        const row = headers.find(el => el.textContent.trim() === label).parentElement;
        const [key, joy] = row.querySelectorAll('button');
        click(key);
        document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'x' }));
        assert.equal(data.remappings['Mapping_' + field], 'x', label);
        assert.equal(data.remapWait, false);
        if (button < 11) {
            click(joy);
            tick(100);
            assert.equal(data.remappings['Joy_Mapping_' + field], button++, label);
            assert.equal(data.remapWait, false);
        }
    }
    const action = text => click([...document.querySelectorAll('#buttonsModal [onclick]')]
        .find(el => el.textContent.trim() === text));
    data.chkUseJoypad = true;
    action('Save changes');
    assert.equal(controller.Gamepad_Process_Axis, true);
    assert.equal(JSON.parse(localStorage.n64wasm_mappings_v3).Mapping_Action_A, 'x');
    assert.equal(id('buttonsModal').classList.contains('show'), false);
    app.showRemapModal();
    action('Restore Defaults');
    assert.equal(data.remappings.Mapping_Action_A, 'd');
    assert.equal(controller.KeyMappings.Mapping_Action_A, 'x');
    data.chkUseJoypad = false;
    data.beforeEmulatorStarted = false;
    tick(100);
    action('Save changes');
    tick(100);
    assert.equal(data.inputLoopStarted, false);
    assert.equal(controller.Gamepad_Process_Axis, false);
    assert.equal(controller.KeyMappings.Mapping_Action_A, 'd');
});

test('an unbound key profile can enable one action without falling back to other default keys', async t => {
    const { dom, app, data, w, document, files } = await setup(t);
    app.showRemapModal();
    const layout = vm.runInContext('new KeyMappings()', dom.getInternalVMContext());
    layout.Mapping_Action_A = 'g';
    layout.Joy_Mapping_Action_A = 0;
    data.remappings = layout;
    app.saveRemap();
    app.setupInputController();
    const input = data.inputController;
    for (const key of ['d', 's', 'Enter', 'a', 'h'])
        document.dispatchEvent(new w.KeyboardEvent('keydown', { key }));
    assert.equal(input.Key_Action_A, false);
    assert.equal(input.Key_Action_B, false);
    assert.equal(input.Key_Action_Start, false);
    assert.equal(input.Key_Action_Z, false);
    assert.equal(input.Key_Down, false);
    document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'g' }));
    assert.equal(input.Key_Action_A, true);
    app.WriteConfigFile();
    assert.equal(files.get('config.txt').split('\r\n')[4], '0');
});

test('options and cheat tabs persist only valid entries and write only enabled codes', async t => {
    const { app, data, id, document, localStorage, files, click } = await setup(t, { storage: {
        'n64wasm-cheats': JSON.stringify([{}, { name: 'bad' }, { name: 'bad', address: '1' },
            { name: 'disabled', address: '2', value: '3', active: false }]),
        'n64wasm-showfps': 'true', 'n64wasm-darkMode': 'false', 'n64wasm-volume': '81',
        n64wasm_mappings_v3: '{'
    } });
    app.showSettingsModal();
    assert.equal(id('buttonsModalTitle').textContent, 'Settings');
    assert.deepEqual([data.showFPSTemp, data.darkModeTemp, data.volumeTemp], [true, false, 81]);
    assert.equal(data.inputController.KeyMappings.Mapping_Action_B, 's');
    const action = text => [...document.querySelectorAll('#buttonsModal [onclick]')]
        .find(el => el.textContent.trim() === text);
    for (const [tab, active] of [['Player 1', 'remapPlayer1'], ['Options', 'remapOptions'], ['GameShark', 'remapGameshark']]) {
        click(action(tab));
        assert.equal(data[active], true);
        assert.equal([data.remapPlayer1, data.remapOptions, data.remapGameshark].filter(Boolean).length, 1);
    }
    Object.assign(data, { cheatName: ' Extra ', cheatAddress: ' 81000000 ', cheatValue: ' 0001 ' });
    click(action('Add'));
    assert.deepEqual(JSON.parse(localStorage['n64wasm-cheats']).map(c => c.name), ['disabled', 'Extra']);
    app.WriteConfigFile();
    assert.equal(files.get('cheat.txt'), '81000000\r\n0001\r\n');
    const remove = action('Delete');
    remove.name = 'Extra';
    click(remove);
    assert.deepEqual(JSON.parse(localStorage['n64wasm-cheats']).map(c => c.name), ['disabled']);
});

test('saving settings normalizes sensitivity and volume, selects one renderer and persists changes', async t => {
    const { app, w, document, localStorage, data, files } = await setup(t);
    const changes = [];
    app.toggleFPSModule = value => changes.push(['fps', value]);
    app.setMouseMode = value => changes.push(['mouse', value]);
    app.setMouseSensitivity = value => changes.push(['speed', value]);
    app.showSettingsModal();
    Object.assign(data, { showFPSTemp: true, swapSticksTemp: true, mouseModeTemp: true,
        invert2PTemp: true, invert3PTemp: true, invert4PTemp: true, disableAudioSyncTemp: false,
        pluginTemp: 'angry', settingMobileTemp: 'ForceMobile', mouseSensitivityTemp: 325, volumeTemp: -1,
        darkModeTemp: false, useVBOTemp: true, showDiagnosticsTemp: true });
    app.saveOptions();
    assert.deepEqual(changes.splice(0), [['fps', 1], ['mouse', 1], ['speed', 300]]);
    assert.equal(localStorage['n64wasm-volume'], '0');
    assert.equal(localStorage['n64wasm-darkMode'], 'false');
    app.WriteConfigFile();
    assert.deepEqual(files.get('config.txt').trim().split('\r\n').slice(-12),
        ['1', '1', '0', '1', '1', '1', '1', '1', '1', '1', '0', '300']);
    app.showSettingsModal();
    assert.equal(data.pluginTemp, 'angry');
    Object.assign(data, { pluginTemp: 'rice', showFPSTemp: false, mouseModeTemp: false,
        mouseSensitivityTemp: 'bad', volumeTemp: 'bad', settingMobileTemp: 'ForceDesktop' });
    app.saveOptions();
    assert.deepEqual(changes, [['fps', 0], ['mouse', 0], ['speed', 100]]);
    assert.equal(localStorage['n64wasm-volume'], '50');
    assert.equal(localStorage['n64wasm-forceAngry'], 'false');
    assert.equal(localStorage['n64wasm-ricePlugin'], 'true');
    app.WriteConfigFile();
    assert.equal(app.mobileMode, false);
    app.showSettingsModal();
    assert.equal(data.pluginTemp, 'rice');
    const dark = document.querySelector('input[name=darkmode]');
    for (const enabled of [true, false]) {
        dark.checked = enabled;
        dark.dispatchEvent(new w.Event('change', { bubbles: true }));
        assert.equal(document.documentElement.hasAttribute('data-darkmode'), enabled);
    }
});

test('live controls persist, update native gain and release pointer lock when disabled', async t => {
    const { dom, w, document, app, data, localStorage, events } = await setup(t);
    const volume = document.querySelector('[aria-label=Volume]');
    const audio = [];
    app.setAudioOutputEnabled = value => audio.push(value);
    app.gainNode = { gain: {} };
    volume.value = '73';
    runHandler(dom, volume, 'oninput', new w.Event('input'));
    assert.equal(app.gainNode.gain.value, 0.73);
    assert.equal(localStorage['n64wasm-volume'], '73');
    app.audioContext = { currentTime: 10 };
    app.setVolumeImmediately(110);
    assert.equal(app.gainNode.gain.value, 1);
    const gains = [];
    app.gainNode.gain.setValueAtTime = (...values) => gains.push(values);
    app.setVolumeImmediately(0);
    data.disableAudioSync = false;
    app.setVolumeImmediately(0);
    assert.deepEqual(audio, [1, 1, 0, 1]);
    assert.deepEqual(gains, [[0, 10], [0, 10]]);
    app.setMouseModeImmediately(true);
    assert.equal(localStorage['n64wasm-mouseMode'], 'true');
    const mouse = [];
    app.setMouseMode = flag => mouse.push(flag);
    const change = (field, checked) => {
        const input = document.querySelector(`[rv-checked="data.${field}"]`);
        input.checked = checked;
        runHandler(dom, input, 'onchange', new w.Event('change'));
    };
    change('mouseModeTemp', true);
    document.pointerLockElement = document.getElementById('canvas');
    document.exitPointerLock = () => { document.pointerLockElement = null; };
    change('mouseModeTemp', false);
    assert.equal(document.pointerLockElement, null);
    assert.deepEqual(mouse, [1, 0]);
    for (const enabled of [true, false]) {
        app.setArrowAnalogImmediately(enabled);
        change('showDiagnosticsTemp', enabled);
        assert.equal(localStorage['n64wasm-netplay-arrow-analog'], String(enabled));
        assert.equal(localStorage['n64wasm-netplay-diagnostics'], String(enabled));
        assert.deepEqual(events.at(-1), ['panel', false, true]);
    }
    w.Storage.prototype.setItem = () => { throw new w.DOMException('quota', 'QuotaExceededError'); };
    assert.throws(() => app.setVolumeImmediately(80), { name: 'QuotaExceededError' });
    assert.equal(localStorage['n64wasm-volume'], '0');
    assert.equal(gains.length, 2);
});

test('loading status coalesces duplicate messages, bounds history, and leaves room joins busy', async t => {
    const { app, data, id, net, tick, events } = await setup(t);
    const overlay = id('romLoadingOverlay');
    const log = id('romLoadingLog');
    app.updateLoadingElapsed();
    app.appendLoadingStatus('preparing');
    assert.equal(log.lastChild.textContent, '[0.0s] preparing');
    net.joinProgressActive = true;
    assert.equal(app.beginRomLoad(), true);
    assert.equal(app.beginRomLoad('second'), false);
    assert.equal(id('romLoadingTitle').textContent, 'Joining match');
    assert.equal(id('btnPlayGame').disabled, true);
    tick(400);
    assert.equal(id('romLoadingElapsed').textContent, '0.4s elapsed');
    for (let i = 0; i < 10; i++) app.updateRomLoad(`Step ${i}`, i * 20);
    app.updateRomLoad('Step 9', NaN);
    assert.equal(log.children.length, 8);
    assert.equal(log.firstChild.textContent, '[0.4s] Step 2');
    assert.equal(id('romLoadingPercent').textContent, '100%');
    app.updateGameBootProgress('checking', 60, 'verify');
    assert.equal(id('romLoadingProgress').getAttribute('aria-valuenow'), '70');
    assert.deepEqual(events.at(-1), ['watchdog']);
    data.moduleInitializing = false;
    app.endRomLoad();
    assert.equal(overlay.hidden, false);
    assert.equal(id('btnPlayGame').disabled, false);
    app.failLoadingStatus();
    assert.equal(overlay.dataset.state, 'error');
    assert.equal(overlay.getAttribute('aria-busy'), 'false');
    assert.equal(id('romLoadingDismiss').hidden, false);
    tick(100);
    assert.equal(id('romLoadingElapsed').textContent, '0.4s elapsed');
    app.dismissLoadingStatus();
    assert.equal(overlay.hidden, true);
    app.beginLoadingStatus('', '', '', -1);
    assert.equal(id('romLoadingProgress').style.width, '0%');
    assert.equal(log.children.length, 0);
    app.completeLoadingStatus();
});

test('runtime readiness waits for both module initialization and exports, then times out on deadline', async t => {
    const { app, mod, tick } = await setup(t);
    const timeout = app.waitForModuleReady(75);
    tick(100);
    await assert.rejects(timeout, /within 1 seconds/);
    const waiting = app.waitForModuleReady();
    await mod.onRuntimeInitialized();
    tick(50);
    mod.calledRun = true;
    tick(50);
    mod.asm = {};
    tick(50);
    await waiting;
    assert.equal(app.rivetsData.moduleInitializing, false);
});

test('first boot writes assets, ROM, configuration and SRAM; replacement does not restart the core', async t => {
    const { w, app, mod, files, events, requests, id, data, net } = await setup(t);
    app.rom_name = 'example.z64';
    files.set('/game.savememory', new w.Uint8Array([9, 0, 255]));
    assert.equal(await app.SaveSram(), true);
    files.delete('/game.savememory');
    mod.calledRun = true;
    mod.asm = {};
    await mod.onRuntimeInitialized();
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    const ready = app.LoadEmulator(new w.Uint8Array([1, 2, 3]));
    await sent;
    assert.equal(requests[0].url, 'assets.zip');
    requests[0].response = new w.Uint8Array([5, 6]).buffer;
    requests[0].onload();
    assert.equal(await ready, true);
    assert.deepEqual([...files.get('assets.zip')], [5, 6]);
    assert.deepEqual([...files.get('custom.v64')], [1, 2, 3]);
    assert.deepEqual([...files.get('/game.savememory')], [9, 0, 255]);
    assert.deepEqual(files.get('config.txt').split('\r\n').slice(34, 37), ['0', '0', '0']);
    assert.equal(data.beforeEmulatorStarted, false);
    assert.equal(id('romLoadingOverlay').hidden, true);
    assert.deepEqual(events.filter(([name]) => name === 'main'), [['main', 'custom.v64']]);
    assert.deepEqual([...((await app.getCachedRomByHash(hash)).bytes)], [1, 2, 3]);
    app.toggleDoubleSpeed();
    app.toggleDoubleSpeed();
    app.reset();
    assert.deepEqual(events.slice(-3), [['neil_set_double_speed', 1], ['neil_set_double_speed', 0], ['reset']]);
    app.rom_name = 'second.n64';
    mod._neil_load_rom = () => 1;
    assert.equal(await app.LoadEmulator(new w.Uint8Array([4, 5])), true);
    assert.deepEqual([...files.get('custom.v64')], [4, 5]);
    assert.equal(events.filter(([name]) => name === 'switch').length, 1);
    assert.equal(events.filter(([name]) => name === 'main').length, 1);
    net.joinProgressActive = true;
    assert.equal(await app.LoadEmulator(new w.Uint8Array([6, 7])), true);
    assert.equal(id('romLoadingOverlay').hidden, false);
    net.joinProgressActive = false;
    mod._neil_load_rom = () => 0;
    assert.equal(await app.LoadEmulator(new w.Uint8Array([8])), false);
    assert.match(data.lblError, /could not switch ROMs/);
    app.rom_name = 'second.ZIP';
    assert.equal(await app.LoadEmulator(new w.Uint8Array([9])), false);
    assert.match(data.lblError, /Zip format/);
    assert.deepEqual([...files.get('custom.v64')], [8]);
});

test('zip, failed asset request and unavailable runtime stop startup and clear pending state', async t => {
    const { w, mod, app, data, requests, files, tick, messages } = await setup(t);
    const bytes = new w.Uint8Array([0]);
    app.pendingManagedState = { bytes };
    const waiting = app.LoadEmulator(bytes);
    tick(30000);
    assert.equal(await waiting, false);
    assert.match(data.lblError, /the game: The emulator runtime/);
    assert.equal(app.pendingManagedState, null);
    assert.equal(app.romLoadInProgress, false);
    data.moduleInitializing = false;
    mod.calledRun = true;
    mod.asm = {};
    app.rom_name = 'unpack.ZIP';
    app.beginRomLoad('Loading archive');
    assert.equal(await app.LoadEmulator(bytes), false);
    assert.match(data.lblError, /unpack.ZIP: Zip format/);
    app.rom_name = 'file.n64';
    app.rom_display_name = 'Example';
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    const boot = app.LoadEmulator(bytes);
    await sent;
    requests[0].onerror();
    assert.equal(await boot, false);
    assert.match(messages.at(-1)[1], /Could not start Example/);
    assert.equal(files.has('custom.v64'), false);
});

function escapeKey(w, target, options = {}) {
    const event = new w.KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true, ...options
    });
    target.dispatchEvent(event);
    return event;
}

test('solo pause stops both frame clocks, flushes old audio and resumes at the selected volume', async t => {
    const { app, w, document, mod, data, id, events, net } = await setup(t);
    const pause = id('focusPause');
    const overlay = id('focusPaused');
    assert.equal(pause.disabled, true);
    assert.equal(escapeKey(w, id('canvas')).defaultPrevented, false);

    data.beforeEmulatorStarted = false;
    data.disableAudioSync = false;
    app.rom_display_name = 'Two__Words';
    app.showEmulatorCanvas();
    assert.equal(document.querySelector('[data-focus-title]').textContent, 'Two Words');
    await app.initAudio();
    app.setVolumeImmediately(75);
    app.setRemainingAudio = mod.cwrap('neil_set_buffer_remaining');
    mod._neilGetAudioWritePosition = () => 2;
    mod.HEAP16.set([16384, -16384]);
    mod._runMainLoop = () => assert.fail('audio advanced a paused game');
    const channels = [new Float32Array(1024).fill(1), new Float32Array(1024).fill(1)];
    const render = () => app.pcmPlayer.onaudioprocess({ outputBuffer: {
        sampleRate: 44100, getChannelData: index => channels[index]
    } });
    assert.equal(pause.disabled, false);
    pause.click();
    assert.equal(mod.preMainLoop(), false);
    assert.equal(overlay.hidden, false);
    assert.equal(document.body.classList.contains('focus-paused'), true);
    assert.equal(pause.querySelector('.focus-label').textContent, 'Resume');
    assert.equal(pause.querySelector('.material-icons').textContent, 'play_arrow');
    assert.deepEqual(events.slice(-2), [['gain', 0, 3], ['neil_set_buffer_remaining', 0]]);
    render();
    assert.ok(channels.every(samples => samples.every(n => n === 0)));
    app.setVolumeImmediately(30);
    assert.deepEqual(events.at(-1), ['gain', 0, 3]);
    id('focusResume').click();
    assert.equal(mod.preMainLoop(), true);
    assert.equal(overlay.hidden, true);
    assert.equal(pause.title, 'Pause');
    assert.deepEqual(events.at(-1), ['gain', 0.3, 3]);
    data.disableAudioSync = true;
    mod.HEAP16.set([8192, -8192], 2);
    mod._neilGetAudioWritePosition = () => 4;
    render();
    assert.deepEqual(channels.map(samples => samples[0]), [0.25, -0.25]);

    pause.click();
    net.transport = {};
    app.syncSoloPlayback();
    assert.equal(mod.preMainLoop(), true);
    assert.equal(pause.disabled, true);
    assert.match(pause.title, /unavailable during netplay/);
    net.transport = null;
    net.netplayEnabled = true;
    app.syncSoloPlayback();
    assert.equal(id('focusMobilePause').disabled, true);
    net.netplayEnabled = false;
    app.syncSoloPlayback();
    assert.equal(pause.disabled, false);
});

test('only a free Escape pauses play; dialogs keep native dismissal without passing Escape to the core', async t => {
    const { app, data, w, document, net, mod, id } = await setup(t);
    data.beforeEmulatorStarted = false;
    app.showEmulatorCanvas();
    mod._neilGetAudioWritePosition = () => 0;
    app.setRemainingAudio = mod.cwrap('neil_set_buffer_remaining');
    const canvas = id('canvas');
    let delivered = 0;
    w.addEventListener('keydown', () => delivered++, true);
    const passThrough = (target, options) => {
        const before = delivered;
        assert.equal(escapeKey(w, target, options).defaultPrevented, false);
        assert.equal(delivered, before + 1);
        assert.equal(mod.preMainLoop(), true);
    };
    for (const modifier of ['repeat', 'isComposing', 'ctrlKey', 'metaKey', 'altKey', 'shiftKey'])
        passThrough(canvas, { [modifier]: true });
    const consumed = new w.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    consumed.preventDefault();
    canvas.dispatchEvent(consumed);
    assert.equal(mod.preMainLoop(), true);
    app.beginRomLoad();
    passThrough(canvas);
    app.endRomLoad();
    app.failLoadingStatus('Download failed');
    passThrough(canvas);
    app.dismissLoadingStatus();
    for (const key of ['transport', 'netplayEnabled', 'panelVisible']) {
        net[key] = key === 'transport' ? {} : true;
        passThrough(canvas);
        net[key] = key === 'transport' ? null : false;
    }
    for (const key of ['pointerLockElement', 'fullscreenElement', 'webkitFullscreenElement']) {
        document[key] = canvas;
        passThrough(canvas);
        document[key] = null;
    }
    passThrough(id('romselect'));
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    // jsdom does not compute the read-only contenteditable property.
    if (editor.isContentEditable === undefined)
        Object.defineProperty(editor, 'isContentEditable', { value: true });
    document.body.appendChild(editor);
    passThrough(editor);
    id('romLibrary').showModal();
    const before = delivered;
    assert.equal(escapeKey(w, id('romLibraryBack')).defaultPrevented, false);
    assert.equal(delivered, before);
    assert.equal(mod.preMainLoop(), true);
    id('romLibrary').close();
    assert.equal(escapeKey(w, canvas).defaultPrevented, true);
    assert.equal(delivered, before);
    assert.equal(mod.preMainLoop(), false);
    assert.equal(escapeKey(w, canvas).defaultPrevented, true);
    assert.equal(mod.preMainLoop(), true);
});

test('Escape goes to an assigned game action or a pending remap rather than pausing', async t => {
    const { app, data, w, mod, id } = await setup(t, { storage: {
        n64wasm_mappings_v3: JSON.stringify({ Mapping_Action_A: 'Escape' })
    } });
    data.beforeEmulatorStarted = false;
    app.showEmulatorCanvas();
    assert.equal(escapeKey(w, id('canvas')).defaultPrevented, false);
    assert.equal(data.inputController.Key_Action_A, true);
    assert.equal(mod.preMainLoop(), true);
    app.showRemapModal();
    app.restoreDefaultKeymappings();
    app.saveRemap();
    app.showRemapModal();
    app.btnRemapKey(5);
    // Dismissing the modal while waiting for a key leaves capture active.
    w.$('#buttonsModal').modal('hide');
    assert.equal(escapeKey(w, id('canvas')).defaultPrevented, true);
    assert.equal(data.remappings.Mapping_Action_A, 'Escape');
    assert.equal(mod.preMainLoop(), true);
});

test('audio output handles wraparound, starvation, mute, synchronous refill and reentry', async t => {
    const { app, data, mod } = await setup(t);
    await app.initAudio();
    const channels = [new Float32Array(1024), new Float32Array(1024)];
    const render = () => app.pcmPlayer.onaudioprocess({ outputBuffer: {
        sampleRate: 44100, getChannelData: index => channels[index]
    } });
    let writes = 0, frames = 0;
    const remaining = [];
    mod._neilGetAudioWritePosition = () => writes;
    mod._runMainLoop = () => { frames++; render(); };
    app.setRemainingAudio = n => remaining.push(n);
    render();
    assert.deepEqual(remaining, []);
    data.beforeEmulatorStarted = false;
    app.audioReadPosition = 63998;
    mod.HEAP16.set([-32768, 16384], 63998);
    mod.HEAP16.set([8192, -16384], 0);
    writes = 2;
    render();
    assert.deepEqual([...channels[0].slice(0, 3)], [-1, 0.25, 0]);
    assert.deepEqual([...channels[1].slice(0, 3)], [0.5, -0.5, 0]);
    assert.equal(data.audioSkipCount, 1);
    assert.equal(app.audioReadPosition, 2);
    data.disableAudioSync = false;
    render();
    assert.equal(frames, 2);
    app.audioReadPosition = 63998;
    writes = 2050;
    render();
    assert.equal(frames, 3);
    assert.equal(remaining.at(-1), 4);
    data.volume = 0;
    data.disableAudioSync = true;
    render();
    assert.equal(app.audioReadPosition, writes);
    assert.equal(remaining.at(-1), 0);
    assert.ok(channels.every(samples => samples.every(n => n === 0)));
    delete app.setRemainingAudio;
    writes = 2070;
    render();
    assert.equal(app.audioReadPosition, 2070);
    assert.equal(app.audioThreadLock, false);
});

function readers(w) {
    const pending = [];
    w.FileReader = class {
        readAsArrayBuffer(file) { this.file = file; pending.push(this); }
    };
    return pending;
}

test('file selection and drag/drop ignore empty and duplicate uploads and reset after a read error', async t => {
    const { app, w, id, net, events, messages } = await setup(t);
    const pending = readers(w);
    const launches = [];
    app.LoadEmulator = bytes => launches.push([...bytes]);
    const drop = id('dropArea');
    function drag(type, files) {
        const ev = Object.assign(new w.Event(type, { cancelable: true }), { dataTransfer: { files } });
        assert.equal(drop.dispatchEvent(ev), false);
    }
    drag('dragenter');
    assert.equal(drop.classList.contains('is-dragging'), true);
    drag('dragleave');
    assert.equal(drop.classList.contains('is-dragging'), false);
    for (const select of [files => {
        const target = { files, value: 'file' };
        app.uploadRom({ currentTarget: target });
        if (pending.at(-1)?.file === files[0] && files.length) assert.equal(target.value, '');
    }, files => drag('drop', files)]) {
        select([]);
        assert.equal(pending.length, 0);
        select([{ name: 'file.Z64' }]);
        select([{ name: 'other.n64' }]);
        assert.equal(pending.length, 1);
        assert.equal(app.rom_display_name, 'file');
        assert.equal(app.romShareable, true);
        const reader = pending.shift();
        reader.onprogress({ lengthComputable: false });
        assert.equal(id('romLoadingPercent').textContent, '25%');
        reader.onprogress({ lengthComputable: true, loaded: 3, total: 4 });
        assert.equal(id('romLoadingPercent').textContent, '39%');
        reader.onerror();
        assert.deepEqual(messages.at(-1), ['error', 'Could not read file.Z64.']);
        assert.equal(app.romLoadInProgress, false);
        select([{ name: 'retry.v64' }]);
        const retry = pending.shift();
        retry.result = new w.Uint8Array([0, 255]).buffer;
        retry.onload();
        assert.deepEqual(launches.pop(), [0, 255]);
        app.endRomLoad();
    }
    let picks = 0;
    id('file-upload').onclick = () => picks++;
    app.uploadBrowse();
    const context = app.audioContext;
    app.uploadBrowse();
    assert.equal(app.audioContext, context);
    app.requestRomLoad();
    net.transport = {};
    net.role = 'guest';
    app.requestRomLoad();
    assert.equal(picks, 3);
    assert.match(messages.at(-1)[1], /Only the room host/);
    net.role = 'host';
    app.requestRomLoad();
    assert.equal(picks, 4);
    app.uploadRom({ currentTarget: { files: [{ name: 'room.n64' }] } });
    pending[0].result = new w.Uint8Array([11]).buffer;
    pending[0].onload();
    assert.deepEqual(events.at(-1), ['room', [11], 'room.n64']);
});

test('EEP, SRA and FLA imports and exports preserve binary payloads and configuration flags', async t => {
    const { app, w, id, files, mod, data } = await setup(t);
    const NativeReader = w.FileReader;
    const pending = readers(w);
    const exports = [];
    w.saveAs = file => exports.push(file);
    for (const [index, name] of ['Eep', 'Sra', 'Fla'].entries()) {
        const ext = name.toLowerCase();
        const picker = id('file-upload-' + ext);
        const file = new w.File([''], 'source.' + ext);
        Object.defineProperty(picker, 'files', { value: [file] });
        picker.onclick = () => picker.dispatchEvent(new w.Event('change'));
        app[`upload${name}Browse`]();
        const reader = pending.shift();
        assert.equal(reader.file, file);
        const bytes = [index, 255, 0];
        reader.result = new w.Uint8Array(bytes).buffer;
        reader.onprogress({ loaded: bytes.length });
        reader.onload();
        assert.equal(data[ext + 'Name'], 'File Ready');
        assert.deepEqual([...files.get('game.' + ext)], bytes);
        files.set('/game.' + ext, files.get('game.' + ext));
        mod['_neil_export_' + ext] = () => app[`Export${name}Event`]();
        app['export' + name]();
        const output = exports.pop();
        assert.equal(output.name, 'game.' + ext);
        const result = await new Promise((resolve, reject) => {
            const read = new NativeReader();
            read.onload = () => resolve(new w.Uint8Array(read.result));
            read.onerror = () => reject(read.error);
            read.readAsArrayBuffer(output);
        });
        assert.deepEqual([...result], bytes);
    }
    app.WriteConfigFile();
    assert.deepEqual(files.get('config.txt').split('\r\n').slice(34, 37), ['1', '1', '1']);
});

function complete(target) {
    return new Promise((resolve, reject) => {
        target.addEventListener('success', () => resolve(target.result));
        target.addEventListener('complete', resolve);
        target.addEventListener('error', () => reject(target.error));
        target.addEventListener('abort', () => reject(target.error));
    });
}

async function put(db, store, value, key) {
    const transaction = db.transaction(store, 'readwrite');
    transaction.objectStore(store).put(value, key);
    await complete(transaction);
}

test('catalog prefers the newest matching URL, persists just the requested slice, and falls back to GET', async t => {
    const { w, app, net, id, tick, requests } = await setup(t);
    const launches = [];
    app.LoadEmulator = bytes => launches.push([...bytes]);
    app.rom_name = 'game.z64';
    app.rom_display_name = 'A game';
    app.romSource = 'catalog';
    app.romSourceUrl = 'https://unit.invalid/path/game.z64';
    assert.equal(await app.cacheCurrentRom(new w.Uint8Array([2])), false);
    net.romHash = 'a';
    assert.equal(await app.cacheCurrentRom(null), false);
    assert.equal(await app.cacheCurrentRom(new w.Uint8Array([1, 2]).subarray(0, 1)), true);
    tick(10);
    net.romHash = 'c';
    assert.equal(await app.cacheCurrentRom([3]), true);
    tick(10);
    net.romHash = 'b';
    const source = new w.Uint8Array([99, 0, 255, 88]);
    assert.equal(await app.cacheCurrentRom(source.subarray(1, 3)), true);
    source.fill(42);
    const record = await app.getCachedRomByHash('b');
    assert.deepEqual([...record.bytes], [0, 255]);
    assert.equal(record.size, 2);
    assert.equal(record.shareable, false);
    assert.deepEqual(Array.from(await app.listCachedRoms(), entry => entry.hash), ['b', 'c', 'a']);
    assert.equal(await app.hasCachedRomHash('b'), true);
    assert.equal(await app.hasCachedRomHash('missing'), false);
    assert.equal(await app.hasCachedRomHash(''), false);
    assert.equal(await app.getCachedRomByHash(''), null);
    assert.equal(app.absoluteRomUrl('http://['), 'http://[');
    const selector = id('romselect');
    selector.replaceChildren(new w.Option('Other', 'other.v64'), new w.Option(' A game ', 'path/game.z64'));
    id('savestateSelect').replaceChildren(new w.Option('Save', 'game.z64.n64wasm'));
    const loaded = nextCall(app, 'LoadEmulator');
    app.loadRomAndSavestate();
    assert.equal(app.loadRomFromUrl('other.v64'), false);
    assert.equal(app.rom_name, 'game.z64');
    await loaded;
    assert.equal(selector.selectedIndex, 1);
    assert.equal(app.loadSavestateAfterBoot, true);
    assert.equal(app.rom_display_name, 'A game');
    assert.equal(app.romSource, 'catalog-cache');
    assert.deepEqual(launches, [[0, 255]]);
    assert.deepEqual(requests, []);
    app.endRomLoad();
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    assert.equal(app.loadRomFromUrl('other.v64', '', '', true), true);
    assert.equal(app.romLoadInProgress, true);
    await sent;
    const req = requests.pop();
    assert.deepEqual([req.method, req.url, req.responseType], ['GET', 'other.v64', 'arraybuffer']);
    req.onprogress({ lengthComputable: false });
    assert.equal(id('romLoadingPercent').textContent, '25%');
    req.onprogress({ lengthComputable: true, loaded: 1, total: 3 });
    assert.equal(id('romLoadingPercent').textContent, '20%');
    req.status = 200;
    req.response = new w.Uint8Array([0, 9]).buffer;
    await req.onload();
    assert.deepEqual(launches.pop(), [0, 9]);
});

test('a synchronous download setup failure after a cache miss retries the same ROM and releases controls on error', async t => {
    const { app, w, id, mod, events, requests } = await setup(t);
    await mod.onRuntimeInitialized();
    const attempts = [];
    const failure = new w.DOMException('Could not initialize request', 'InvalidStateError');
    w.XMLHttpRequest = class extends w.XMLHttpRequest {
        open(method, url) {
            attempts.push([method, url]);
            if (attempts.length === 1) throw failure;
            super.open(method, url);
        }
    };
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    assert.equal(app.loadRomFromUrl('retry.z64'), true);
    await sent;
    assert.deepEqual(attempts, [['GET', 'retry.z64'], ['GET', 'retry.z64']]);
    assert.ok(events.some(([type, , error]) => type === 'warn' && error === failure));
    assert.deepEqual(requests.map(req => req.url), ['retry.z64']);
    assert.equal(id('btnPlayGame').disabled, true);
    requests[0].onerror();
    assert.equal(id('btnPlayGame').disabled, false);
    assert.equal(app.romLoadInProgress, false);
});

test('HTTP errors, missing responses and transport failures release the ROM load lock for retry', async t => {
    const { app, requests, data, id } = await setup(t);
    data.moduleInitializing = false;
    for (const status of [199, 204, 300, 404]) {
        app.load_url('file.z64');
        const req = requests.pop();
        req.status = status;
        req.statusText = 'No content';
        if (status !== 204) req.response = new ArrayBuffer(2);
        await req.onload();
        assert.match(data.lblError, new RegExp(`HTTP ${status} No content`));
        assert.equal(id('btnUploadRom').disabled, false);
        assert.equal(app.romLoadInProgress, false);
    }
    for (const reason of ['', 'offline']) {
        app.load_url('file.z64');
        const req = requests.pop();
        req.statusText = reason;
        req.onerror();
        assert.equal(data.lblError, 'Could not download the ROM: ' + (reason || 'network error'));
    }
});

test('version two databases are upgraded and the metadata index is rebuilt without copying ROMs into it', async t => {
    const { app, id, w } = await setup(t, { async prepare(w) {
        // fake-indexeddb clones in Node's realm. Match the browser's same-realm
        // typed arrays when restoring a legacy Uint8Array (not an ArrayBuffer).
        w.Uint8Array = Uint8Array;
        const request = w.indexedDB.open('N64WASMDB', 2);
        request.onupgradeneeded = () => {
            const db = request.result;
            db.createObjectStore('N64WASMSTATES');
            db.createObjectStore('N64WASMROMS', { keyPath: 'hash' });
        };
        const db = await complete(request);
        await put(db, 'N64WASMSTATES', new Uint8Array([1]), 'old-save');
        await put(db, 'N64WASMROMS', { hash: 'a', fileName: 'old.z64', bytes: new Uint8Array(1536), updatedAt: 1 });
        await put(db, 'N64WASMROMS', { hash: 'b', size: 1572864, updatedAt: 2 });
        db.close();
    } });
    assert.deepEqual([...app.dblist], ['old-save']);
    const db = await app.openRomDatabase();
    const rows = await complete(db.transaction('N64WASMROMLIBRARY').objectStore('N64WASMROMLIBRARY').getAll());
    assert.deepEqual(rows.map(r => [r.hash, r.displayName, r.size, 'bytes' in r]),
        [['a', 'old.z64', 1536, false], ['b', 'Game', 1572864, false]]);
    const old = await app.getCachedRomByHash('a');
    assert.equal(old.bytes.byteLength, 1536);
    assert.equal(old.fileName, 'old.z64');
    assert.equal(await app.getCachedRomByHash('b'), null);
    assert.deepEqual([...id('romLibraryList').querySelectorAll('small')].map(el => el.textContent),
        ['1.5 MiB · on this device', '2 KiB · on this device']);
    assert.equal(app.formatRomSize('invalid'), '1 KiB');
    const upgrade = w.indexedDB.open('N64WASMDB', 4);
    (await complete(upgrade)).close();
    assert.throws(() => db.transaction('N64WASMSTATES'), { name: 'InvalidStateError' });
});

test('library gates switching during initialization, local loading and guest sessions, and routes host loads to the room', async t => {
    const { app, net, data, id, messages, events } = await setup(t);
    net.romHash = hash;
    app.romSource = 'custom';
    app.rom_display_name = '<b>local</b>';
    await app.cacheCurrentRom([4, 3, 2]);
    await app.refreshRomLibrary();
    const list = id('romLibraryList');
    const button = () => list.querySelector('button');
    assert.equal(button().disabled, true);
    assert.equal(button().querySelector('strong').textContent, '<b>local</b>');
    assert.equal(button().querySelector('b'), null);
    await app.loadCachedRom(hash);
    assert.equal(app.romLoadInProgress, false);
    app.showRomLibrary();
    app.hideRomLibrary();
    assert.equal(id('romLibrary').open, false);
    data.moduleInitializing = false;
    data.beforeEmulatorStarted = false;
    net.transport = {};
    net.role = 'guest';
    const opened = nextCall(app, 'refreshRomLibrary');
    app.showRomLibrary();
    await opened;
    assert.equal(id('romLibrary').open, true);
    assert.equal(button().disabled, true);
    assert.match(id('romLibraryStatus').textContent, /host controls game/);
    await app.loadCachedRom(hash);
    assert.match(messages.at(-1)[1], /Only the room host/);
    net.role = 'host';
    await app.refreshRomLibrary();
    assert.equal(button().disabled, false);
    list.click();
    const loaded = nextCall(app, 'loadCachedRom');
    button().querySelector('strong').click();
    await loaded;
    assert.deepEqual(events.at(-1), ['room', [4, 3, 2], '<b>local</b>.z64']);
    assert.equal(app.romShareable, true);
    await app.loadCachedRom(hash);
    assert.equal(events.filter(([name]) => name === 'room').length, 1);
    app.endRomLoad();
    app.hideRomLibrary();
    assert.equal(id('romLibrary').open, false);
    net.transport = null;
    const local = nextCall(app, 'refreshRomLibrary');
    app.showRomLibrary();
    await local;
    assert.equal(button().disabled, false);
    const refreshed = nextCall(app, 'refreshRomLibrary');
    await app.loadCachedRom('unknown');
    await refreshed;
    assert.match(messages.at(-1)[1], /no longer available/);
    const launches = [];
    app.LoadEmulator = bytes => launches.push([...bytes]);
    await Promise.all([app.loadCachedRom(hash), app.loadCachedRom(hash)]);
    assert.deepEqual(launches, [[4, 3, 2]]);
    assert.equal(app.romSource, 'browser-cache');
});

test('an unavailable database or a blocked cache never prevents fetching a catalog ROM', async t => {
    const { app, net, w, id, tick, requests, events } = await setup(t, {
        prepare(w) { w.indexedDB = undefined; }
    });
    assert.equal(id('romLibraryStatus').textContent, 'Storage unavailable');
    assert.match(id('romLibraryList').textContent, /upload button/);
    await assert.rejects(app.openRomDatabase(), /unavailable/);
    await app.refreshManagedSaveStates();
    assert.equal(id('saveStateList').textContent, 'Browser storage is unavailable.');
    net.romHash = hash;
    assert.equal(await app.cacheCurrentRom([42]), false);
    assert.equal(await app.hasCachedRomHash(hash), false);
    assert.equal(await app.getCachedRomByHash(hash), null);
    let requested = 0;
    w.navigator.storage = { async persist() { requested++; throw new Error('denied'); } };
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    app.loadRomFromUrl('offline.z64');
    await sent;
    assert.equal(requests[0].url, 'offline.z64');
    requests[0].onerror();
    assert.ok(events.some(([kind, text]) => kind === 'warn' && /could not be cached/.test(text)));
    w.indexedDB = { open() { return {}; } };
    app.loadRomFromUrl('blocked.z64');
    tick(1999);
    assert.equal(requests.length, 1);
    const retried = nextCall(w.XMLHttpRequest.prototype, 'send');
    tick(1);
    await retried;
    assert.equal(requests[1].url, 'blocked.z64');
    assert.equal(requested, 1);
    const write = app.cacheCurrentRom([42]);
    tick(5000);
    assert.equal(await write, false);
});

test('a blank document with no resolvable catalog URL has no source cache key', async t => {
    const { dom, app } = await setup(t);
    dom.reconfigure({ url: 'about:blank' });
    assert.equal(app.absoluteRomUrl(''), '');
    assert.equal(await app.getCachedRomBySourceUrl(''), null);
});

// Native v1 save with a single scheduled event and a terminated event queue.
const stateSize = 16788288 + 1024 + 0x48800;
const romId = 'ABCDEF0123456789'.repeat(2);
let compressedState;
function stateFile(name) {
    if (!compressedState) {
        const bytes = Buffer.alloc(stateSize);
        bytes.write('M64+SAVE\x00\x01\x00\x00' + romId);
        bytes.writeUInt32LE(1, 16788292);
        bytes.writeUInt32LE(0xffffffff, 16788300);
        compressedState = gzipSync(bytes);
    }
    return new File([compressedState], name);
}

async function stateManager(t) {
    const context = await setup(t);
    const { dom, app, data, net, id, w, mod } = context;
    Object.assign(w, { Blob, DecompressionStream, TextDecoder });
    loadScript(dom, 'm64-webui/dist/save-state-file.js');
    app.rom_name = 'demo.z64';
    app.rom_display_name = 'Demo/USA';
    data.beforeEmulatorStarted = false;
    net.romHash = hash;
    const buffer = 128;
    mod.HEAPU8 = new w.Uint8Array(buffer + stateSize);
    mod._netplay_get_state_size = () => stateSize;
    mod._netplay_get_state_buffer = () => buffer;
    mod._netplay_serialize_state = () => {
        mod.HEAPU8.set(Buffer.from(romId), buffer + 12);
        return 1;
    };
    const opened = nextCall(app, 'refreshManagedSaveStates');
    app.openSaveStateManager('save');
    await opened;
    const picker = id('saveStateFile');
    function choose(file) {
        Object.defineProperty(picker, 'files', { configurable: true, value: file ? [file] : [] });
        const done = file && nextCall(app, 'uploadManagedSaveState');
        picker.dispatchEvent(new w.Event('change'));
        return done;
    }
    return { ...context, choose, status: id('saveStateStatus'), upload: id('saveStateUpload') };
}

test('importing and downloading a state preserves the gzip file without replacing or loading a snapshot', async t => {
    const { app, id, w, files, events, tick, choose, upload, status } = await stateManager(t);
    const input = id('saveStateName');
    const list = id('saveStateList');
    const file = stateFile('Demo - First.n64wasm');
    const original = Buffer.from(await file.arrayBuffer());
    let prompts = 0;
    id('saveStateFile').addEventListener('click', () => prompts++);
    upload.click();
    assert.equal(prompts, 1);
    choose();
    assert.equal(upload.disabled, false);
    assert.match(status.textContent, /Choose a trusted/);
    const imported = choose(file);
    assert.equal(upload.disabled, true);
    assert.match(status.textContent, /Checking save state/);
    await choose(file);
    await imported;
    assert.equal(upload.disabled, false);
    assert.match(status.textContent, /State added.*Select Load/);
    assert.equal(list.querySelector('strong').textContent, 'First');
    assert.equal(events.some(([name]) => name === 'unserialize'), false);
    assert.equal(files.has('/savestate.gz'), false);

    tick(1);
    input.value = '  New: checkpoint  ';
    await choose(file);
    assert.equal(input.value, '');
    const saved = await app.managedSaveStates(false);
    assert.deepEqual(Array.from(saved, state => state.name), ['New: checkpoint', 'First']);
    assert.deepEqual(Buffer.from(saved[1].bytes), original);
    const downloads = [];
    w.saveAs = (blob, name) => downloads.push({ blob, name });
    list.querySelector('.btn-outline-light').click();
    assert.equal(downloads[0].name, 'Demo_USA - New_ checkpoint.n64wasm');
    assert.equal(downloads[0].blob.type, 'application/octet-stream');
    assert.deepEqual(Buffer.from(await downloads[0].blob.arrayBuffer()), original);
    const refreshed = nextCall(app, 'refreshManagedSaveStates');
    app.openSaveStateManager('load');
    await refreshed;
    assert.equal(id('saveStateCreate').hidden, true);
    assert.equal(id('saveStateManager').open, true);
    const loaded = nextCall(app, 'loadManagedSaveState');
    list.querySelector('.btn-primary').click();
    await loaded;
    assert.deepEqual(Buffer.from(files.get('/savestate.gz')), original);
    assert.equal(events.filter(([name]) => name === 'unserialize').length, 1);
});

test('import rejects unreadable, damaged, busy and mismatched states without disturbing local saves', async t => {
    const { app, id, w, mod, files, tick, choose, status, upload } = await stateManager(t);
    const file = stateFile('Checkpoint.gz');
    await choose(file);
    tick(1);
    const input = id('saveStateName');
    input.value = 'Retry';
    const unreadable = new File(['unavailable'], 'Broken.gz');
    unreadable.arrayBuffer = async () => { throw new w.DOMException('', 'NotReadableError'); };
    await choose(unreadable);
    assert.equal(status.textContent, 'Could not import the save state.');
    assert.equal(status.hasAttribute('data-error'), true);
    await choose(new File(['not gzip'], 'Damaged.gz'));
    assert.match(status.textContent, /Invalid or damaged/);
    mod._netplay_serialize_state = () => 0;
    await choose(file);
    assert.match(status.textContent, /emulator is busy/);
    mod._netplay_serialize_state = () => {
        mod.HEAPU8.set(Buffer.from('F'.repeat(32)), mod._netplay_get_state_buffer() + 12);
        return 1;
    };
    await choose(file);
    assert.match(status.textContent, /different game or ROM version/);
    assert.equal(input.value, 'Retry');
    assert.equal(upload.disabled, false);
    assert.equal(files.has('/savestate.gz'), false);
    assert.deepEqual(Array.from(await app.managedSaveStates(false), state => state.name), ['Checkpoint']);
});

test('import rechecks game identity and host permission after file selection and async validation', async t => {
    const { app, net, choose, upload, status } = await stateManager(t);
    const file = stateFile('slot.gz');
    const reading = choose(file);
    net.romHash = 'b'.repeat(64);
    await reading;
    assert.match(status.textContent, /game changed/);
    assert.equal(upload.disabled, false);
    net.transport = {};
    net.role = 'guest';
    await choose(file);
    assert.match(status.textContent, /Only the host/);
    assert.equal(upload.disabled, true);
    net.role = 'host';
    await app.refreshManagedSaveStates();
    assert.equal(upload.disabled, false);
    const pending = choose(file);
    app.beginRomLoad();
    await pending;
    assert.match(status.textContent, /game changed/);
    assert.equal(upload.disabled, true);
    assert.equal((await app.managedSaveStates(true)).length, 0);
});

test('the state manager isolates typing, saves a snapshot under a bounded name, and confirms deletion', async t => {
    const { app, data, id, w, tick, files, events, document, messages } = await setup(t);
    const input = id('saveStateName');
    const list = id('saveStateList');
    const initial = nextCall(app, 'refreshManagedSaveStates');
    app.openSaveStateManager('load');
    await initial;
    assert.equal(id('saveStateCreate').hidden, true);
    assert.match(list.textContent, /No save states on this device/);
    app.saveManagedState();
    assert.ok(!events.some(([name]) => name === 'serialize'));
    app.toggleSaveStateManager();
    assert.equal(id('saveStateManager').open, false);
    data.beforeEmulatorStarted = false;
    app.rom_name = 'game.z64';
    const opened = nextCall(app, 'refreshManagedSaveStates');
    app.openSaveStateManager('save');
    tick(0);
    await opened;
    assert.equal(document.activeElement, input);
    assert.match(list.textContent, /No save states for this game/);
    const escaped = [];
    for (const type of ['keydown', 'keypress', 'keyup']) {
        document.addEventListener(type, () => escaped.push(type));
        input.dispatchEvent(new w.KeyboardEvent(type, { key: 'd', bubbles: true }));
    }
    assert.deepEqual(escaped, []);
    input.value = '  ' + 'x'.repeat(45);
    app.saveManagedState();
    assert.equal(app.pendingManagedStateName, 'x'.repeat(40));
    assert.equal(input.value, '');
    assert.deepEqual(events.at(-1), ['serialize']);
    const snapshot = new w.Uint8Array([1, 0, 255]);
    files.set('/savestate.gz', snapshot);
    const stored = nextCall(app, 'storeManagedSaveState');
    app.SaveStateEvent();
    await stored;
    assert.equal(app.pendingManagedStateName, '');
    snapshot.fill(7);
    assert.deepEqual(messages.at(-1), ['info', 'State saved']);
    tick(1);
    app.saveManagedState();
    assert.equal(app.pendingManagedStateName, new w.Date().toLocaleString());
    await app.storeManagedSaveState([2, 3], 'Second');
    const states = await app.managedSaveStates(false);
    assert.deepEqual(Array.from(states, state => state.name), ['Second', 'x'.repeat(40)]);
    assert.deepEqual([...states[1].bytes], [1, 0, 255]);
    const remove = list.querySelector('.btn-outline-danger');
    w.confirm = () => false;
    remove.click();
    assert.equal((await app.managedSaveStates(false)).length, 2);
    w.confirm = () => true;
    const removed = nextCall(app, 'deleteManagedSaveState');
    remove.click();
    await removed;
    assert.deepEqual(Array.from(await app.managedSaveStates(false), state => state.name), ['x'.repeat(40)]);
    assert.equal(list.querySelector('strong').textContent, 'x'.repeat(40));
});

test('managed state loading rejects unrelated data, guest commands, emulator and room failures', async t => {
    const { app, data, id, net, files, mod, messages, w } = await setup(t);
    const db = await app.openRomDatabase();
    await put(db, 'N64WASMSTATES', [1], 'raw');
    await put(db, 'N64WASMSTATES', { kind: 'savestate' }, 'missing');
    await put(db, 'N64WASMSTATES', { kind: 'savestate', bytes: [1] }, 'unidentified');
    await assert.rejects(app.loadManagedSaveState('unidentified'), /no longer cached/);
    await put(db, 'N64WASMSTATES', null, 'empty');
    for (const key of ['empty', 'raw', 'missing', 'unknown'])
        await assert.rejects(app.loadManagedSaveState(key), /invalid/);
    data.beforeEmulatorStarted = false;
    await app.deleteManagedSaveState('unidentified');
    net.romHash = hash;
    app.rom_display_name = 'Local';
    app.romSourceUrl = 'https://unit.invalid/g.v64';
    await app.storeManagedSaveState([0, 255, 1], 'level');
    const [{ key }] = await app.managedSaveStates(false);
    net.romHash = 'b'.repeat(64);
    assert.equal((await app.managedSaveStates(false)).length, 0);
    await assert.rejects(app.loadManagedSaveState(key), /does not belong/);
    assert.equal(files.has('/savestate.gz'), false);
    net.romHash = hash;
    net.transport = {};
    net.role = 'guest';
    await app.refreshManagedSaveStates();
    assert.equal(id('saveStateList').querySelector('button').disabled, true);
    await assert.rejects(app.loadManagedSaveState(key), /Only the room host/);
    assert.equal(files.has('/savestate.gz'), false);
    net.role = 'host';
    mod._neil_unserialize = () => 0;
    await assert.rejects(app.loadManagedSaveState(key), /emulator could not load/);
    assert.deepEqual([...files.get('/savestate.gz')], [0, 255, 1]);
    mod._neil_unserialize = () => 1;
    net.synchronizeManagedState = () => false;
    await assert.rejects(app.loadManagedSaveState(key), /could not be synchronized/);
    net.synchronizeManagedState = () => true;
    await app.loadManagedSaveState(key);
    assert.deepEqual(messages.at(-1), ['info', 'State loaded for the room']);
    net.transport = null;
    await app.refreshManagedSaveStates();
    const load = id('saveStateList').querySelector('button');
    const loaded = nextCall(app, 'loadManagedSaveState');
    load.click();
    await loaded;
    assert.deepEqual(messages.at(-1), ['info', 'State loaded']);
    mod._neil_unserialize = () => 0;
    const failed = nextCall(app, 'loadManagedSaveState');
    load.click();
    await assert.rejects(failed, /emulator could not load/);
    assert.match(messages.at(-1)[1], /emulator could not load/);
    // MEMFS errors may have an errno but no printable message.
    w.FS.writeFile = () => { throw Object.assign(new Error(), { code: 'ENOSPC' }); };
    const noSpace = nextCall(app, 'loadManagedSaveState');
    load.click();
    await assert.rejects(noSpace, { code: 'ENOSPC' });
    assert.deepEqual(messages.at(-1), ['error', 'Could not load that state']);
});

test('startup save requires its cached ROM and applies once only after the emulator reports ready', async t => {
    const { app, net, mod, files, messages, events, tick, id } = await setup(t);
    await app.storeManagedSaveState([1]);
    let [state] = await app.managedSaveStates(true);
    assert.equal(state.romKey, 'unknown-rom');
    await assert.rejects(app.loadManagedSaveState(state.key), /no longer cached/);
    net.romHash = hash;
    app.rom_name = 'game.z64';
    tick(1);
    await app.storeManagedSaveState([2, 0], 'start');
    [state] = await app.managedSaveStates(true);
    await assert.rejects(app.loadManagedSaveState(state.key), /no longer cached/);
    await app.cacheCurrentRom([9, 10]);
    app.beginRomLoad();
    await assert.rejects(app.loadManagedSaveState(state.key), /already in progress/);
    app.endRomLoad();
    app.LoadEmulator = async bytes => {
        assert.deepEqual([...bytes], [9, 10]);
        app.endRomLoad();
        return true;
    };
    await app.loadManagedSaveState(state.key);
    assert.equal(id('saveStateManager').open, false);
    assert.equal(app.romSource, 'browser-cache');
    mod.print('Emulator preparing');
    tick(500);
    assert.equal(files.has('/savestate.gz'), false);
    mod.print(started);
    tick(499);
    assert.equal(files.has('/savestate.gz'), false);
    tick(1);
    assert.deepEqual([...files.get('/savestate.gz')], [2, 0]);
    assert.deepEqual(messages.at(-1), ['info', 'start loaded']);
    app.applyPendingManagedState();
    mod.print(started);
    tick(500);
    assert.equal(events.filter(([name]) => name === 'unserialize').length, 1);
    await app.loadManagedSaveState(state.key);
    mod._neil_unserialize = () => 0;
    app.applyPendingManagedState();
    assert.equal(app.pendingManagedState, null);
    assert.match(messages.at(-1)[1], /could not be loaded/);
    app.LoadEmulator = async () => false;
    await app.loadManagedSaveState(state.key);
    assert.equal(app.pendingManagedState, null);
});

test('a delayed save stays with the game that wrote it and a new game starts without its SRAM', async t => {
    const { app, mod, files, data, tick, w } = await setup(t);
    data.beforeEmulatorStarted = false;
    app.rom_name = 'original.z64';
    app.showEmulatorCanvas();
    const path = '/game.savememory';
    files.set(path, new w.Uint8Array([1, 2]));
    const saved = nextCall(app, 'SaveSram');
    mod.print('writing game.savememory');
    app.beginRomLoad('Switch');
    app.rom_name = 'next.z64';
    await app.LoadSram();
    assert.equal(files.has(path), false);
    app.showEmulatorCanvas();
    app.endRomLoad();
    files.set(path, new w.Uint8Array([3, 4]));
    tick(100);
    assert.equal(await saved, true);
    await app.LoadSram();
    assert.equal(files.has(path), false);
    app.rom_name = 'original.z64';
    await app.LoadSram();
    assert.deepEqual([...files.get(path)], [1, 2]);
});

test('rejecting an unsupported replacement preserves the running game identity', async t => {
    const { app, data } = await setup(t);
    data.beforeEmulatorStarted = false;
    app.rom_name = 'original.z64';
    app.rom_display_name = 'Original';
    app.beginRomLoad('Switch');
    app.rom_name = 'other.zip';
    app.rom_display_name = 'Other';
    assert.equal(await app.replaceEmulatorRom(new Uint8Array()), false);
    assert.equal(app.rom_name, 'original.z64');
    assert.equal(app.rom_display_name, 'Original');
});

test('legacy save handlers tolerate IndexedDB being disabled', async t => {
    const { app, w, data, messages } = await setup(t);
    w.indexedDB = undefined;
    app.findInDatabase();
    app.saveToDatabase(new w.Uint8Array([1]));
    assert.equal(data.noLocalSave, true);
    assert.deepEqual(messages, [['error', 'Could not save state']]);
});

test('legacy saves use ROM-specific keys and SRAM writes wait for the core notification', async t => {
    const { app, mod, data, w, tick, files, messages } = await setup(t);
    app.rom_name = 'rom.v64';
    files.set('/game.savememory', new w.Uint8Array([1, 255]));
    const sram = nextCall(app, 'SaveSram');
    mod.print('writing game.savememory');
    tick(99);
    const db = await app.openRomDatabase();
    const get = key => complete(db.transaction('N64WASMSTATES').objectStore('N64WASMSTATES').get(key));
    assert.equal(await get('rom.v64.sram'), undefined);
    tick(1);
    assert.equal(await sram, true);
    assert.deepEqual([...await get('rom.v64.sram')], [1, 255]);
    const toasts = [];
    app.showToast = text => toasts.push(text);
    app.saveStateLocal();
    assert.equal(data.noLocalSave, true);
    files.set('/savestate.gz', new w.Uint8Array([0, 255]));
    const saved = nextCall(app, 'showToast');
    app.SaveStateEvent();
    await saved;
    assert.equal(data.noLocalSave, false);
    assert.deepEqual([...await get('rom.v64')], [0, 255]);
    assert.deepEqual(messages.at(-1), ['info', 'State Saved']);
    assert.deepEqual(toasts, ['State Saved']);
    for (const load of [() => app.loadStateLocal(), () => app.loadCloud()]) {
        files.delete('/savestate.gz');
        const loaded = nextCall(mod, '_neil_unserialize');
        load();
        await loaded;
        assert.deepEqual([...files.get('/savestate.gz')], [0, 255]);
    }
    data.noLocalSave = true;
    const opened = [];
    const open = w.indexedDB.open.bind(w.indexedDB);
    w.indexedDB.open = (...args) => {
        const request = open(...args);
        opened.push(complete(request));
        return request;
    };
    app.findInDatabase();
    const connection = await opened.pop();
    await complete(connection.transaction('N64WASMSTATES', 'readwrite'));
    connection.close();
    assert.equal(data.noLocalSave, false);
});

for (const failure of ['missing', 'denied getter', 'denied open']) {
    test(`IndexedDB ${failure}: local saves stay unavailable until storage recovers`, async t => {
        let factory;
        const { app, data, w, files, messages, events, id } = await setup(t, { prepare(w) {
            factory = w.indexedDB;
            const denied = () => { throw new w.DOMException('Access denied', 'SecurityError'); };
            if (failure === 'missing') {
                w.indexedDB = undefined;
            } else if (failure === 'denied getter') {
                Object.defineProperty(w, 'indexedDB', { configurable: true, get: denied });
            } else {
                w.indexedDB = { open: denied };
            }
        } });
        assert.equal(id('romLibraryStatus').textContent, 'Storage unavailable');
        await assert.rejects(app.openRomDatabase(), failure === 'missing' ?
            /unavailable/ : { name: 'SecurityError' });

        app.rom_name = 'failed.z64';
        const previous = new w.Uint8Array([0, 255]);
        files.set('/game.savememory', previous);
        files.set('/savestate.gz', new w.Uint8Array([4, 5]));
        const toasts = [];
        app.showToast = text => toasts.push(text);
        app.findInDatabase();
        app.saveStateLocal();
        app.SaveStateEvent();
        app.loadStateLocal();
        assert.equal(await app.SaveSram(), false);
        await assert.rejects(app.LoadSram());
        assert.equal(files.get('/game.savememory'), previous);
        assert.equal(data.noLocalSave, true);
        assert.deepEqual(messages, [['error', 'Could not save state'], ['error', 'error loading from db']]);
        assert.deepEqual(toasts, []);
        assert.ok(!events.some(([kind]) => kind === 'unserialize'));

        Object.defineProperty(w, 'indexedDB', { configurable: true, value: factory });
        const db = await app.openRomDatabase();
        t.after(() => db.close());
        await app.refreshRomLibrary();
        assert.equal(id('romLibraryStatus').textContent, 'Ready for your ROMs');
    });
}

test('a pending legacy save belongs to its original game and never enables loading for the next ROM', async t => {
    const { app, data, w } = await setup(t);
    const db = await app.openRomDatabase();
    app.rom_name = 'first.z64';
    const saved = Promise.withResolvers();
    app.showToast = saved.resolve;
    app.saveToDatabase(new w.Uint8Array([7, 8]));
    app.rom_name = 'second.z64';
    await saved.promise;
    assert.equal(data.noLocalSave, true);
    const get = key => complete(db.transaction('N64WASMSTATES').objectStore('N64WASMSTATES').get(key));
    assert.deepEqual([...await get('first.z64')], [7, 8]);
    assert.equal(await get('second.z64'), undefined);
});

test('a legacy save aborted after put succeeds never enables loading or reports success', async t => {
    const { app, data, w, messages, files } = await setup(t);
    const db = await app.openRomDatabase();
    const open = w.indexedDB.open.bind(w.indexedDB);
    w.indexedDB.open = (...args) => {
        const request = open(...args);
        request.addEventListener('success', () => {
            const connection = request.result;
            t.after(() => connection.close());
            const transaction = connection.transaction.bind(connection);
            connection.transaction = (...params) => {
                const tx = transaction(...params);
                const store = tx.objectStore('N64WASMSTATES');
                const put = store.put.bind(store);
                store.put = (...args) => {
                    const write = put(...args);
                    write.addEventListener('success', () => tx.abort());
                    return write;
                };
                return tx;
            };
        });
        return request;
    };
    app.rom_name = 'abort.z64';
    const toasts = [];
    app.showToast = text => toasts.push(text);
    files.set('/savestate.gz', new w.Uint8Array([0, 255]));
    const failed = nextCall(w.toastr, 'error');
    app.saveStateLocal();
    app.SaveStateEvent();
    await failed;
    assert.equal(data.noLocalSave, true);
    assert.deepEqual(messages, [['error', 'Could not save state']]);
    assert.deepEqual(toasts, []);
    const store = db.transaction('N64WASMSTATES').objectStore('N64WASMSTATES');
    assert.equal(await complete(store.get(app.rom_name)), undefined);
});

test('a synchronous cursor failure leaves legacy local saves unavailable', async t => {
    const { app, data, w, events } = await setup(t);
    const db = await app.openRomDatabase();
    const original = w.indexedDB.open.bind(w.indexedDB);
    const observed = Promise.withResolvers();
    w.indexedDB.open = (...args) => {
        const request = original(...args);
        request.addEventListener('success', () => {
            const connection = request.result;
            t.after(() => connection.close());
            const transaction = connection.transaction.bind(connection);
            connection.transaction = (...params) => {
                const tx = transaction(...params);
                const open = tx.objectStore.bind(tx);
                tx.objectStore = name => {
                    const store = open(name);
                    tx.abort();
                    observed.resolve();
                    return store;
                };
                return tx;
            };
        });
        return request;
    };
    app.rom_name = 'cursor.z64';
    await put(db, 'N64WASMSTATES', [1], app.rom_name);
    data.noLocalSave = true;
    app.findInDatabase();
    await observed.promise;
    assert.equal(data.noLocalSave, true);
    assert.ok(events.some(([kind, message]) => kind === 'log' && message === 'error reading keys'));
});

test('database deletion invalidates the cached connection without reporting a cache hit', async t => {
    const { app, w, messages, events } = await setup(t);
    const deleted = nextCall(w.toastr, 'error');
    app.clearDatabase();
    await deleted;
    assert.equal(messages.at(-1)[1], 'Database deleted successfully');
    assert.equal((await w.indexedDB.databases()).length, 0);
    assert.equal(await app.hasCachedRomHash(hash), false);
    assert.ok(events.some(([level, text]) => level === 'warn' && text === 'Browser ROM cache unavailable'));
});

test('database open failures resolve SRAM writes as failed, reject reads and notify legacy state users', async t => {
    const { app, w, files, messages, data } = await setup(t);
    files.set('/game.savememory', new w.Uint8Array([1]));
    w.indexedDB = {
        open() {
            const request = {};
            queueMicrotask(() => request.onerror({ target: request }));
            return request;
        },
        deleteDatabase() {
            const request = {};
            queueMicrotask(() => request.onerror());
            return request;
        }
    };
    assert.equal(await app.SaveSram(), false);
    await assert.rejects(app.LoadSram());
    app.findInDatabase();
    app.saveToDatabase([1]);
    app.loadStateLocal();
    app.clearDatabase();
    await Promise.resolve();
    assert.equal(data.noLocalSave, true);
    assert.deepEqual(messages, [
        ['error', 'Could not save state'], ['error', 'error loading from db'], ['error', 'Error deleting database']
    ]);
});

test('Docker authentication filters save types, orders newest first, and forgets rejected credentials', async t => {
    const { w, data, app, tick, id, document, localStorage, messages } = await setup(t, { docker: true });
    const urls = [];
    let result = 'denied';
    w.$.get = async url => {
        urls.push(url);
        if (url.startsWith('api/Login?')) return result;
        return [
            { Name: 'old.n64wasm', Date: '2020-01-02T03:04:05' },
            { Name: 'other.sram', Date: '2022-01-02T03:04:05' },
            { Name: 'rom.n64wasm', Date: '2021-01-02T03:04:05' }
        ];
    };
    app.loginModal();
    tick(500);
    assert.equal(document.activeElement, id('txtPassword'));
    data.password = 'test';
    await app.loginSubmit();
    assert.equal(localStorage['n64wasm-password'], '');
    assert.equal(data.loggedIn, false);
    assert.deepEqual(messages.at(-1), ['error', 'Login Failed']);
    app.rom_name = 'rom';
    data.password = 'unit';
    result = 'Success';
    const submit = nextCall(app, 'loginSubmit');
    const press = code => id('txtPassword').dispatchEvent(new w.KeyboardEvent('keypress', { keyCode: code, cancelable: true }));
    assert.equal(press(32), true);
    assert.equal(press(13), false);
    await submit;
    assert.deepEqual(urls, ['api/Login?password=test', 'api/Login?password=unit', 'api/GetSaveStates?password=unit']);
    assert.equal(localStorage['n64wasm-password'], 'unit');
    assert.equal(data.loggedIn, true);
    assert.equal(data.noCloudSave, false);
    assert.deepEqual(data.n64SaveStates.map(s => s.Name), ['rom.n64wasm', 'old.n64wasm']);
    assert.equal(data.n64SaveStates[0].Date.getSeconds(), 5);
    app.logout();
    assert.equal(data.loggedIn, false);
    assert.equal(localStorage['n64wasm-password'], '');
});

test('silent login and binary cloud saves respect response state, error and startup delay', async t => {
    const { app, data, mod, requests, files, events, messages, tick, w } = await setup(t, {
        docker: true, storage: { 'n64wasm-password': 'unit' }, prepare(w) {
            w.$.get = async url => url.startsWith('api/Login?') ? 'Success' : [];
        }
    });
    assert.equal(data.loggedIn, true);
    const refreshed = nextCall(app, 'postLoginProcess');
    app.configureEmulator();
    await refreshed;
    assert.equal(data.loggedIn, true);
    app.rom_name = 'rom';
    const bytes = new w.Uint8Array([0, 255, 7]);
    files.set('/savestate.gz', bytes);
    app.saveCloud();
    assert.deepEqual(events.at(-1), ['serialize']);
    const toasts = [];
    app.showToast = text => toasts.push(text);
    app.SaveStateEvent();
    const req = requests.shift();
    assert.equal(req.url, 'api/SendStaveState?name=rom.n64wasm&password=unit&emulator=n64');
    assert.equal(req.method, 'POST');
    assert.deepEqual([...req.body], [0, 255, 7]);
    req.readyState = 2;
    req.onreadystatechange();
    assert.equal(data.noCloudSave, true);
    req.readyState = 4;
    req.response = '\"Success\"';
    req.onreadystatechange();
    assert.equal(data.noCloudSave, false);
    assert.deepEqual(toasts, ['Cloud State Saved']);
    app.SaveStateEvent();
    Object.assign(requests.shift(), { readyState: 4, response: '\"Error\"' }).onreadystatechange();
    assert.deepEqual(messages.at(-1), ['error', 'Error Saving Cloud Save']);
    app.showToast = () => { throw new Error('core is no longer available'); };
    app.SaveStateEvent();
    Object.assign(requests.shift(), { readyState: 4, response: '"Success"' }).onreadystatechange();
    assert.deepEqual(messages.at(-1), ['error', 'Error Loading Cloud Save']);
    app.loadSavestateAfterBoot = true;
    mod.print(started);
    tick(499);
    assert.equal(requests.length, 0);
    tick(1);
    const download = requests.shift();
    assert.equal(download.method, 'GET');
    assert.equal(download.url, 'api/LoadStaveState?name=rom.n64wasm&password=unit');
    download.response = new w.Uint8Array([4, 0, 9]).buffer;
    download.onload();
    assert.deepEqual([...files.get('/savestate.gz')], [4, 0, 9]);
    assert.deepEqual(events.at(-1), ['unserialize']);
    app.loadCloud();
    requests.shift().onload();
    assert.deepEqual(messages.at(-1), ['error', 'Error Loading Cloud Save']);
    app.loadCloud();
    w.FS.writeFile = () => { throw new Error('out of memory'); };
    Object.assign(requests.shift(), { response: bytes.buffer }).onload();
    assert.deepEqual(messages.at(-1), ['error', 'Error Loading Cloud Save']);
    w.$.get = async () => 'denied';
    app.logout();
    await app.loginSilent();
    assert.equal(data.loggedIn, false);
});

test('canvas zoom is bounded, fullscreen uses the available API, and pointer capture is gated', async t => {
    const { app, data, id, document, events } = await setup(t);
    const canvas = id('canvas');
    for (let i = 0; i < 5; i++) app.zoomIn();
    assert.equal(id('canvasDiv').style.getPropertyValue('--emulator-size'), '100%');
    for (let i = 0; i < 7; i++) app.zoomOut();
    assert.equal(id('canvasDiv').style.getPropertyValue('--emulator-size'), '50%');
    app.fullscreen();
    assert.deepEqual(events.at(-1), ['log', 'full screen failed']);
    const calls = [];
    for (const method of ['mozRequestFullScreen', 'webkitRequestFullScreen', 'requestFullscreen']) {
        canvas[method] = () => calls.push(method);
        app.fullscreen();
        assert.deepEqual(calls.splice(0), [method]);
    }
    app.configureEmulator();
    app.configureEmulator();
    canvas.mozRequestPointerLock = () => calls.push('legacy');
    canvas.click();
    assert.deepEqual(calls, []);
    data.mouseMode = true;
    canvas.click();
    assert.deepEqual(calls, ['legacy']);
    canvas.requestPointerLock = () => calls.push('current');
    canvas.click();
    document.pointerLockElement = canvas;
    canvas.click();
    assert.deepEqual(calls, ['legacy', 'current']);
});

test('mobile setup moves the game canvas and reopens the hidden menu on touch', async t => {
    const { app, w, id, files, data, mod } = await setup(t, { prepare(w) {
        Object.defineProperty(w.navigator, 'userAgent', { configurable: true, value: 'iPhone OS 17_1 like Mac OS X' });
    } });
    assert.equal(app.iosVersion, 17);
    assert.equal(app.mobileMode, true);
    app.WriteConfigFile();
    assert.equal(files.get('config.txt').trim().split('\r\n').at(-3), '1');
    const handlers = {};
    w.nipplejs = { create: () => ({ on(name, fn) { handlers[name] = fn; } }) };
    app.configureEmulator();
    assert.equal(id('canvas').parentElement, id('mobileCanvas'));
    assert.equal(id('applicationShell').style.display, 'none');
    app.hideMobileMenu();
    assert.equal(id('mobileButtons').style.display, 'none');
    id('menuDiv').dispatchEvent(new w.Event('touchstart'));
    assert.equal(id('mobileButtons').style.display, 'block');
    data.beforeEmulatorStarted = false;
    app.showEmulatorCanvas();
    mod._neilGetAudioWritePosition = () => 0;
    app.setRemainingAudio = mod.cwrap('neil_set_buffer_remaining');
    app.hideMobileMenu();
    assert.equal(escapeKey(w, id('canvas')).defaultPrevented, true);
    assert.equal(id('mobileButtons').style.display, 'block');
    assert.equal(id('focusMobilePause').title, 'Resume');
    id('focusMobilePause').click();
    assert.equal(id('mobileButtons').style.display, 'none');
    assert.equal(mod.preMainLoop(), true);
    Object.defineProperty(w.navigator, 'userAgent', { value: 'iPad' });
    w.innerWidth = 480;
    app.detectMobile();
    assert.equal(app.mobileMode, true);
});

test('loading and error recovery still release controls without the optional progress and library UI', async t => {
    const { app, data, id, w } = await setup(t);
    data.moduleInitializing = false;
    data.beforeEmulatorStarted = false;
    for (const name of ['romLoadingLog', 'romLoadingElapsed', 'romLoadingTitle', 'romLoadingDismiss',
        'romLoadingPercent', 'romLoadingMessage', 'romLoadingDetail', 'btnPlayGame', 'romLibraryHeading',
        'romLibraryStatus', 'saveStateManagerTitle',
        'saveStateCreate', 'buttonsModalTitle']) id(name).remove();
    app.showSettingsModal();
    assert.equal(data.remapOptions, true);
    const rendered = nextCall(app, 'refreshManagedSaveStates');
    app.openSaveStateManager('load');
    await rendered;
    assert.equal(id('saveStateManager').open, true);
    app.showRomLibrary();
    app.hideRomLibrary();
    assert.equal(id('romLibrary').open, false);
    assert.equal(app.beginRomLoad('Reading…'), true);
    app.updateGameBootProgress('Loading', 80);
    assert.equal(id('romLoadingProgress').style.width, '80%');
    app.endRomLoad();
    id('romLoadingProgress').remove();
    app.beginRomLoad('Retrying');
    app.failRomLoad('read failed');
    assert.equal(id('romLoadingOverlay').dataset.state, 'error');
    id('romLoadingOverlay').remove();
    id('romLibraryList').remove();
    delete w.toastr;
    assert.equal(app.beginRomLoad('Retrying'), true);
    app.failRomLoad('unavailable');
    app.dismissLoadingStatus();
    assert.equal(data.lblError, 'unavailable');
    assert.equal(id('btnUploadRom').disabled, false);
    assert.equal(app.romLoadInProgress, false);
    await app.refreshRomLibrary();
    assert.equal(id('romLibrary').open, false);
});

test('a blocked schema upgrade completes once the other tab releases its handle', async t => {
    let blocked = 0;
    const { app, id } = await setup(t, { async prepare(w) {
        const request = w.indexedDB.open('N64WASMDB', 2);
        request.onupgradeneeded = () => {
            const db = request.result;
            db.createObjectStore('N64WASMSTATES');
            db.createObjectStore('N64WASMROMS', { keyPath: 'hash' }).createIndex('sourceUrl', 'sourceUrl');
            db.createObjectStore('N64WASMROMLIBRARY', { keyPath: 'hash' });
        };
        const old = await complete(request);
        w.console.warn = message => {
            if (message.includes('blocked')) {
                blocked++;
                old.close();
            }
        };
    } });
    assert.equal(blocked, 1);
    assert.equal((await app.openRomDatabase()).version, 3);
    assert.equal(id('romLibraryStatus').textContent, 'Ready for your ROMs');
});

test('a failed database open is not memoized; catalog downloads can start before caching recovers', async t => {
    let factory;
    const { w, id, app, data, requests, events } = await setup(t, { prepare(w) {
        factory = w.indexedDB;
        w.indexedDB = { open() {
            const request = { error: new w.DOMException('denied', 'SecurityError') };
            queueMicrotask(() => request.onerror());
            return request;
        } };
    } });
    assert.equal(id('romLibraryStatus').textContent, 'Storage unavailable');
    assert.equal(app.romDbPromise, null);
    assert.ok(events.some(([name, text]) => name === 'warn' && text.includes('save database')));
    w.indexedDB = factory;
    const db = await app.openRomDatabase();
    t.after(() => db.close());
    await app.refreshRomLibrary();
    assert.equal(id('romLibraryStatus').textContent, 'Ready for your ROMs');
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    app.beginRomLoad();
    data.moduleInitializing = false;
    app.loadRomFromUrl('a.z64', 'A', 'catalog', true);
    await sent;
    assert.equal(requests[0].url, 'a.z64');
    assert.equal(app.romSource, 'catalog');
});

test('aborted IndexedDB reads do not leak partial ROMs, lists, counts or stale states', async t => {
    const { app, net, id, messages, w, files } = await setup(t);
    const db = await app.openRomDatabase();
    net.romHash = hash;
    await app.cacheCurrentRom([1, 2]);
    await app.storeManagedSaveState([3, 4], 'test');
    const [state] = await app.managedSaveStates(false);
    const transaction = db.transaction.bind(db);
    db.transaction = (...args) => {
        const tx = transaction(...args);
        queueMicrotask(() => tx.abort());
        return tx;
    };
    assert.equal(await app.getCachedRomByHash(hash), null);
    assert.equal(await app.hasCachedRomHash(hash), false);
    assert.equal(await app.getCachedRomBySourceUrl('g.z64'), null);
    await assert.rejects(app.listCachedRoms(), { name: 'AbortError' });
    await assert.rejects(app.backfillRomLibrary(), { name: 'AbortError' });
    await assert.rejects(app.managedSaveStates(true), { name: 'AbortError' });
    await assert.rejects(app.loadManagedSaveState(state.key), { name: 'AbortError' });
    assert.equal(files.has('/savestate.gz'), false);
    assert.equal(await app.cacheCurrentRom([8]), false);
    files.set('/savestate.gz', new w.Uint8Array([9]));
    app.pendingManagedStateName = 'new save';
    const failed = nextCall(w.toastr, 'error');
    app.SaveStateEvent();
    await failed;
    assert.deepEqual(messages.at(-1), ['error', 'Could not save state']);
    w.confirm = () => true;
    const rejected = nextCall(w.toastr, 'error');
    id('saveStateList').querySelector('.btn-outline-danger').click();
    await rejected;
    assert.deepEqual(messages.at(-1), ['error', 'Could not delete that state']);
    db.transaction = transaction;
    assert.deepEqual([...(await app.getCachedRomByHash(hash)).bytes], [1, 2]);
    assert.deepEqual(Array.from(await app.managedSaveStates(false), item => item.name), ['test']);
});

test('a failed metadata backfill can be retried without damaging the original ROM bytes', async t => {
    const { app } = await setup(t);
    const db = await app.openRomDatabase();
    await put(db, 'N64WASMROMS', { hash, bytes: new Uint8Array([5, 8]) });
    const transaction = db.transaction.bind(db);
    db.transaction = (...args) => {
        const tx = transaction(...args);
        if (tx.mode === 'readwrite') queueMicrotask(() => tx.abort());
        return tx;
    };
    await assert.rejects(app.listCachedRoms());
    db.transaction = transaction;
    const [game] = await app.listCachedRoms();
    assert.equal(game.size, 2);
    assert.equal(game.fileName, 'game.z64');
    assert.deepEqual([...(await app.getCachedRomByHash(hash)).bytes], [5, 8]);
    await put(db, 'N64WASMROMS', { hash: 'missing' });
    const entries = await app.backfillRomLibrary();
    assert.equal(entries.find(game => game.hash === 'missing').size, 0);
    assert.equal(await app.getCachedRomByHash('missing'), null);
});

test('aborted SRAM and legacy save requests preserve the previous save and report read failures', async t => {
    const { w, app, files, messages, events } = await setup(t);
    const db = await app.openRomDatabase();
    app.rom_name = 'g.z64';
    await put(db, 'N64WASMSTATES', [9], 'g.z64.sram');
    files.set('/game.savememory', new w.Uint8Array([3]));
    const original = w.indexedDB.open.bind(w.indexedDB);
    const connections = [];
    w.indexedDB.open = (...args) => {
        const request = original(...args);
        request.addEventListener('success', () => {
            const connection = request.result;
            connections.push(connection);
            const transaction = connection.transaction.bind(connection);
            connection.transaction = (...params) => {
                const tx = transaction(...params);
                queueMicrotask(() => tx.abort());
                return tx;
            };
        });
        return request;
    };
    assert.equal(await app.SaveSram(), false);
    await assert.rejects(app.LoadSram());
    assert.deepEqual([...files.get('/game.savememory')], [3]);
    const failed = nextCall(w.toastr, 'error');
    app.loadFromDatabase();
    await failed;
    assert.deepEqual(messages.at(-1), ['error', 'error getting rom from store']);
    app.saveToDatabase([0, 1]);
    const logged = nextCall(w.console, 'log');
    await logged;
    assert.ok(events.some(([level, text]) => level === 'log' && text === 'error adding data'));
    for (const connection of connections) connection.close();
    const old = await complete(db.transaction('N64WASMSTATES').objectStore('N64WASMSTATES').get('g.z64.sram'));
    assert.deepEqual(old, [9]);
});

test('legacy managed records recover by ROM key, with missing labels, filenames and source URLs', async t => {
    const { app, files, messages, id, net, data } = await setup(t);
    const db = await app.openRomDatabase();
    await put(db, 'N64WASMROMS', { hash, bytes: [11] });
    await put(db, 'N64WASMSTATES', { kind: 'savestate', romKey: hash, createdAt: 10, bytes: [3] }, 'old');
    await app.refreshManagedSaveStates();
    const row = id('saveStateList').firstChild;
    assert.equal(row.querySelector('strong').textContent, 'Save state');
    assert.match(row.querySelector('small').textContent, /^Game · /);
    const launches = [];
    app.LoadEmulator = async bytes => {
        launches.push([...bytes]);
        app.endRomLoad();
        return true;
    };
    await app.loadManagedSaveState('old');
    assert.equal(app.rom_name, 'game.z64');
    assert.equal(app.rom_display_name, 'Saved game');
    app.applyPendingManagedState();
    assert.deepEqual([...files.get('/savestate.gz')], [3]);
    assert.deepEqual(messages.at(-1), ['info', 'Save state loaded']);
    await put(db, 'N64WASMSTATES', {
        kind: 'savestate', romKey: hash, romFileName: 'demo.n64', romName: 'Demo',
        romSourceUrl: 'https://unit.invalid/rom', createdAt: 11, bytes: [1]
    }, 'source');
    await app.loadManagedSaveState('source');
    assert.equal(app.rom_name, 'demo.n64');
    assert.equal(app.rom_display_name, 'Demo');
    assert.equal(app.romSourceUrl, 'https://unit.invalid/rom');
    data.moduleInitializing = false;
    await app.loadCachedRom(hash);
    assert.equal(app.rom_name, 'game.z64');
    assert.equal(app.rom_display_name, 'game.z64');
    assert.deepEqual(launches, [[11], [11], [11]]);
    net.romHash = hash;
    data.beforeEmulatorStarted = false;
    await app.loadManagedSaveState('old');
    assert.equal(messages.at(-1)[1], 'State loaded');
});

test('loading standalone shader files requests binary-safe text and writes each file to the emulator', async t => {
    const { app, w, files } = await setup(t);
    const requests = [];
    w.$.ajax = async ({ url, beforeSend }) => {
        beforeSend({ overrideMimeType: type => requests.push([url, type]) });
        return url === 'shader_vert.hlsl' ? 'vertex' : 'fragment';
    };
    await app.loadFiles();
    assert.deepEqual(requests, [['shader_vert.hlsl', 'text/plain; charset=x-user-defined'],
        ['shader_frag.hlsl', 'text/plain; charset=x-user-defined']]);
    assert.equal(files.get('shader_vert.hlsl'), 'vertex');
    assert.equal(files.get('shader_frag.hlsl'), 'fragment');
});

test('cache write failure never delays boot or marks the game as cached', async t => {
    const { w, mod, app, events, files, data, requests } = await setup(t);
    const db = await app.openRomDatabase();
    const transaction = db.transaction.bind(db);
    db.transaction = (...args) => {
        const tx = transaction(...args);
        if (tx.mode === 'readwrite') queueMicrotask(() => tx.abort());
        return tx;
    };
    data.moduleInitializing = false;
    mod.calledRun = true;
    mod.asm = {};
    app.rom_name = 'private.n64';
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    const stored = nextCall(app, 'cacheCurrentRom');
    const loaded = app.LoadEmulator(new w.Uint8Array([9]));
    await sent;
    requests[0].response = new w.Uint8Array([5]).buffer;
    requests[0].onload();
    assert.equal(await loaded, true);
    assert.equal(await stored, false);
    assert.equal(await app.hasCachedRomHash(hash), false);
    assert.deepEqual([...files.get('custom.v64')], [9]);
    assert.ok(events.some(([type]) => type === 'boot'));
    assert.ok(events.some(([level, message]) => level === 'warn' && message.includes('could not be cached')));
});

test('SRAM read errors abort startup and replacement before calling the emulator', async t => {
    const { w, mod, app, data, requests, events } = await setup(t);
    w.indexedDB = { open() {
        const request = {};
        queueMicrotask(() => request.onerror());
        return request;
    } };
    data.moduleInitializing = false;
    mod.calledRun = true;
    mod.asm = {};
    app.rom_name = 'demo.n64';
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    const ready = app.LoadEmulator(new w.Uint8Array([1]));
    await sent;
    requests[0].response = new w.Uint8Array([4]).buffer;
    requests[0].onload();
    assert.equal(await ready, false);
    assert.match(data.lblError, /Could not start demo.n64/);
    assert.equal(app.romLoadInProgress, false);
    assert.ok(!events.some(([event]) => event === 'main'));
    data.beforeEmulatorStarted = false;
    let switches = 0;
    mod._neil_load_rom = () => ++switches;
    assert.equal(await app.LoadEmulator(new w.Uint8Array([2])), false);
    assert.match(data.lblError, /Could not load the new game/);
    assert.equal(switches, 0);
});

test('cache entries with no available name or metadata retain their bytes and display a safe fallback', async t => {
    const { app, net, id, data, w } = await setup(t);
    net.romHash = hash;
    assert.equal(await app.cacheCurrentRom([1]), true);
    const cached = await app.getCachedRomByHash(hash);
    assert.equal(cached.displayName, 'Game');
    assert.equal(cached.fileName, 'game.z64');
    const db = await app.openRomDatabase();
    await put(db, 'N64WASMROMS', {
        hash, bytes: [2], sourceUrl: 'https://unit.invalid/demo.v64'
    });
    await put(db, 'N64WASMSTATES', {
        kind: 'savestate', romKey: hash, romName: 'Demo', bytes: [3]
    }, 'old');
    await put(db, 'N64WASMSTATES', {
        kind: 'savestate', romKey: 'legacy', bytes: [4]
    }, 'uncached');
    await assert.rejects(app.loadManagedSaveState('uncached'), /no longer cached/);
    app.LoadEmulator = async bytes => {
        app.endRomLoad();
        assert.deepEqual([...bytes], [2]);
        return true;
    };
    await app.loadManagedSaveState('old');
    assert.equal(app.rom_name, 'Demo.z64');
    assert.equal(app.romSourceUrl, 'https://unit.invalid/demo.v64');
    assert.deepEqual([...app.pendingManagedState.bytes], [3]);
    data.moduleInitializing = false;
    await app.loadCachedRom(hash);
    assert.equal(app.romSourceUrl, 'https://unit.invalid/demo.v64');
    const select = id('romselect');
    select.replaceChildren();
    const sent = nextCall(w.XMLHttpRequest.prototype, 'send');
    await app.loadRom();
    await sent;
    assert.equal(app.rom_name, '');
    assert.equal(app.romSource, 'catalog');
});

test('without netplay the ROM loading lifecycle completes locally and the generated wasm end-of-frame callback is a no-op', async t => {
    const { dom, app, id, events, messages } = await setup(t);
    app.netplay = null;
    assert.equal(app.beginRomLoad('Reading solo.z64'), true);
    assert.equal(id('romLoadingTitle').textContent, 'Starting game');
    assert.equal(id('btnPlayGame').disabled, true);
    app.updateGameBootProgress('Checking', 40, 'verify');
    assert.equal(id('romLoadingMessage').textContent, 'Checking');
    assert.equal(id('romLoadingDetail').textContent, 'verify');
    assert.equal(id('romLoadingPercent').textContent, '40%');
    assert.equal(id('romLoadingProgress').getAttribute('aria-valuenow'), '40');
    assert.equal(events.some(([name]) => name === 'watchdog'), false);
    app.endRomLoad();
    assert.equal(app.romLoadInProgress, false);
    assert.equal(id('romLoadingOverlay').hidden, true);
    app.failRomLoad('Broken ROM');
    assert.equal(app.rivetsData.lblError, 'Broken ROM');
    assert.deepEqual(messages.at(-1), ['error', 'Broken ROM']);
    assert.equal(id('romLoadingOverlay').dataset.state, 'error');
    assert.equal(events.some(([name]) => name === 'cancel'), false);
    let picks = 0;
    id('file-upload').onclick = () => picks++;
    app.requestRomLoad();
    assert.equal(picks, 1);
    assert.equal(messages.some(([, text]) => /Only the room host/.test(text)), false);
    // Production caller: end-of-frame EM_ASM in code/mymain.cpp emits
    // myApp.localCallback(); dist/n64wasm.js ships it as the ASM_CONSTS
    // entry function(){myApp.localCallback()}. Loading the whole glue
    // aborts this realm (no wasm fetch), so evaluate that exact
    // generated function in the DOM VM and invoke it with no arguments.
    const glue = fs.readFileSync('m64-webui/dist/n64wasm.js', 'utf8');
    const generated = glue.match(/function\(\)\{myApp\.localCallback\(\)\}/g);
    assert.deepEqual(generated, ['function(){myApp.localCallback()}']);
    const localCallback = vm.runInContext(`(${generated[0]})`, dom.getInternalVMContext());
    assert.equal(typeof localCallback, 'function');
    assert.equal(localCallback(), undefined);
    assert.equal(app.romLoadInProgress, false);
    assert.equal(app.rivetsData.lblError, 'Broken ROM');
});

test('without netplay an uploaded ROM starts the local emulator instead of a room change', async t => {
    const { app, w, events } = await setup(t);
    const pending = readers(w);
    const launches = [];
    app.LoadEmulator = bytes => launches.push([...bytes]);
    app.netplay = null;
    const target = { files: [{ name: 'solo.n64' }], value: 'picked' };
    app.uploadRom({ currentTarget: target });
    assert.equal(target.value, '');
    const reader = pending.shift();
    reader.result = new w.Uint8Array([7, 8]).buffer;
    reader.onload();
    assert.deepEqual(launches, [[7, 8]]);
    assert.equal(app.rom_name, 'solo.n64');
    assert.equal(events.some(([name]) => name === 'room'), false);
});

test('without netplay a stored state renders an enabled Load button and loads locally, with a fallback toast for a falsy load error', async t => {
    const { app, data, id, w, files, mod, messages, events } = await setup(t);
    app.netplay = null;
    app.rom_name = 'game.z64';
    assert.equal(app.saveStateRomKey(), 'game.z64');
    app.rom_name = '';
    assert.equal(app.saveStateRomKey(), 'unknown-rom');
    app.rom_name = 'game.z64';
    data.beforeEmulatorStarted = true;
    await app.storeManagedSaveState([1, 2], 'slot');
    const [state] = await app.managedSaveStates(true);
    assert.equal(state.name, 'slot');
    assert.equal(state.romKey, 'game.z64');
    assert.equal(state.romHash, '');
    const load = id('saveStateList').querySelector('.btn-primary');
    assert.equal(load.disabled, false);
    assert.equal(load.title, '');
    data.beforeEmulatorStarted = false;
    const writeFile = w.FS.writeFile;
    w.FS.writeFile = () => { throw null; };
    const failed = nextCall(app, 'loadManagedSaveState');
    load.click();
    await assert.rejects(failed, error => error === null);
    assert.deepEqual(messages.at(-1), ['error', 'Could not load that state']);
    assert.ok(events.some(([kind, text]) => kind === 'error' && text === 'Could not load save state'));
    w.FS.writeFile = writeFile;
    await app.loadManagedSaveState(state.key);
    assert.deepEqual([...files.get('/savestate.gz')], [1, 2]);
    assert.equal(events.filter(([name]) => name === 'unserialize').length, 1);
    assert.deepEqual(messages.at(-1), ['info', 'State loaded']);
});

test('a pending startup state without a name loads under the default label', async t => {
    const { app, w, files, messages } = await setup(t);
    app.pendingManagedState = { bytes: new w.Uint8Array([3]), name: '' };
    app.applyPendingManagedState();
    assert.equal(app.pendingManagedState, null);
    assert.deepEqual([...files.get('/savestate.gz')], [3]);
    assert.deepEqual(messages.at(-1), ['info', 'Save state loaded']);
});

test('replacing the ROM reports the emulator-ready detail when netplay ends during the switch', async t => {
    const { app, data, id, mod } = await setup(t);
    data.beforeEmulatorStarted = false;
    app.rom_name = 'next.z64';
    mod._neil_load_rom = () => 1;
    const show = app.showEmulatorCanvas.bind(app);
    let shown = 0;
    app.showEmulatorCanvas = () => { show(); shown++; app.netplay = null; };
    assert.equal(await app.LoadEmulator(new Uint8Array([5])), true);
    assert.equal(shown, 1);
    assert.equal(app.netplay, null);
    assert.equal(id('canvasDiv').style.display, 'block');
    assert.equal(id('romLoadingDetail').textContent, 'The emulator is ready.');
    assert.equal(app.romLoadInProgress, false);
    assert.equal(id('romLoadingOverlay').hidden, true);
});

test('without netplay ROM caching is skipped, the library is not host-gated, and a cached ROM loads locally', async t => {
    const { app, data, id, w, net } = await setup(t);
    const db = await app.openRomDatabase();
    await put(db, 'N64WASMROMS', { hash: '', fileName: 'blank.z64', bytes: new w.Uint8Array([1]) });
    const backfilled = await app.listCachedRoms();
    assert.equal(backfilled[0].hash, '');
    assert.equal(backfilled[0].fileName, 'blank.z64');
    assert.equal(backfilled[0].displayName, 'blank.z64');
    net.romHash = hash;
    app.rom_name = 'game.z64';
    app.rom_display_name = 'Local';
    assert.equal(await app.cacheCurrentRom([4, 3]), true);
    app.netplay = null;
    assert.equal(await app.cacheCurrentRom([9]), false);
    data.moduleInitializing = false;
    await app.refreshRomLibrary();
    assert.equal(id('romLibraryStatus').textContent, '2 saved');
    const button = id('romLibraryList').querySelector(`button[data-cached-rom-hash="${hash}"]`);
    assert.equal(button.disabled, false);
    assert.equal(button.title, 'Load Local from this device');
    const launches = [];
    app.LoadEmulator = bytes => launches.push([...bytes]);
    await app.loadCachedRom(hash);
    assert.deepEqual(launches, [[4, 3]]);
    assert.equal(app.romSource, 'browser-cache');
    assert.equal(app.rom_name, 'game.z64');
});

test('an IndexedDB open error without an error object falls back to a storage message, and a null getAll result resolves as an empty library', async t => {
    const { app, w } = await setup(t);
    let openRequest;
    w.indexedDB = { open() { openRequest = {}; return openRequest; } };
    app.romDbPromise = null;
    const opening = app.openRomDatabase();
    openRequest.error = null;
    openRequest.onerror();
    await assert.rejects(opening, /Could not open browser storage/);
    assert.equal(app.romDbPromise, null);
    const getAllRequest = {}, cursorRequest = {};
    const fakeDb = {
        transaction() {
            return { objectStore: () => ({ getAll: () => getAllRequest, openCursor: () => cursorRequest }) };
        }
    };
    w.indexedDB = { open() { openRequest = {}; return openRequest; } };
    const listing = app.listCachedRoms();
    openRequest.result = fakeDb;
    openRequest.onsuccess({ target: { result: fakeDb } });
    const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
    await flush();
    getAllRequest.result = null;
    getAllRequest.onsuccess();
    await flush();
    cursorRequest.result = null;
    cursorRequest.onsuccess();
    assert.deepEqual(Array.from(await listing), []);
});

test('without netplay diagnostics persist and settings restore without a panel update', async t => {
    const { app, data, localStorage, events } = await setup(t, {
        storage: { 'n64wasm-darkMode': 'true', 'n64wasm-volume': '42' }
    });
    app.netplay = null;
    const panels = () => events.filter(([name]) => name === 'panel').length;
    const before = panels();
    app.setDiagnosticsImmediately(true);
    assert.equal(data.showDiagnostics, true);
    assert.equal(data.showDiagnosticsTemp, true);
    assert.equal(localStorage['n64wasm-netplay-diagnostics'], 'true');
    app.retrieveSettings();
    assert.equal(data.darkMode, true);
    assert.equal(data.showDiagnostics, true);
    assert.equal(panels(), before);
});
