import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gestureRoles,
  heldModifiers,
  loadBindings,
  resolveKey,
  resolvePress,
} from '../src/canvas/bindings.ts';

const defaults = loadBindings();
const mods = (...names) => new Set(names);
const ev = (over = {}) => ({
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  ...over,
});

test('default presses reproduce the interaction conventions', () => {
  const cases = [
    [1, [], 'item', 'pan'],
    [1, ['shift'], 'selection', 'pan'],
    [0, [], 'item', 'move_item'],
    [0, ['shift'], 'item', 'toggle_select'],
    [0, [], 'empty', 'box_select'],
    [0, [], 'selection', 'move_selection'],
    [0, ['shift'], 'selection', 'move_selection'], // Shift = axis lock role
    [0, ['primary'], 'selection', 'rotate'],
    [0, ['primary', 'shift'], 'handle', 'rotate'], // Ctrl wins over a handle
    [0, ['alt'], 'selection', 'reset_aspect'],
    [0, ['alt', 'shift'], 'selection', 'flip'],
    [0, [], 'handle', 'scale'],
    [0, ['shift', 'alt'], 'handle', 'scale'],
    [2, [], 'item', 'move_window'], // right: a click opens the menu, a drag moves the window
    [0, ['primary'], 'item', null], // no binding: ignored rather than guessed
  ];
  for (const [button, held, target, expected] of cases) {
    assert.equal(
      resolvePress(button, mods(...held), target, defaults),
      expected,
      `button ${button} [${held}] on ${target}`,
    );
  }
});

test('Z + drag is the alternate zoom on any target', () => {
  for (const target of ['item', 'empty', 'selection', 'handle']) {
    assert.equal(resolvePress(0, mods('z'), target, defaults), 'drag_zoom', target);
  }
  assert.deepEqual([...heldModifiers(ev(), (code) => code === 'KeyZ')], ['z']);
});

test('Space is always allowed (it is the snap-move role, not a press modifier)', () => {
  assert.equal(resolvePress(0, mods('shift', 'space'), 'selection', defaults), 'move_selection');
});

test('default keys', () => {
  const key = (k, over) => resolveKey({ ...ev(over), key: k }, defaults);
  assert.equal(key('Delete'), 'delete');
  assert.equal(key('g', { ctrlKey: true }), 'group');
  assert.equal(key('G', { ctrlKey: true, shiftKey: true }), 'ungroup');
  assert.equal(key('z', { ctrlKey: true }), 'undo');
  assert.equal(key('Z', { ctrlKey: true, shiftKey: true }), 'redo');
  assert.equal(key('y', { ctrlKey: true }), 'redo');
  assert.equal(key('a', { ctrlKey: true }), 'select_all');
  assert.equal(key('ArrowLeft', { shiftKey: true }), 'nudge_left');
  assert.equal(key('a'), null, 'a bare letter does nothing');
  assert.equal(key('z', { ctrlKey: true, altKey: true }), null, 'extra modifiers never match');
});

test('gesture roles follow the table, and an override rebinds them everywhere', () => {
  assert.deepEqual(
    gestureRoles(ev({ shiftKey: true }), () => false, defaults),
    {
      constrain: true,
      center: false,
      snap: false,
      drawLine: true,
    },
  );
  assert.equal(
    gestureRoles(ev({ shiftKey: true }), (code) => code === 'Space', defaults).snap,
    true,
  );
  const custom = loadBindings(`
[gesture]
center = ["shift"]
constrain = ["alt"]

[actions.flip]
button = "left"
modifiers = ["primary", "alt"]
target = "selection"

[keys.undo]
key = "u"
`);
  assert.deepEqual(
    gestureRoles(ev({ shiftKey: true }), () => false, custom),
    {
      constrain: false,
      center: true,
      snap: false,
      // Roles the override doesn't name keep their keys.
      drawLine: true,
    },
  );
  assert.equal(resolvePress(0, mods('primary', 'alt'), 'selection', custom), 'flip');
  assert.equal(resolveKey({ ...ev(), key: 'u' }, custom), 'undo');
  assert.equal(
    resolveKey({ ...ev(), key: 'Delete' }, custom),
    'delete',
    'untouched entries remain',
  );
  assert.deepEqual([...heldModifiers(ev({ ctrlKey: true }))], ['primary']);
});

test("the draw tool draws with the left button; the board's other presses still work", () => {
  assert.equal(resolvePress(0, mods(), 'draw', defaults), 'draw');
  // Shift draws too (between two plugins it draws a line, not a cable).
  assert.equal(resolvePress(0, mods('shift'), 'draw', defaults), 'draw');
  assert.equal(resolvePress(1, mods(), 'draw', defaults), 'pan');
  assert.equal(resolvePress(0, mods('z'), 'draw', defaults), 'drag_zoom');
  assert.equal(resolvePress(2, mods(), 'draw', defaults), 'move_window');
  // Off, a press on the board is the usual one.
  assert.equal(resolvePress(0, mods(), 'empty', defaults), 'box_select');
  assert.equal(resolveKey({ ...ev(), key: 'p' }, defaults), 'draw_tool');
  assert.equal(resolveKey({ ...ev(), key: 'PageDown' }, defaults), 'next_page');
  assert.equal(resolveKey({ ...ev(), key: 'PageUp' }, defaults), 'previous_page');
  assert.equal(defaults.doubleClick.pdf, 'zoom_to_item');
  const custom = loadBindings(`
[gesture]
draw_line = ["alt"]
`);
  assert.equal(gestureRoles(ev({ altKey: true }), () => false, custom).drawLine, true);
  assert.equal(gestureRoles(ev({ shiftKey: true }), () => false, custom).drawLine, false);
});

test('a plugin port pulls a cable, and is rebindable like any press', () => {
  assert.equal(resolvePress(0, mods(), 'port', defaults), 'connect');
  // Held keys that mean something else keep meaning it on a port.
  assert.equal(resolvePress(0, mods('z'), 'port', defaults), 'drag_zoom');
  assert.equal(resolvePress(1, mods(), 'port', defaults), 'pan');
  assert.equal(resolvePress(0, mods('shift'), 'port', defaults), null, 'left to the card');
  assert.equal(defaults.doubleClick.vst, 'open_plugin');
  const custom = loadBindings(`
[actions.connect]
button = "left"
modifiers = ["alt"]
target = "port"

[double_click]
vst = "zoom_to_item"
`);
  assert.equal(resolvePress(0, mods(), 'port', custom), null);
  assert.equal(resolvePress(0, mods('alt'), 'port', custom), 'connect');
  assert.equal(custom.doubleClick.vst, 'zoom_to_item');
  assert.equal(custom.doubleClick.note, 'enter_note_edit', 'untouched entries remain');
});
