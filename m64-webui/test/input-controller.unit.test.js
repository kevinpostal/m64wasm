'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { createDOM, loadScript } = require('../../tools/coverage/web-loader.cjs');

function controls(t) {
    const dom = createDOM();
    const { window } = dom;
    t.after(() => window.close());
    const { document } = window;
    const frames = [], remaps = [], logs = [];
    window.Module = {};
    window.console.log = (...args) => logs.push(args);
    window.myApp = {
        rivetsData: { useZasCMobile: false },
        setupInputController() {
            this.input = vm.runInContext('new InputController()', dom.getInternalVMContext());
        },
        remapPressed() { remaps.push([this.input.Key_Last, this.input.Joy_Last]); },
        sendMobileControls(...frame) { frames.push(frame); }
    };
    loadScript(dom, 'm64-webui/dist/input_controller.js');
    function key(type, key, target = document.body) {
        const event = new window.KeyboardEvent(type, { key, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event.defaultPrevented;
    }
    return { dom, window, document, input: window.myApp.input, key, frames, remaps, logs };
}

test('the emulator glue and wasm receive matching cache versions without rewriting other assets', t => {
    const { window, document } = controls(t);
    const glue = document.head.querySelector('script[src^="n64wasm.js"]');
    const wasm = window.Module.locateFile('n64wasm.wasm', '/assets/');
    assert.equal(wasm, '/assets/n64wasm.wasm' + new URL(glue.src).search);
    assert.equal(window.Module.locateFile('data.bin', '/assets/'), '/assets/data.bin');
});

test('controller bindings preserve button zero and isolate repeat state across players', t => {
    const { dom } = controls(t);
    const Binding = vm.runInContext('GamePadState', dom.getInternalVMContext());
    const first = new Binding(0, 'Enter');
    const second = new Binding(3, 'ArrowUp');
    first.buttonDown = true;
    first.buttonTimer++;
    assert.deepEqual([first.buttonNum, first.keyName], [0, 'Enter']);
    assert.deepEqual([second.buttonNum, second.keyName, second.buttonDown, second.buttonTimer],
        [3, 'ArrowUp', false, 0]);
});

test('document menus and key events without a named key do not capture an unrelated input', t => {
    const { document, window, input } = controls(t);
    const menu = new window.MouseEvent('contextmenu', { cancelable: true });
    document.dispatchEvent(menu);
    assert.equal(menu.defaultPrevented, false);
    input.keyDown({ key: undefined, target: document.body });
    assert.equal(input.Arrow_Left, false);
    assert.equal(input.Arrow_Up, false);
});

test('a key forwarded before DOM dispatch can press and release a gameplay button', t => {
    const { window, input } = controls(t);
    input.keyDown(new window.KeyboardEvent('keydown', { key: 'd' }));
    assert.equal(input.Key_Action_A, true);
    input.keyUp(new window.KeyboardEvent('keyup', { key: 'd' }));
    assert.equal(input.Key_Action_A, false);
});

test('keyboard presses are independent and releases clear only the matching control', t => {
    const { key, input, logs } = controls(t);
    const bindings = {
        b: 'Left', n: 'Right', h: 'Down', y: 'Up', Enter: 'Action_Start',
        d: 'Action_A', s: 'Action_B', a: 'Action_Z', q: 'Action_L', e: 'Action_R',
        i: 'Action_CUP', k: 'Action_CDOWN', j: 'Action_CLEFT', l: 'Action_CRIGHT', '`': 'Menu'
    };
    const held = new Set();
    for (const action of ['keydown', 'keyup']) {
        for (const [name, button] of Object.entries(bindings)) {
            key(action, name);
            if (action === 'keydown') held.add(button);
            else held.delete(button);
            for (const field of Object.values(bindings))
                assert.equal(input['Key_' + field], held.has(field), `${action} ${name}: ${field}`);
        }
    }
    input.DebugKeycodes = true;
    key('keydown', 'v');
    assert.equal(logs.at(-1)[0].key, 'v');
    assert.equal(input.Key_Last, 'v');
});

test('editing in a form or rich editor does not change held controls or consume remaps', t => {
    const { key, input, document, remaps } = controls(t);
    const editable = document.body.appendChild(document.createElement('div'));
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    key('keydown', 'd');
    input.Remap_Check = true;
    for (const field of [editable, document.querySelector('input'), document.querySelector('select'),
        document.body.appendChild(document.createElement('textarea'))]) {
        assert.equal(key('keydown', 's', field), false);
        key('keyup', 'd', field);
        assert.equal(input.Key_Action_A, true);
        assert.equal(input.Key_Action_B, false);
    }
    assert.deepEqual(remaps, []);
    assert.equal(key('keydown', 'Left'), true);
    assert.equal(input.Arrow_Left, false);
    assert.deepEqual(remaps, [['ArrowLeft', null]]);
    key('keyup', 'd');
    assert.equal(input.Key_Action_A, false);
});

test('a pending remap accepts a programmatic key once without pressing the gameplay button', t => {
    const { input, remaps } = controls(t);
    input.Remap_Check = true;
    assert.equal(input.finishRemapInput('d'), true);
    assert.equal(input.Key_Action_A, false);
    assert.equal(input.finishRemapInput('s'), false);
    assert.deepEqual(remaps, [['d', null]]);
});

test('legacy and modern arrows suppress scrolling only in analog mode', t => {
    const { document, key, input } = controls(t);
    const checkbox = document.getElementById('netplayArrowAnalog');
    for (const enabled of [false, true]) {
        checkbox.checked = enabled;
        for (const direction of ['Left', 'Right', 'Up', 'Down']) {
            assert.equal(key('keydown', direction), enabled);
            assert.equal(input['Arrow_' + direction], true);
            key('keyup', 'Arrow' + direction);
            assert.equal(input['Arrow_' + direction], false);
        }
    }
    checkbox.remove();
    assert.equal(key('keydown', 'ArrowRight'), false);
    assert.equal(input.Arrow_Right, true);
});

test('mouse remaps consume one click; context menus are suppressed on the game and during pointer lock', t => {
    const { input, remaps, window, document } = controls(t);
    const click = (target, type, button = 2) => target.dispatchEvent(
        new window.MouseEvent(type, { button, bubbles: true, cancelable: true }));
    for (const [button, name] of ['MouseLeft', 'MouseMiddle', 'MouseRight', 'MouseBack',
        'MouseForward', 'MouseButton6'].entries()) {
        input.Remap_Check = true;
        assert.equal(click(document.body, 'mousedown', button), false);
        assert.equal(click(document.body, 'mousedown', button), true);
        assert.deepEqual(remaps.splice(0), [[name, null]]);
    }
    assert.equal(click(document, 'contextmenu'), true);
    assert.equal(click(document.body, 'contextmenu'), true);
    assert.equal(click(document.getElementById('canvas'), 'contextmenu'), false);
    document.pointerLockElement = document.getElementById('canvas');
    assert.equal(click(document.body, 'contextmenu'), false);
});

test('gamepad polls tolerate disconnected slots, report the button, and stop remapping after one press', t => {
    const { window, input, remaps, logs } = controls(t);
    const empty = { index: 0, id: 'empty', buttons: [], axes: [] };
    const pad = { index: 1, id: 'pad', buttons: [{ pressed: false }, { pressed: false }], axes: [0, 0] };
    input.setupGamePad();
    for (const gamepad of [empty, pad]) {
        const event = new window.Event('gamepadconnected');
        window.dispatchEvent(Object.assign(event, { gamepad }));
        assert.deepEqual(logs.pop().slice(1), [gamepad.index, gamepad.id, gamepad.buttons.length, gamepad.axes.length]);
    }
    input.Remap_Check = true;
    input.update();
    let pads = null;
    window.navigator.getGamepads = () => pads;
    input.update();
    pads = [empty, pad, null];
    input.update();
    assert.equal(input.Remap_Check, true);
    input.DebugKeycodes = true;
    pad.buttons[1].pressed = true;
    input.update();
    input.update();
    assert.deepEqual(remaps, [['', 1]]);
    assert.deepEqual(logs.pop(), [1]);
    pads = [null, null];
    input.Joy_Last = null;
    input.Remap_Check = true;
    input.update();
    assert.equal(input.Remap_Check, true);
    assert.equal(input.Joy_Last, null);
    input.Key_Last = 'q';
    input.update();
    assert.deepEqual(remaps.at(-1), ['q', null]);
});

test('axis dead zone is inclusive, diagonal presses clear on centering and do not repeat', t => {
    const { window, input } = controls(t);
    const pad = { axes: [1, 1], buttons: [{ pressed: false }] };
    window.navigator.getGamepads = () => [pad];
    const directions = () => [input.Key_Left, input.Key_Right, input.Key_Up, input.Key_Down];
    input.update();
    assert.deepEqual(directions(), [false, false, false, false]);
    input.Gamepad_Process_Axis = true;
    for (const [axis, state] of [[1, [false, true, false, true]], [-1, [true, false, true, false]]]) {
        pad.axes = [axis, axis];
        input.update();
        assert.deepEqual(directions(), state);
        input.Key_Last = '';
        input.update();
        assert.equal(input.Key_Last, '');
        pad.axes = [0.5, -0.5];
        input.update();
        assert.deepEqual(directions(), [false, false, false, false]);
    }
    delete window.navigator.getGamepads;
    window.navigator.webkitGetGamepads = [pad];
    pad.buttons[0].pressed = true;
    input.update();
    assert.equal(input.Joy_Last, 0);
});

test('multi-touch gestures track only the stick, suppress repeats and distinguish taps from swipes', t => {
    const { input, window } = controls(t);
    const touch = (id, clientX, clientY) => ({ target: { id }, clientX, clientY });
    const event = (...touches) => Object.assign(new window.Event('touch', { cancelable: true }), { touches });
    for (const surface of ['divTouchSurface', 'startDiv']) {
        input.touchStart(event(touch(surface, 50, 60), touch('mobileA', 99, 99)));
        input.touchMove(event(touch(surface, 60, 50), touch('mobileB', 0, 0)));
        input.touchEnd(event());
        assert.equal(input.Touch_Tap, true);
        for (const [dx, dy, held] of [[11, 11, ['Right', 'Down']], [-11, -11, ['Left', 'Up']],
            [0, 11, ['Down']], [0, -11, ['Up']]]) {
            input.Touch_Tap = false;
            const move = event(touch(surface, 50 + dx, 60 + dy));
            input.touchMove(move);
            assert.equal(move.defaultPrevented, true);
            input.Key_Last = '';
            input.touchMove(move);
            assert.equal(input.Key_Last, '');
            for (const dir of held) assert.equal(input['Key_' + dir], true);
            input.touchEnd(event());
            assert.equal(input.Touch_Tap, false);
            for (const dir of held) assert.equal(input['Key_' + dir], false);
        }
    }
});

test('mobile buttons, stick and Z-modified C directions produce distinct emulator frames', t => {
    const { input, window, document, frames } = controls(t);
    const callbacks = {};
    const zone = document.getElementById('divTouchSurface');
    window.nipplejs = { create({ zone: target }) {
        assert.equal(target, zone);
        return { on(name, fn) { callbacks[name] = fn; } };
    } };
    window.$ = selector => ({
        show() { document.querySelector(selector).hidden = false; },
        hide() { document.querySelector(selector).hidden = true; }
    });
    const send = (id, type) => document.getElementById(id).dispatchEvent(new window.Event(type, { cancelable: true }));
    const frame = (buttons, x = '0', y = '0') => {
        input.updateMobileControls();
        assert.deepEqual(frames.pop(), [buttons, x, y]);
    };
    input.setupMobileControls(null);
    assert.deepEqual(callbacks, {});
    input.setupMobileControls(zone.id);
    for (const type of ['touchstart', 'touchmove', 'touchend']) assert.equal(send(zone.id, type), false);
    send('menuDiv', 'touchstart');
    assert.equal(document.getElementById('menuDiv').hidden, true);
    for (const [name, bits] of Object.entries({ A: '00001000000000', B: '00000100000000',
        Start: '00000010000000', Select: '00000001000000' })) {
        assert.equal(send('mobile' + name, 'touchstart'), false);
        frame(bits);
        assert.equal(send('mobile' + name, 'touchmove'), false);
        assert.equal(send('mobile' + name, 'touchend'), false);
        frame('00000000000000');
    }
    window.myApp.rivetsData.useZasCMobile = true;
    callbacks.move(null, { vector: { x: 0.25, y: -0.75 } });
    frame('00000000000000', '0.25', '-0.75');
    assert.equal(window.myApp.rivetsData.hadNipple, true);
    send('mobileSelect', 'touchstart');
    for (const [angle, bits] of Object.entries({ up: '00000000001000', down: '00000000000100',
        left: '00000000000010', right: '00000000000001' })) {
        callbacks.move(null, { force: 2, direction: { angle } });
        callbacks.move(null, { force: 2 });
        frame(bits);
        callbacks.move(null, { force: 1 });
        frame('00000000000000');
    }
    send('mobileSelect', 'touchend');
    window.myApp.rivetsData.useZasCMobile = false;
    callbacks.move(null, { vector: { x: -1, y: 1 } });
    callbacks.end();
    frame('00000000000000');
});
