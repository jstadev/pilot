// Linux desktop entry. xdg-desktop-portal knows an app only by the desktop file of its app id ("App info not found"),
// and without it the GlobalShortcuts portal refuses the hotkeys. The deb and pacman packages install one in
// /usr/share/applications; an AppImage or a dev copy writes its own to ~/.local/share/applications.
import fs from 'node:fs';
import path from 'node:path';

// id: the app id ("pilot" or "pilot-dev"), name: the menu name, exec: the program path. dataHome and dataDirs: the
// XDG data folders. Returns the file it wrote, or null when one exists or the path cannot go in an Exec line.
export function desktopEntry({ id, name, exec, dataHome, dataDirs }) {
  if (!/^[a-z][a-z0-9-]*$/.test(id) || /["`$\\\n]/.test(exec)) return null;
  if (dataDirs.some((d) => fs.existsSync(path.join(d, 'applications', `${id}.desktop`)))) return null;
  const file = path.join(dataHome, 'applications', `${id}.desktop`);
  const text = `[Desktop Entry]\nType=Application\nName=${name}\nExec="${exec}"\nStartupWMClass=${id}\nCategories=Utility;\nTerminal=false\n`;
  try { if (fs.readFileSync(file, 'utf8') === text) return null; } catch { /* not there yet */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', text, { mode: 0o644 });
  fs.renameSync(file + '.tmp', file);
  return file;
}
