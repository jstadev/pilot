import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wav } from '../wav.js';

function run(command, args, signal, data, file) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, stdio: [data ? 'pipe' : 'ignore', 'ignore', 'ignore'],
      env: file ? { ...process.env, PILOT_PLAY_FILE: file } : process.env,
    });
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    let failure;
    child.on('error', (err) => { failure = err; });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure || code) reject(failure || new Error('Audio playback failed.'));
      else resolve();
    });
    if (data) {
      child.stdin.on('error', (err) => { failure ??= err; });
      child.stdin.end(data);
    }
  });
}

export async function play(pcm, rate, { signal } = {}) {
  if (!(pcm instanceof Int16Array) || !Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new TypeError('Invalid playback audio.');
  signal?.throwIfAborted();
  if (!pcm.length) return;
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  if (process.platform === 'linux') {
    try {
      await run('pw-play', ['--raw', '--rate', String(rate), '--channels', '1', '--format', 's16', '-'], signal, data);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      await run('aplay', ['-q', '-t', 'raw', '-f', 'S16_LE', '-r', String(rate), '-c', '1', '-'], signal, data);
    }
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-'));
  const file = join(dir, 'answer.wav');
  try {
    await writeFile(file, wav(data, rate), { mode: 0o600, flag: 'wx', signal });
    if (process.platform === 'darwin') await run('afplay', [file], signal);
    else if (process.platform === 'win32') {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference="Stop"; (New-Object System.Media.SoundPlayer $env:PILOT_PLAY_FILE).PlaySync()'], signal, null, file);
    } else throw new Error('Audio playback is unavailable on this system.');
  } finally { await rm(dir, { recursive: true, force: true }); }
}
