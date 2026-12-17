import { fork } from 'node:child_process';

// The running helpers. They are separate processes: closeAll() ends them when the app quits, and so does a normal exit
// of this process. A helper sees a crashed parent only between native calls (whisper.js exits on disconnect).
const live = new Set();
export function closeAll() {
  for (const close of [...live]) close();
}
process.on('exit', closeAll);

// Native drivers can abort a process. Keep the parent alive and reject the outstanding requests.
export function helper(url) {
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  for (const key of ['PATH', 'SystemRoot', 'HOME', 'TEMP', 'TMP', 'LD_LIBRARY_PATH', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'CUDA_VISIBLE_DEVICES']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Let glibc return large temporary model buffers instead of keeping them in the heap.
  if (process.platform === 'linux') env.MALLOC_MMAP_THRESHOLD_ = '131072';
  const child = fork(url, [], { env, windowsHide: true, execArgv: [], serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const pending = new Map();
  let seq = 0;
  child.unref();
  child.channel.unref();
  function fail() {
    for (const { reject } of pending.values()) reject(new Error('Speech helper stopped.'));
    pending.clear();
    child.channel?.unref();
  }
  child.on('error', fail);
  child.on('disconnect', fail);
  child.on('message', ({ id, result, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (!pending.size) child.channel?.unref();
    if (error) job.reject(new Error(error));
    else job.resolve(result);
  });

  // Set at close: the IPC channel can still read as connected for a moment while the child dies.
  let closed = false;
  function close() {
    closed = true;
    live.delete(close);
    fail();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  live.add(close);
  child.on('exit', () => live.delete(close));
  function call(data) {
    return new Promise((resolve, reject) => {
      if (closed || !child.connected) return reject(new Error('Speech helper is unavailable.'));
      const id = ++seq;
      const timer = setTimeout(close, 60000);
      pending.set(id, {
        reject(err) { clearTimeout(timer); reject(err); },
        resolve(result) { clearTimeout(timer); resolve(result); },
      });
      child.channel.ref();
      child.send({ id, data }, (err) => { if (err) close(); });
    });
  }
  return { call, close, pid: child.pid, get connected() { return child.connected; } };
}
