// The in-process client of the daemon. It joins the daemon's Ipc as one more subscriber, so the app gets the same event
// objects as a control socket client (SPEC.md), and its commands pass the same checks (ipc.js validate).
import { validate } from '../src/ipc.js';

// ipc: the daemon's Ipc. onEvent(ev) gets every event to this client. Returns send(msg), request(msg, until, ms), close().
export function connect(ipc, onEvent) {
  // Ipc writes JSON lines to its clients; this client reads each line back into the event object.
  const client = {
    destroyed: false, writable: true, writableLength: 0,
    write(line) { onEvent(JSON.parse(line)); },
    destroy() { this.destroyed = true; ipc.subscribed.delete(this); },
  };
  const send = (msg) => {
    if (client.destroyed) return;
    const { cmd, error } = validate(msg);
    if (error) return onEvent({ ev: 'error', source: 'ipc', message: error });
    ipc.emit('command', cmd, client);
  };
  // One command with an answer for the caller: its replies go to a client of its own, not to the subscribers. It gives
  // { error } at the first error reply, the first reply that until(ev) accepts, or, with no until, true when the
  // command's work ends. The daemon's handler returns the promise of an async command (removeModel, sampleVoice), which
  // EventEmitter.emit drops, so the handlers are called here.
  const request = (msg, until = null, ms = 0) => new Promise((resolve) => {
    if (client.destroyed) return resolve({ error: 'Pilot is closing.' });
    const { cmd, error } = validate(msg);
    if (error) return resolve({ error });
    let timer = null, done = false;
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const own = { destroyed: false, writable: true, writableLength: 0, destroy() {},
      write(line) { const ev = JSON.parse(line); if (ev.ev === 'error') finish({ error: ev.message }); else if (until?.(ev)) finish(ev); } };
    if (ms) timer = setTimeout(() => finish({ error: 'Pilot did not answer in time. Try again.' }), ms);
    Promise.all(ipc.listeners('command').map((fn) => fn(cmd, own)))
      .then(() => { if (!until) finish(true); }, (e) => finish({ error: e?.message || 'The command failed.' }));
  });
  send({ cmd: 'subscribe' });
  return { send, request, close: () => client.destroy() };
}
