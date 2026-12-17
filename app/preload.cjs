// The only door between a renderer and the main process. Sandboxed preloads load as CommonJS.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pilot', {
  // Control commands of SPEC.md, e.g. { cmd: 'listen', on: 'toggle' }; replies come as events.
  send: (msg) => ipcRenderer.send('cmd', msg),
  // Every event of the core (SPEC.md), plus { ev: 'models' } and { ev: 'agent_download' } download progress, and
  // { ev: 'exported', path } when the settings file is saved.
  onEvent: (fn) => ipcRenderer.on('ev', (_e, ev) => fn(ev)),
  // App calls: hello, open, close, quit, show, loginStatus, login, logout, openKeyPage, ensureAgent, models, ensureModel, removeModel, sampleVoice,
  // cloudVoices, doctor, feed, mics, firstRunDone.
  call: (name, ...args) => ipcRenderer.invoke('app', name, ...args),
  // One microphone frame: 16 kHz mono Int16 samples.
  mic: (frame) => ipcRenderer.send('mic', frame),
});
