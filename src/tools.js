// Both MCP transports use these definitions and enforce the same checks.
// Coordinates are always screen pixels. Each call reports an 'action' with a short human label.
import { createSdkMcpServer, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import { browserOnly } from './providers/common.js';
import { checkTool, confirmSecret, decide, runsLine } from './safety.js';
import { Elements, formatTable, ACTIONS } from './elements.js';
import { Screen } from './screen.js';
import { z } from 'zod';
import { Web, checkUrl, fileUrl, timed, toScreen } from './web.js';

const MAX_W = 1280;
const coord = z.number().int().min(0).max(16384);

const webDesktop = z.enum(['own', 'user']).default('user');
const ref = z.string().min(1).max(20).describe('Snapshot ref, e.g. e12.');
// Both providers can call common tools directly and discover the rest on demand.
const rare = new Set(['move', 'drag', 'scroll', 'find_text', 'web_scroll', 'web_back']);
// One Web per desk: the browsers outlive a session.
const webs = new WeakMap();
// The Web of a desk, shared by the agent tools and the instant commands (src/instant.js), so two first starts never race
// for one CDP port. dataDir undefined: the one the desk has now. A password field asks the user (safety.js confirmSecret).
export function sharedWeb(desk, dataDir) {
  const had = webs.get(desk);
  if (had && (dataDir === undefined || had.dataDir === dataDir)) return had.web;
  const dir = dataDir ?? desk?.stateDir;
  const web = new Web({ desk, dataDir: dir, os: desk.os, confirm: (q) => confirmSecret(q) });
  webs.set(desk, { dataDir: dir, web });
  return web;
}

// Runs in the page: what a web action lands on, for the safety check (freefall SecureFieldMask: a password field is
// never typed into without asking). focused: the focused element, through open shadow roots. The value of a field is
// never read, only its kind and its name.
function elementInfo(el, focused) {
  if (focused) {
    el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  }
  if (!el) return { unknown: true };
  const tag = el.tagName.toLowerCase();
  if (tag === 'iframe' || tag === 'frame') return { unknown: true };
  const type = (el.getAttribute('type') || '').toLowerCase(), role = (el.getAttribute('role') || '').toLowerCase();
  const editable = el.isContentEditable || tag === 'textarea' || tag === 'select' || /^(?:textbox|searchbox|combobox)$/.test(role)
    || (tag === 'input' && !/^(?:button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(type));
  const attr = (n) => el.getAttribute(n) || '';
  const label = el.labels?.[0]?.innerText || attr('aria-label') || attr('title') || attr('placeholder');
  const name = (editable ? label || attr('name') : attr('aria-label') || el.innerText || (tag === 'input' ? el.value : '') || attr('title') || attr('alt'))
    .replace(/\s+/g, ' ').trim().slice(0, 120);
  const form = el.form || el.closest?.('form');
  const hint = `${name} ${el.id} ${attr('name')} ${attr('placeholder')}`;
  // The safety check reads the visible text and every label together: either one can hide the other.
  const by = attr('aria-labelledby').split(/\s+/).map((id) => id && el.getRootNode?.().getElementById?.(id)?.textContent).filter(Boolean).join(' ');
  const clip = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    tag, type, role, name, editable,
    text: editable ? '' : clip(el.innerText || el.textContent || (tag === 'input' ? el.value : '') || attr('alt')),
    label: clip([attr('aria-label'), by, attr('title'), attr('alt')].filter(Boolean).join(' ')),
    multiline: el.isContentEditable || tag === 'textarea' || attr('aria-multiline') === 'true',
    search: type === 'search' || role === 'searchbox' || !!el.closest?.('[role=search]') || /search|query|^q\b|\sq\s|αναζ[ηή]τ/i.test(hint),
    password: type === 'password' || /password|one-time-code|cc-number|cc-csc/.test(attr('autocomplete').toLowerCase()),
    formPassword: !!form?.querySelector?.('input[type=password]'),
  };
}

// Result limits: one tool result gives the model at most this much, with a note of what the cap dropped (a long page or
// table costs tokens on every later turn of the session).
export const LIMITS = Object.freeze({ text: 12000, rows: 150, web: 20000 });
export function capText(t, max = LIMITS.text) {
  const s = String(t ?? '');
  if (s.length <= max) return s;
  // Never end on half of a surrogate pair.
  const end = /[\ud800-\udbff]/.test(s[max - 1]) ? max - 1 : max;
  return `${s.slice(0, end)}\n[Pilot cut ${s.length - end} of ${s.length} characters here. Ask for a narrower part.]`;
}
// A table: the first `head` lines, then at most max rows.
export function capRows(t, max = LIMITS.rows, head = 0) {
  const lines = String(t ?? '').split('\n'), rows = lines.length - head;
  if (rows <= max) return capText(lines.join('\n'));
  return capText([...lines.slice(0, head + max), `[Pilot cut ${rows - max} of ${rows} rows here. Use a filter to narrow the list.]`].join('\n'));
}
const text = (t, max = LIMITS.text) => ({ content: [{ type: 'text', text: capText(t, max) }] });
const webText = (t) => text(t, LIMITS.web);
const fail = (e) => ({ content: [{ type: 'text', text: capText(`Error: ${e?.message ?? e}`) }], isError: true });

// ---- Password blackout: password fields are black in every image that goes to the model (freefall SecureFieldMask) ----
// Runs in the page: the visible password fields (viewport CSS pixels) and the window metrics.
function passwordBoxes() {
  const sel = 'input[type=password], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i], input[autocomplete~="one-time-code" i]';
  const boxes = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth) boxes.push({ x: r.x, y: r.y, width: r.width, height: r.height });
    if (boxes.length >= 50) break;
  }
  return { boxes, m: [outerWidth, outerHeight, innerWidth, innerHeight, screenX, screenY], visible: document.visibilityState === 'visible' };
}
// The screen boxes of the password fields of the open page on that desktop. No browser runs: none (a screenshot never
// starts one).
export async function pageSecretBoxes(web, d) {
  const b = web?.b?.[d];
  if (!b?.browser?.isConnected?.() || !b.page || b.page.isClosed()) return [];
  const { boxes, m, visible } = await Promise.race([b.page.evaluate(passwordBoxes),
    new Promise((_, reject) => setTimeout(() => reject(new Error('The page did not answer.')), 1500).unref())]);
  if (!visible || !boxes.length) return [];
  const [outerW, outerH, innerW, innerH, sx, sy] = m, metrics = { outerW, outerH, innerW, innerH };
  let win;
  if (web.os !== 'linux') win = d === 'own' ? null : { x: sx, y: sy, w: outerW, h: outerH };
  else win = await (d === 'user' ? web.hyprWindow(b.pid) : web.swayWindow(b.pid));
  if (!win) return [];
  // toScreen maps a box centre, so each corner goes as an empty box.
  return boxes.map((r) => {
    const a = toScreen({ x: r.x, y: r.y, width: 0, height: 0 }, win, metrics), z = toScreen({ x: r.x + r.width, y: r.y + r.height, width: 0, height: 0 }, win, metrics);
    return { x: a.x, y: a.y, w: z.x - a.x, h: z.y - a.y };
  });
}
const PAD = 4;
// Boxes in screen pixels -> black in the JPEG of that screen taken at `scale`. Returns the new JPEG.
export async function blackout(jpg, boxes, scale) {
  // jpeg-js is a dependency of nut-js (through jimp): a pure JS codec, used only when a password field is on screen.
  const { default: jpeg } = await import('jpeg-js');
  const img = jpeg.decode(jpg, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
  const { width, height, data } = img;
  for (const b of boxes) {
    const x0 = Math.max(0, Math.floor((b.x - PAD) * scale)), y0 = Math.max(0, Math.floor((b.y - PAD) * scale));
    const x1 = Math.min(width, Math.ceil((b.x + b.w + PAD) * scale)), y1 = Math.min(height, Math.ceil((b.y + b.h + PAD) * scale));
    for (let y = y0; y < y1; y++) data.fill(0, (y * width + x0) * 4, (y * width + x1) * 4);
    // fill(0) cleared alpha too; JPEG has no alpha, so it is not read.
  }
  return Buffer.from(jpeg.encode({ width, height, data }, 80).data);
}
// The image for the model: password fields of the last elements table and of the open page painted black. When a
// field is known but the paint fails, no image goes (null).
async function shielded(desk, webApi, d, jpg, scale) {
  const known = (elementsOf.get(desk)?.tables?.[d]?.elements ?? []).filter((e) => e.password && e.bounds).map((e) => e.bounds);
  let onPage = [];
  try { onPage = await pageSecretBoxes(webApi, d); } catch { /* a page that does not answer: its fields are unknown */ }
  const boxes = [...known, ...onPage].filter((b) => [b.x, b.y, b.w, b.h].every(Number.isFinite) && b.w > 0 && b.h > 0);
  if (!boxes.length) return jpg;
  try { return await blackout(jpg, boxes, scale); } catch { return null; }
}
const HIDDEN = 'A password field is on the screen and Pilot could not hide it, so the image was not sent. Use elements_list or web_snapshot.';

export function createTools(options) {
  return createSdkMcpServer({ name: 'pc', version: '1.0.0', tools: toolDefinitions(options) });
}

function tool(name, description, schema, handler) {
  return sdkTool(name, description, schema, handler, { alwaysLoad: !rare.has(name) });
}

// "Send" for a web_click label: the element name, else its text, else a plain word.
export function clickName(t) {
  const n = String(t?.name || t?.text || '').replace(/\s+/g, ' ').trim();
  return n ? `"${n.length > 40 ? n.slice(0, 39) + '…' : n}"` : 'an element';
}

export function toolDefinitions({ desk = {}, dataDir, canRun, onAction = () => {}, web, agentName = 'Pilot' }) {
  const headless = browserOnly(desk);
  // The terminal on this computer, found once: the agent must not guess one that is not installed.
  const terminal = desk.terminal?.() ?? null;
  const desktop = headless ? z.literal('user').default('user') : z.enum(['own', 'user']).default('own');
  web ??= sharedWeb(desk, dataDir);
  // Check the point is on the screen of that desktop.
  const inside = async (d, ...pts) => {
    const s = await desk.size(d);
    for (const [x, y] of pts) if (x >= s.w || y >= s.h) throw new Error(`Point ${x},${y} is off the ${s.w}x${s.h} screen.`);
  };
  // The line typed on each desktop since its last Return: a Return in a terminal runs it, so the check reads it then.
  const typed = { own: '', user: '' };
  // What an action lands on, for the safety check. A lookup that fails or a page that does not answer in 3 s counts as
  // unknown, which asks.
  const onPage = async (d, read) => {
    try {
      const page = await web.page(d);
      return { host: new URL(page.url()).hostname, target: await timed(read(page), 3000) };
    } catch { return { target: { unknown: true } }; }
  };
  async function context(name, a) {
    if (name === 'web_click' || name === 'web_type') return onPage(a.desktop, (p) => web.locator(p, a.ref).evaluate(elementInfo, false, { timeout: 2000 }));
    if (name === 'web_press') return onPage(a.desktop, (p) => p.evaluate(`(${elementInfo})(null, true)`));
    if (name === 'web_eval') return onPage(a.desktop, () => null);
    // A pixel click: the smallest element of the last elements table of that desktop under the point, else the app of
    // the window under the point (safety.js decides with it).
    if (name === 'click') {
      const table = elementsOf.get(desk)?.tables?.[a.desktop];
      const holds = (b) => b && a.x >= b.x && a.x < b.x + b.w && a.y >= b.y && a.y < b.y + b.h;
      const hit = table?.elements?.filter((e) => holds(e.bounds)).sort((p, q) => p.bounds.w * p.bounds.h - q.bounds.w * q.bounds.h)[0];
      if (hit) return { target: { name: hit.name, tag: hit.role, password: hit.password === true, editable: hit.role === 'text field' }, host: table.app || null };
      if (a.desktop !== 'user') return {};
      let app = null;
      try {
        const list = await desk.windows(a.desktop), on = (w) => holds({ x: w.x, y: w.y, w: w.w, h: w.h });
        app = (list.find((w) => w.focused && on(w)) ?? list.find(on))?.app ?? null;
      } catch { /* unknown window: the click asks */ }
      return { app };
    }
    if (name === 'type_text') return { typed: typed[a.desktop] };
    // element_act: the element from the last elements_list (name, role, password) and the app of that table.
    if (name === 'element_act') {
      const t = elementsOf.get(desk), e = t?.get(a.desktop, a.id);
      return { target: e ? { name: e.name, tag: e.role, password: e.password === true, editable: e.role === 'text field' } : { unknown: true }, host: t?.tables?.[a.desktop]?.app || null };
    }
    if (name !== 'key') return {};
    let app = null;
    try { app = (await desk.windows(a.desktop)).find((w) => w.focused)?.app ?? null; } catch { /* unknown app: Return asks */ }
    return { app, typed: typed[a.desktop] };
  }
  // Wrap a handler: safety check, action event, errors as a tool result the agent can read. A high-risk action waits
  // here for the user's answer (safety.js decide).
  const act = (name, label, fn, dflt = 'own') => async (a, extra) => {
    try {
      if (canRun && !canRun()) return fail('No active turn.');
      const ctx = await context(name, a);
      const denied = await decide('mcp__pc__' + name, a, ctx, { signal: extra?.signal });
      if (denied) {
        onAction({ tool: name, desktop: a.desktop ?? dflt, label: 'Blocked: ' + denied });
        return fail('Pilot safety rule: ' + denied + ' Do not try another way to do it.');
      }
      if (canRun && !canRun()) return fail('No active turn.');
      const l = label(a, ctx);
      onAction({ tool: name, desktop: a.desktop ?? dflt, label: l, ...(Number.isInteger(a.x) && Number.isInteger(a.y) ? { x: a.x, y: a.y } : {}) });
      const out = await fn(a, ctx);
      if (name === 'type_text') typed[a.desktop] = (typed[a.desktop] + a.text).split(/[\n\r]/).at(-1).slice(-4000);
      else if (name === 'key' && runsLine(a.combo)) typed[a.desktop] = '';
      return out;
    } catch (e) {
      return fail(String(e?.message ?? e).replaceAll("Claude's", agentName + "'s"));
    }
  };
  // Labels go to the user's feed and popups: they speak to the user.
  const where = (d) => (d === 'user' ? ' on your screen' : headless ? ' in the background browser' : ` on ${agentName}'s desktop`);

  return [
    tool('screenshot', 'JPEG with image-to-screen scale.',
      { desktop },
      act('screenshot', (a) => `Look${where(a.desktop)}`, async ({ desktop: d }) => {
        const s = await desk.size(d);
        const scale = Math.min(1, MAX_W / s.w);
        const jpg = await shielded(desk, web, d, await desk.screenshot(d, { scale, quality: 80 }), scale);
        if (!jpg) return text(HIDDEN);
        const w = Math.round(s.w * scale), h = Math.round(s.h * scale);
        return {
          content: [
            { type: 'image', data: jpg.toString('base64'), mimeType: 'image/jpeg' },
            { type: 'text', text: `Desktop "${d}" screen ${s.w}x${s.h}. Image ${w}x${h} (scale ${scale.toFixed(4)}). Screen x = image x / ${scale.toFixed(4)}. Use screen pixels in every tool.` },
          ],
        };
      })),

    tool('click', 'Click a screen point.',
      { desktop, x: coord, y: coord, button: z.enum(['left', 'right', 'middle']).default('left'), double: z.boolean().default(false) },
      act('click', (a) => `${a.double ? 'Double-click' : a.button === 'left' ? 'Click' : `${a.button[0].toUpperCase()}${a.button.slice(1)}-click`}${where(a.desktop)}`,
        async (a) => {
          await inside(a.desktop, [a.x, a.y]);
          await desk.click(a.desktop, a.x, a.y, { button: a.button, double: a.double });
          return text(`Clicked at ${a.x},${a.y}.`);
        })),

    tool('move', 'Hover at a screen point.',
      { desktop, x: coord, y: coord },
      act('move', (a) => `Point${where(a.desktop)}`, async (a) => {
        await inside(a.desktop, [a.x, a.y]);
        await desk.move(a.desktop, a.x, a.y);
        return text(`Cursor at ${a.x},${a.y}.`);
      })),

    tool('drag', 'Left-drag between points.',
      { desktop, x1: coord, y1: coord, x2: coord, y2: coord },
      act('drag', (a) => `Drag${where(a.desktop)}`, async (a) => {
        await inside(a.desktop, [a.x1, a.y1], [a.x2, a.y2]);
        await desk.drag(a.desktop, a.x1, a.y1, a.x2, a.y2);
        return text('Dragged.');
      })),

    tool('type_text', 'Type in the focused window. Use key for Return.',
      { desktop, text: z.string().min(1).max(4000) },
      act('type_text', (a) => `Type ${a.text.length} characters${where(a.desktop)}`, async (a) => {
        await desk.type(a.desktop, a.text);
        return text(`Typed ${a.text.length} characters.`);
      })),

    tool('key', 'Press Return, Escape, ctrl+l or another key combo.',
      { desktop, combo: z.string().min(1).max(40).regex(/^[A-Za-z0-9_+\-]+$/) },
      act('key', (a) => `Press ${a.combo}${where(a.desktop)}`, async (a) => {
        await desk.key(a.desktop, a.combo);
        return text(`Pressed ${a.combo}.`);
      })),

    tool('scroll', 'Scroll at x,y or the cursor.',
      { desktop, direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().int().min(1).max(50).default(5), x: coord.optional(), y: coord.optional() },
      act('scroll', (a) => `Scroll ${a.direction}${where(a.desktop)}`, async (a) => {
        if ((a.x === undefined) !== (a.y === undefined)) throw new Error('Give both x and y, or neither.');
        if (a.x !== undefined) await inside(a.desktop, [a.x, a.y]);
        await desk.scroll(a.desktop, a.direction, a.amount, a.x, a.y);
        return text(`Scrolled ${a.direction} ${a.amount}.`);
      })),

    tool('find_text', 'OCR match centres in screen pixels.',
      { desktop, text: z.string().min(1).max(200) },
      act('find_text', (a) => `Look for "${a.text.slice(0, 40)}"${where(a.desktop)}`, async (a) => {
        const hits = await desk.findText(a.desktop, a.text);
        if (!hits.length) return text(`No match for "${a.text}".`);
        return text(capRows(hits.slice(0, 20).map((h) => `${h.x} ${h.y} ${h.text}`).join('\n')));
      })),

    tool('windows', 'List windows.',
      { desktop },
      act('windows', (a) => `List windows${where(a.desktop)}`, async (a) => {
        const list = await desk.windows(a.desktop);
        if (!list.length) return text('No windows.');
        return text(capRows(list.map((w) => `${w.app}\t${w.title}\t${w.focused ? 'focused\t' : ''}at=${w.x},${w.y} size=${w.w}x${w.h}${w.workspace !== undefined ? `\tws=${w.workspace}` : ''}`).join('\n')));
      })),

    tool('focus', 'Focus by partial title or app id.',
      { desktop, match: z.string().min(1).max(80) },
      act('focus', (a) => `Focus ${a.match}${where(a.desktop)}`, async (a) => {
        const w = await desk.focus(a.desktop, a.match);
        return text(`Focused ${w.app}: ${w.title}`);
      })),

    tool('launch', `Start a GUI app by command. Use web_open for sites.${terminal ? ` Terminal here: ${terminal}.` : ''}`,
      { desktop, command: z.string().min(1).max(2000) },
      act('launch', (a) => `Open ${a.command.split(/\s+/)[0].split('/').pop()}${where(a.desktop)}`, async (a) => {
        const win = await desk.launch(a.desktop, a.command);
        if (a.desktop === 'user') return text(`Started: ${a.command}`);
        return text(win ? `Started. Window ready: ${win.app} "${win.title}", focused.` : 'Started, but no new window after 5 s. Take a screenshot.');
      })),

    tool('wait', 'Wait for an app or page.',
      { ms: z.number().int().min(0).max(10000) },
      act('wait', (a) => a.ms < 1000 ? `Wait ${a.ms} ms` : `Wait ${(a.ms / 1000).toFixed(1)} s`, async (a) => {
        await new Promise((r) => setTimeout(r, a.ms));
        return text(`Waited ${a.ms} ms.`);
      })),

    tool('web_open', 'Open URL. Return title, URL and snapshot with refs.',
      { url: z.string().min(1).max(4000), desktop: webDesktop, newTab: z.boolean().default(false) },
      act('web_open', (a) => `Open ${new URL(checkUrl(a.url)).hostname}${where(a.desktop)}`, async (a) => webText(await web.open(a.desktop, checkUrl(a.url), { newTab: a.newTab })))),

    tool('web_snapshot', 'Read current page with refs.',
      { desktop: webDesktop },
      act('web_snapshot', (a) => `Read the page${where(a.desktop)}`, async (a) => webText(await web.snapshot(a.desktop)))),

    tool('web_click', 'Click ref and return snapshot.',
      { ref, desktop: webDesktop },
      // The label names the element the safety check read, never the internal ref.
      act('web_click', (a, ctx) => `Click ${clickName(ctx.target)} in Chrome${where(a.desktop)}`, async (a) => webText(await web.click(a.desktop, a.ref)))),

    tool('web_type', 'Replace field text by ref. Submit presses Enter. Return snapshot.',
      { ref, text: z.string().max(4000), submit: z.boolean().default(false), desktop: webDesktop },
      act('web_type', (a) => `Type ${a.text.length} characters in Chrome${where(a.desktop)}`,
        // A password field the check above saw was asked about already: the user said yes, so web.type does not ask again.
        async (a, ctx) => webText(await web.type(a.desktop, a.ref, a.text, a.submit, { confirmed: ctx.target?.password === true })))),

    tool('web_press', 'Press a browser key, e.g. Enter or Control+a. Return snapshot.',
      { key: z.string().min(1).max(40).regex(/^[A-Za-z0-9+]+$/), desktop: webDesktop },
      act('web_press', (a) => `Press ${a.key} in Chrome${where(a.desktop)}`, async (a) => webText(await web.press(a.desktop, a.key)))),

    tool('web_scroll', 'Scroll one page.',
      { direction: z.enum(['up', 'down']), desktop: webDesktop },
      act('web_scroll', (a) => `Scroll ${a.direction} in Chrome${where(a.desktop)}`, async (a) => webText(await web.scroll(a.desktop, a.direction)))),

    tool('web_back', 'Go back and return snapshot.',
      { desktop: webDesktop },
      act('web_back', (a) => `Go back in Chrome${where(a.desktop)}`, async (a) => webText(await web.back(a.desktop)))),

    tool('web_eval', 'Evaluate JavaScript in the page and return JSON.',
      { js: z.string().min(1).max(8000), desktop: webDesktop },
      act('web_eval', (a) => `Read data from the page${where(a.desktop)}`, async (a) => webText(await web.evaluate(a.desktop, a.js)))),

    tool('show', 'Display URL or local HTML, PDF, image or text file under home or /tmp on the user screen.',
      { url: z.string().min(1).max(4000).optional(), file: z.string().min(1).max(4000).optional() },
      act('show', (a) => `Show ${a.url ? 'a page' : 'a file'} on your screen`, async (a) => {
        if ((a.url === undefined) === (a.file === undefined)) throw new Error('Give either a url or a file.');
        const snap = await web.open('user', a.url !== undefined ? checkUrl(a.url) : fileUrl(a.file));
        return text(snap.split('\n\n')[0]);
      }, 'user')),

    ...elementTools({ desk, desktop, act, where, onAction, web }),
  ];
}

// ---- elements and change-gated frames (src/elements.js, src/screen.js) ----
// One Elements and one Screen per desk: the last element table and the last frame belong to that desk.
const elementsOf = new WeakMap(), screensOf = new WeakMap();
const once = (map, desk, make) => map.get(desk) ?? map.set(desk, make()).get(desk);

function elementTools({ desk, desktop, act, where, onAction, web }) {
  const els = () => once(elementsOf, desk, () => new Elements({ desk }));
  const label = (a) => {
    const e = elementsOf.get(desk)?.get(a.desktop, a.id);
    const what = e ? `${e.role}${e.name ? ` "${e.name.slice(0, 40)}"` : ''}` : `element #${a.id}`;
    return `${{ press: 'Press', focus: 'Focus', set_text: 'Type in' }[a.action]} ${what}${where(a.desktop)}`;
  };
  const actTool = act('element_act', label, async (a) => {
    if (a.action === 'set_text' && a.text === undefined) throw new Error('set_text needs text.');
    const e = await els().act(a.desktop, a.id, a.action, a.text);
    return text(`${a.action === 'press' ? 'Pressed' : a.action === 'focus' ? 'Focused' : 'Set the text of'} #${a.id} ${e.role}${e.name ? ` "${e.name.slice(0, 60)}"` : ''}.`);
  });
  return [
    tool('elements_list', 'Elements of the focused window: #id role "name" = value @centre. Faster and surer than a screenshot.',
      { desktop, role: z.string().min(1).max(40).optional(), name: z.string().min(1).max(200).optional() },
      act('elements_list', (a) => `Read the window${where(a.desktop)}`, async (a) => {
        const t = await els().list(a.desktop, { role: a.role, name: a.name });
        return text(capRows(formatTable(t), LIMITS.rows, 1));
      })),

    tool('element_act', 'Press, focus or set the text of an element by its #id from elements_list.',
      { desktop, id: z.number().int().min(1).max(1000), action: z.enum(ACTIONS), text: z.string().max(4000).optional() },
      // Text set into a field can be a command in a terminal, the same as typed text.
      async (a) => {
        const denied = a.action === 'set_text' && typeof a.text === 'string' ? checkTool('mcp__pc__type_text', { text: a.text }) : null;
        if (!denied) return actTool(a);
        onAction({ tool: 'element_act', desktop: a.desktop, label: 'Blocked: ' + denied });
        return fail('Pilot safety rule: ' + denied + ' Do not try another way to do it.');
      }),

    tool('screen_frame', 'Screen image only when it changed since your last frame, else a short note. force sends it anyway.',
      { desktop, force: z.boolean().default(false) },
      act('screen_frame', (a) => `Look${where(a.desktop)}`, async (a) => {
        const f = await once(screensOf, desk, () => new Screen({ desk })).frame(a.desktop, { force: a.force });
        const d = `Desktop "${a.desktop}" screen ${f.screen.w}x${f.screen.h}`;
        if (!f.sent) return text(`${d} unchanged since frame ${f.seq} at ${f.at}.`);
        const { w, h, scale } = f.image, jpg = await shielded(desk, web, a.desktop, f.image.jpg, scale);
        if (!jpg) return text(HIDDEN);
        return {
          content: [
            { type: 'image', data: jpg.toString('base64'), mimeType: 'image/jpeg' },
            { type: 'text', text: `${d}. Frame ${f.seq} at ${f.at}. Image ${w}x${h} (scale ${scale.toFixed(4)}). Screen x = image x / ${scale.toFixed(4)}.` },
          ],
        };
      })),
  ];
}
