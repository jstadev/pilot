// App-only state that is not a setting: window positions and the end of the first run. One JSON file, 0600, written
// through a temporary file so a crash never leaves half of it.
import fs from 'node:fs';
import path from 'node:path';

export function prefs(file) {
  let data = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) data = raw;
  } catch { /* missing or broken: start empty */ }
  return {
    get: (key) => data[key] ?? null,
    set(key, value) {
      data = { ...data, [key]: value };
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
  };
}
