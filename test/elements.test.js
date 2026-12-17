import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Elements, parseList, scriptArgv, formatTable, normRole, cleanText, find } from '../src/elements.js';
import { createTools } from '../src/tools.js';

const fixture = (os) => fs.readFileSync(new URL(`./fixtures/elements-${os}.json`, import.meta.url), 'utf8');

test('Linux AT-SPI output (recorded on Linux): roles, window origin, actionable first, password without value', () => {
  const t = parseList(fixture('linux'), { origin: { x: 2, y: 3 }, os: 'linux' });
  assert.equal(t.title, 'Pilot elements test');
  assert.deepEqual(t.elements.map((e) => [e.n, e.role, e.name]), [
    [1, 'button', 'Press me'], [2, 'text field', ''], [3, 'text field', ''], [4, 'label', 'Pressed 0'],
  ]);
  assert.deepEqual(t.elements[0].bounds, { x: 2, y: 28, w: 1916, h: 34 });
  assert.equal(t.elements[1].value, 'Γεια 1');
  assert.equal(t.elements[2].password, true);
  assert.equal('value' in t.elements[2], false);
  assert.match(formatTable(t), /^#1 button "Press me" @960,45$/m);
  assert.match(formatTable(t), /^#3 text field \(password\) @960,129$/m);
});

test('Windows UI Automation output: control types, cleaned text, disabled last, empty panes dropped', () => {
  const t = parseList(fixture('win32'), { os: 'win32' });
  assert.deepEqual(t.elements.map((e) => [e.role, e.name, e.enabled]), [
    ['button', 'Close', true], ['text field', 'Text Editor', true], ['text field', 'Password', true], ['check box', 'Word wrap', false],
  ]);
  assert.equal(t.elements[1].value, 'hello world line 2');
  assert.equal(t.elements[1].focused, true);
  assert.equal(t.elements[2].password, true);
  assert.match(formatTable(t), /#4 check box "Word wrap" \(disabled\) @58,810/);
});

test('macOS AX output: a password value that reached the parser is dropped, truncated is kept', () => {
  const raw = fixture('darwin');
  assert.match(raw, /leaked-if-parsed/);
  const t = parseList(raw, { os: 'darwin' });
  assert.equal(JSON.stringify(t).includes('leaked-if-parsed'), false);
  assert.equal(formatTable(t).includes('leaked-if-parsed'), false);
  assert.deepEqual(t.elements.map((e) => e.role), ['button', 'combo box', 'text field', 'label']);
  assert.equal(t.elements[1].value, 'Helvetica');
  assert.equal(t.truncated, true);
  assert.match(formatTable(t), /more not shown/);
  // A role that says secure or password counts as a password field too.
  const s = parseList(JSON.stringify({ ok: true, elements: [{ path: '0', role: 'AXSecureTextField', name: 'PIN', value: '1234' }] }));
  assert.equal(s.elements[0].password, true);
  assert.equal(JSON.stringify(s).includes('1234'), false);
});

test('roles and text: one vocabulary, format characters removed, control characters spaced, capped', () => {
  assert.equal(normRole('AXPopUpButton'), 'combo box');
  assert.equal(normRole('ControlType.Edit'), 'text field');
  assert.equal(normRole('push button'), 'button');
  assert.equal(normRole('AXStaticText'), 'label');
  assert.equal(cleanText('Se\u200bnd\u202e'), 'Send');
  assert.equal(cleanText('a\u0000b\tc\n\nd'), 'a b c d');
  assert.equal(cleanText('x'.repeat(500)).length, 200);
  assert.equal(cleanText({}), null);
  assert.equal(cleanText('   '), null);
  const els = parseList(fixture('win32')).elements;
  assert.deepEqual(find(els, { role: 'Edit', name: 'TEXT ed' }).map((e) => e.name), ['Text Editor']);
  assert.deepEqual(find(els, { name: 'line 2' }).map((e) => e.name), ['Text Editor']);
});

test('script argv: fixed script per OS, arguments only as data, Windows text as base64', () => {
  const nasty = { action: 'set_text', text: 'a "b" $(rm -rf ~) `x` ; & | Γεια\n' };
  const [py, pa] = scriptArgv('linux', 'act', nasty, { dir: '/s/' });
  assert.equal(py, '/usr/bin/python3');
  assert.deepEqual(pa, ['-I', '/s/elements-atspi.py', 'act', JSON.stringify(nasty)]);
  const [ps, wa] = scriptArgv('win32', 'act', nasty, { dir: 'C:\\p\\' });
  assert.equal(ps, 'powershell.exe');
  assert.deepEqual(wa.slice(0, 7), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\p\\elements-uia.ps1', 'act']);
  assert.match(wa[7], /^[A-Za-z0-9+/=]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(wa[7], 'base64').toString('utf8')), nasty);
  assert.deepEqual(scriptArgv('darwin', 'list', { max: 5 }, { dir: '/a/' }), ['osascript', ['-l', 'JavaScript', '/a/elements-ax.js', 'list', '{"max":5}']]);
  assert.throws(() => scriptArgv('linux', 'eval', {}), /Bad op/);
  assert.throws(() => scriptArgv('freebsd', 'list', {}), /not available on freebsd/);
  for (const f of ['elements-atspi.py', 'elements-uia.ps1', 'elements-ax.js']) {
    assert.ok(fs.existsSync(new URL(`../src/platform/scripts/${f}`, import.meta.url)), f);
  }
});

test('bad script output: no JSON, an error with its install hint, a bad list, paths that are not index paths', () => {
  assert.throws(() => parseList('Traceback ...'), /no readable answer/);
  assert.throws(() => parseList('null'), /no readable answer/);
  assert.throws(() => parseList('{"ok":false,"code":"missing","error":"AT-SPI for Python is not available"}', { os: 'linux' }), /python-gobject/);
  assert.throws(() => parseList('{"ok":false,"code":"access","error":"No Accessibility permission."}', { os: 'darwin' }), /Privacy & Security/);
  assert.throws(() => parseList('{"ok":true,"elements":{}}'), /not valid/);
  assert.throws(() => parseList(JSON.stringify({ ok: true, elements: Array(1001).fill({ path: '0', role: 'button' }) })), /not valid/);
  const t = parseList(JSON.stringify({ ok: true, elements: [
    { path: '0;rm', role: 'button', name: 'A' }, { path: '1', role: '', name: 'B' }, null, 7,
    { path: '2', role: 'button', name: 'C', x: 'a', y: 1, w: 5, h: 5 }, { path: '3', role: 'button', name: 'D', x: 1, y: 1, w: -5, h: 5 },
  ] }));
  assert.deepEqual(t.elements.map((e) => [e.name, e.bounds]), [['C', null], ['D', null]]);
});

// A Linux desk with a fake sway and a fake python: records each program call.
function linuxDesk(focusedPid = 4242) {
  const desk = Object.assign(new EventEmitter(), {
    own: { SWAYSOCK: '/run/x.sock' },
    check(d) { if (!['own', 'user'].includes(d)) throw new Error(`Unknown desktop: ${d}`); },
    env: (d) => ({ D: d }),
    exec: async () => JSON.stringify({ nodes: [{ nodes: [{ focused: true, pid: focusedPid, rect: { x: 10, y: 20 }, window_rect: { x: 2, y: 3 } }] }] }),
    hypr: async () => JSON.stringify({ pid: 777, at: [100, 200] }),
  });
  return desk;
}

test('Elements on Linux: focused pid and origin from sway, list then act by number with the stale check data', async () => {
  const calls = [];
  let actReply = '{"ok":true}';
  const exec = async (cmd, argv, opts) => {
    calls.push({ cmd, argv, opts });
    if (argv[2] === 'probe') return cmd === '/usr/bin/python3' ? '{"ok":false,"code":"missing","error":"no gi"}' : '{"ok":true}';
    if (argv[2] === 'list') return fixture('linux');
    return actReply;
  };
  const desk = linuxDesk();
  const cursor = [];
  desk.on('cursor', (c) => cursor.push(c));
  const els = new Elements({ desk, os: 'linux', exec, env: { PATH: '/bin', ANTHROPIC_API_KEY: 'x', SECRET_TOKEN: 'y', XDG_RUNTIME_DIR: '/run/user/1' } });
  await assert.rejects(els.act('own', 1, 'press'), /List the elements first/);
  const t = await els.list('own');
  // /usr/bin/python3 has no gi here, so the next python is used and kept.
  assert.deepEqual(calls.slice(0, 2).map((c) => c.cmd), ['/usr/bin/python3', 'python3']);
  assert.equal(els.python, 'python3');
  assert.deepEqual(JSON.parse(calls[2].argv[3]), { pid: 4242, max: 1000 });
  assert.deepEqual(calls[2].opts.env, { PATH: '/bin', XDG_RUNTIME_DIR: '/run/user/1' });
  assert.deepEqual(t.elements[0].bounds, { x: 12, y: 48, w: 1916, h: 34 });

  const el = await els.act('own', 2, 'set_text', 'Γεια');
  assert.equal(el.role, 'text field');
  assert.deepEqual(JSON.parse(calls.at(-1).argv[3]), { pid: 4242, path: '0.2', role: 'text', name: '', action: 'set_text', text: 'Γεια' });
  assert.deepEqual(cursor.at(-1), { desktop: 'own', x: 970, y: 107, phase: 'type' });
  await els.act('own', 1, 'press');
  assert.deepEqual(JSON.parse(calls.at(-1).argv[3]), { pid: 4242, path: '0.1', role: 'button', name: 'Press me', action: 'press' });

  // The script found another element at that path: the table is gone, the agent lists again.
  actReply = '{"ok":false,"code":"stale","error":"The element changed. List the elements again."}';
  await assert.rejects(els.act('own', 1, 'press'), /changed/);
  await assert.rejects(els.act('own', 1, 'press'), /List the elements first/);

  await els.list('own');
  await assert.rejects(els.act('own', 9, 'press'), /No element #9/);
  await assert.rejects(els.act('own', 1, 'delete'), /Unknown action/);
  await assert.rejects(els.act('own', 2, 'set_text', 'x'.repeat(4001)), /at most 4000/);
  await assert.rejects(els.act('own', 2, 'set_text'), /at most 4000/);
  await assert.rejects(els.list('mars'), /Unknown desktop/);

  const f = await els.list('own', { role: 'button' });
  assert.deepEqual(f.elements.map((e) => e.name), ['Press me']);
  assert.equal(els.tables.own.elements.length, 4);
});

test('Elements: the user screen uses the Hyprland active window; disabled elements take no press', async () => {
  const calls = [];
  const exec = async (cmd, argv) => {
    calls.push(argv);
    if (argv[2] === 'probe') return '{"ok":true}';
    return JSON.stringify({ ok: true, elements: [{ path: '0', role: 'push button', name: 'Off', enabled: false, x: 0, y: 0, w: 10, h: 10 }] });
  };
  const els = new Elements({ desk: linuxDesk(), os: 'linux', exec });
  const t = await els.list('user');
  assert.deepEqual(JSON.parse(calls.at(-1)[3]), { pid: 777, max: 1000 });
  assert.deepEqual(t.elements[0].bounds, { x: 100, y: 200, w: 10, h: 10 });
  await assert.rejects(els.act('user', 1, 'press'), /disabled/);
});

test('Elements on Windows and macOS: window handle, Pilot itself excluded, no own desktop', async () => {
  const argv = [];
  const exec = async (cmd, a) => { argv.push([cmd, a]); return fixture(cmd === 'osascript' ? 'darwin' : 'win32'); };
  const NO_OWN = 'This computer has no second desktop for you.';
  const native = (os) => ({ os, active: async () => 1234, check(d) { if (d === 'own') throw new Error(NO_OWN); } });
  const win = new Elements({ desk: native('win32'), exec });
  assert.equal((await win.list('user')).app, 'notepad');
  assert.deepEqual(JSON.parse(Buffer.from(argv[0][1][7], 'base64').toString()), { hwnd: 1234, max: 1000 });
  await assert.rejects(win.list('own'), /no second desktop/);
  const mac = new Elements({ desk: native('darwin'), exec, pid: 999 });
  assert.equal((await mac.list('user')).app, 'TextEdit');
  assert.deepEqual(JSON.parse(argv[1][1][4]), { exclude: 999, max: 1000 });
});

test('real round trip: the AT-SPI script runs and reports a missing bus or module, never a crash', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const els = new Elements({ desk: linuxDesk(), os: 'linux', exec: (cmd, argv, opts) => new Promise((resolve, reject) => {
    execFile(cmd, argv, { ...opts, env: { ...opts.env, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/bus' } }, (e, out) => (e ? reject(e) : resolve(out)));
  }) });
  await assert.rejects(els.list('own'), /accessibility bus|AT-SPI for Python|python3 is not installed/);
});

test('agent tools: elements_list and element_act check input, safety and reach the elements', async () => {
  const actions = [];
  const exec = async (cmd, argv) => (argv[2] === 'probe' ? '{"ok":true}' : argv[2] === 'list' ? fixture('linux') : '{"ok":true}');
  const desk = linuxDesk();
  const tools = createTools({ desk, onAction: (a) => actions.push(a) }).instance._registeredTools;
  // The tool block makes its Elements on first use; give it the fake python.
  const call = async (name, input) => tools[name].handler(await tools[name].inputSchema.parseAsync(input), {});
  const { Elements: E } = await import('../src/elements.js');
  const orig = E.prototype.script;
  E.prototype.script = function (op, args, timeout) { this.exec = exec; return orig.call(this, op, args, timeout); };
  try {
    const list = await call('elements_list', {});
    assert.match(list.content[0].text, /#1 button "Press me"/);
    assert.equal(actions.at(-1).label, "Read the window on Pilot's desktop");
    const press = await call('element_act', { id: 1, action: 'press' });
    assert.equal(press.content[0].text, 'Pressed #1 button "Press me".');
    assert.equal(actions.at(-1).label, 'Press button "Press me" on Pilot\'s desktop');
    const blocked = await call('element_act', { id: 2, action: 'set_text', text: 'sudo rm -rf ~' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /Pilot safety rule/);
    assert.match(actions.at(-1).label, /^Blocked:/);
    const noText = await call('element_act', { id: 2, action: 'set_text' });
    assert.match(noText.content[0].text, /set_text needs text/);
    for (const bad of [{ id: 0, action: 'press' }, { id: 1.5, action: 'press' }, { id: 1, action: 'delete' }, { id: '1', action: 'press' },
      { id: 1, action: 'set_text', text: 'x'.repeat(4001) }, { id: 1, action: 'press', desktop: 'mars' }]) {
      await assert.rejects(tools.element_act.inputSchema.parseAsync(bad), undefined, JSON.stringify(bad).slice(0, 80));
    }
    await assert.rejects(tools.elements_list.inputSchema.parseAsync({ role: 'x'.repeat(41) }));
    await assert.rejects(tools.elements_list.inputSchema.parseAsync({ name: '' }));
  } finally {
    E.prototype.script = orig;
  }
});
