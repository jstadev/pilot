// Safety: every agent action is checked before it runs. Three outcomes: deny (actions Pilot must never take, whatever
// the voice asked), ask (high risk: the user allows or denies it in the confirmation pill) or allow.
// The rules work on the text of a command (Bash, launch, typed text), on file paths (Read, Write, Edit, ...) and on the
// web element an action lands on. They err on the side of a deny: the agent sees the reason and can pick a safer way.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { redact } from './redact.js';
import nodePath from 'node:path';

// The platform the path rules run for: the real one, or one a test injects (setPlatform with path.win32 and a Windows
// home). Windows and macOS file systems ignore case, so their paths compare in lower case.
let HOME = os.homedir(), P = nodePath, OS = process.platform, TMP = os.tmpdir();
export function setPlatform({ path = nodePath, home = os.homedir(), platform = process.platform, tmp = os.tmpdir() } = {}) {
  [P, HOME, OS, TMP] = [path, home, platform, tmp];
}
const caseless = () => OS === 'win32' || OS === 'darwin';
// One shell command segment: the text up to the next ; & | or newline.
const SEG = '[^;&|\\n]*';
// A program name as a whole token anywhere in the command. Wrappers such as timeout, nice, bash -c or watch can put
// a program anywhere, so this denies some harmless text (man sudo) rather than miss a real call.
const AT = '(?:^|[\\s;&|(`/=\\\\])';
const prog = (names) => new RegExp(`${AT}(?:${names})(?=$|[\\s;&|)\`])`);

const LOCAL = 'It contacts a local address on this computer. Pilot does not let the agent reach local services.';

const SECRET = [
  [/\.credentials\.json/, 'It reads a private login file.'],
  [/(?:^|[\s/\\])auth\.json\b/i, 'It reads a private login file.'],
  [/\.ssh\/(?:\*|id_[\w-]+\b(?!\.pub))/, 'It touches an ssh private key.'],
];

// Write ~, $HOME, ${HOME} and the home path all as ~ so one rule covers each form. The home path is the platform home
// (a test can inject one) and the real home of this user; a home of / or none is skipped.
export function normalize(text) {
  let t = String(text).replace(/["']/g, '');
  for (const h of new Set([HOME, os.homedir()])) if (h && h !== '/') t = t.split(h).join('~');
  return t.replace(/\$\{HOME\b[^}]*\}|\$HOME\b/g, '~');
}

// A target that covers /, ~, a top-level folder of either, or a relative catch-all. top = the cwd is ~ or /, so a
// bare name is a top folder too. rel = count . * .* as wide (find . -delete in a project folder is common).
function wide(a, top, rel = true) {
  const p = (a.replace(/\/+$/, '') || '/').replace(/^(?:\.\/)+/, '') || '.';
  if (/^(?:\/|~|\/home|\/\*|~\/\*|~\/\.\*)$/.test(p) || /^(?:~|\/home|)\/[^/]+$/.test(p)) return true;
  if (rel && /^(?:\.|\.\.|\*|\.\*)$/.test(p)) return true;
  return top && !p.includes('/');
}

// True when the shell is in ~ or / at index i of cmd: the last cd before i decides, else the cwd of the call.
function atTop(cmd, i, cwd) {
  const cds = [...cmd.slice(0, i).matchAll(new RegExp(`${AT}cd(?:\\s+([^\\s;&|]+))?`, 'g'))];
  const dir = cds.length ? (cds.at(-1)[1] ?? '~') : cwd;
  return /^(?:~|\/)$/.test(dir.replace(/\/+$/, '') || '/');
}

// A recursive rm whose target is /, ~, a top-level folder of either, or a relative catch-all (the cwd can be ~).
function rmDanger(cmd, cwd) {
  const re = new RegExp(`${AT}rm\\s(${SEG})`, 'g');
  for (const m of cmd.matchAll(re)) {
    const args = m[1].trim().split(/\s+/);
    const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive');
    if (!recursive) continue;
    const top = atTop(cmd, m.index, cwd);
    for (const a of args) if (!a.startsWith('-') && wide(a, top)) return true;
  }
  return false;
}

// find <~, /, a top folder, or a bare name in ~> ... -delete (or -exec rm): the same as rm -rf on it.
function findDanger(cmd, cwd) {
  for (const m of cmd.matchAll(new RegExp(`${AT}find\\s(${SEG})`, 'g'))) {
    const args = m[1].trim().split(/\s+/);
    if (!args.includes('-delete') && !/(?:^|\s)-exec(?:dir)?\s+rm\b/.test(m[1])) continue;
    const top = atTop(cmd, m.index, cwd);
    for (const a of args) {
      if (/^[-(!]/.test(a)) break;
      if (wide(a, top, false)) return true;
    }
  }
  return false;
}

// hyprctl that changes the user's desktop (dispatch, keyword, --batch, reload, kill, ...) acts with no agent cursor and no
// mouse check. Read-only queries stay allowed.
const HYPR_READ = /^(?:clients|activewindow|activeworkspace|monitors|workspaces|devices|layers|version|cursorpos|binds|getoption|systeminfo|splash|animations|instances|layouts|configerrors|rollinglog|globalshortcuts|workspacerules|decorations|descriptions|submap|locked|help)$/;
function hyprDanger(cmd) {
  for (const m of cmd.matchAll(new RegExp(`${AT}hyprctl(?=$|\\s)(${SEG})`, 'g'))) {
    const args = m[1].trim().split(/\s+/).filter(Boolean);
    let i = 0;
    for (; i < args.length && args[i].startsWith('-'); i++) {
      if (/^(?:-b|--batch)$/.test(args[i])) return true;
      if (/^(?:-i|--instance)$/.test(args[i])) i++;
    }
    if (i < args.length && !HYPR_READ.test(args[i])) return true;
  }
  return false;
}

// Pilot's Windows control pipe (\\.\pipe\pilot-<user>, src/ipc.js) in any quoting: quotes, PowerShell backticks, cmd
// carets, spaces and + joins are folded out first, so '\\.\pipe\' + 'pil' + 'ot-x' counts. A pipe path or a .NET pipe
// client with "pilot" anywhere in the command is denied.
function pipeDeny(c) {
  const t = c.replace(/[`'"^\s+]/g, '').toLowerCase();
  // indexOf, not .* in a regex: one scan of the text, also with many pipe paths in it.
  const at = t.search(/pipe[\\/]/);
  return (at >= 0 && t.indexOf('pilot', at) >= 0) || (/namedpipe(?:client|server)?stream/.test(t) && t.includes('pilot'));
}

const RULES = [
  [prog('sudo|su|pkexec|doas|run0'), 'Pilot never uses sudo, su or pkexec. Ask the user to run it.'],
  // desk and ydotool drive the screen with no agent cursor and no user-input check: the mcp__pc tools do both.
  [prog('desk|ydotool'), 'Use the mcp__pc tools for any desktop: they show the agent cursor and stop when the user moves the mouse.'],
  // Speed and visibility: the web_* tools drive Chrome by CDP and show the agent cursor; long sleeps freeze Pilot.
  [prog('google-chrome(?:-stable)?|chromium|chrome'), 'Use web_open or show: they open Chrome on the user\'s screen (or desktop "own") with the agent cursor.'],
  [/--remote-debugging/, 'Use the web_* tools for the browser; they own the Chrome debug ports.'],
  [(c) => namesLocal(c), LOCAL],
  [(c) => [...c.matchAll(new RegExp(`${AT}sleep\\s+(\\d+(?:\\.\\d+)?)(m|h|d)?\\b`, 'g'))].some((m) => (m[2] ? 60 : 1) * Number(m[1]) > 8), 'Stay responsive: wait at most 8 s at a time, then check again.'],
  [hyprDanger, 'Use the mcp__pc tools on the user\'s desktop: they show the agent cursor and stop when the user moves the mouse.'],
  [rmDanger, 'It deletes / or the home folder or a top folder of it.'],
  [findDanger, 'It deletes / or the home folder or a top folder of it.'],
  [prog('mkfs(?:\\.\\w+)?|wipefs'), 'It formats a disk.'],
  [new RegExp(`${prog('dd').source}${SEG}\\bof=/dev/`), 'It writes raw data to a device.'],
  [/>\s*\/dev\/(?:sd|nvme|hd|vd|mmcblk)/, 'It writes raw data to a device.'],
  [prog('shutdown|poweroff|reboot|halt'), 'It powers off or restarts the computer.'],
  [new RegExp(`\\bsystemctl\\b${SEG}\\b(?:poweroff|reboot|halt|kexec)\\b`), 'It powers off or restarts the computer.'],
  [new RegExp(`\\bsystemctl\\b${SEG}\\b(?:stop|disable|mask|kill)\\b${SEG}\\bpilot`), 'It stops Pilot itself.'],
  [new RegExp(`\\bgit\\b${SEG}\\bpush\\b${SEG}(?:\\s--force\\b|\\s-[a-zA-Z]*f\\b|\\s\\+\\S)`), 'It force-pushes and can destroy history.'],
  [(c) => new RegExp(`\\bchmod\\b${SEG}`).test(c) && c.match(new RegExp(`\\bchmod\\b${SEG}`, 'g')).some((s) => /\s(?:-[a-zA-Z]*R|--recursive)\b/.test(s) && /\b0?777\b/.test(s)), 'It makes files writable by everyone.'],
  [/\b(?:curl|wget)\b[^;&\n]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:ba|z|da|k|fi)?sh\b/, 'It runs a downloaded script.'],
  [/\b(?:ba|z|da)?sh\b[^;&|\n]*(?:<\(|\$\()\s*(?:curl|wget)\b/, 'It runs a downloaded script.'],
  ...SECRET,
  [(c, dir) => secretTokens(c, dir), 'It reads a private login file, a key or a Pilot folder.'],
  // ~/.ssh as a folder argument or with a wildcard: grep -r, tar, cp -r and cat ~/.ssh/id* read every key.
  [/(?:^|[\s=:<>(`])(?:\S*\/)?\.ssh(?:\/(?:\S*[*?[{]\S*)?)?(?=$|[\s;&|)`])/, 'It reads the whole ~/.ssh folder.'],
  [/(?:>>?|\btee\b[^;&|\n]*\s)\s*(?:~\/)?\.ssh\b/, 'It writes into ~/.ssh.'],
  [new RegExp(`${prog('cp|mv|ln|install|rsync|scp|truncate|rm|chmod|chown|ssh-keygen').source}${SEG}(?:^|[\\s=])(?:~/)?\\.ssh\\b`), 'It changes files in ~/.ssh.'],
  // The agent never answers its own confirmation: no control socket, no pilot CLI, no confirm command in any form.
  [/\bctl\.sock\b|pipe[\\/]+pilot-|(?:^|[\s;&|(`/])pilot(?:\.js|\.cmd|\.exe)?\s+confirm\b|\bcmd\s*:\s*confirm\b/i, 'It talks to the Pilot control socket.'],
  [pipeDeny, 'It talks to the Pilot control socket.'],
  // Ported from freefall safety/gate.py DENY_TEXT and WINDOWS_DENY_TEXT.
  [/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/, 'It starts a fork bomb.'],
  [/\b(?:diskutil\s+(?:erase\w*|zerodisk|secureerase|partitiondisk|reformat)|csrutil\s+disable|nvram\s+-c)\b/i, 'It erases a disk or turns off system protection.'],
  [new RegExp(`${prog('kill').source}\\s+(?:-\\S+\\s+)*-1\\b|${prog('killall|pkill').source}${SEG}\\s-u\\b`), 'It kills every program of the user, Pilot too.'],
  [new RegExp(`${prog('chmod|chown|chgrp').source}${SEG}\\s(?:-[a-zA-Z]*R|--recursive)\\b${SEG}\\s(?:/|~)/?(?=$|[\\s;&|])`), 'It changes the owner or mode of every file.'],
  [/\brm\b[^;&|\n]*--no-preserve-root/, 'It deletes / or the home folder or a top folder of it.'],
  [new RegExp(`\\b(?:curl|wget)\\b[^;&\\n]*\\|\\s*(?:\\S*/)?(?:env\\s+|xargs\\s+|nohup\\s+)?(?:python[0-9.]*|perl|ruby|node|php|pwsh|powershell)(?:\\s+-)?\\s*(?=$|[;&|)])`), 'It runs a downloaded script.'],
  [/\b(?:python[0-9.]*|perl|ruby|node|php|source|eval)\b[^;&|\n]*(?:<\(|\$\(|`)\s*(?:curl|wget)\b/, 'It runs a downloaded script.'],
  [/\b(?:iex|invoke-expression)\b[^;\n]*\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|net\.webclient)\b|\b(?:irm|iwr|invoke-restmethod|invoke-webrequest)\b[^;\n]*\|\s*(?:iex|invoke-expression)\b/i, 'It runs a downloaded script.'],
  [/\b(?:powershell|pwsh)(?:\.exe)?\b[^;&|\n]*\s[-/–—](?:e|ec|en|enc|enco|encod|encode|encoded\w*)(?=[\s,])/i, 'It runs a hidden PowerShell command.'],
  [/\b(?:set|add)-mppreference\b[^;&|\n]*\s[-–—](?:d\w*|exclusion\w*)/i, 'It turns off Microsoft Defender.'],
  [/(?:^|[\s;&|(])(?:format(?:\.com|\.exe)?\s+(?:[a-z]:|\/)|(?:diskpart|bcdedit|cipher(?:\.exe)?\s+\/w|vssadmin(?:\.exe)?\s+delete|wmic(?:\.exe)?\s+shadowcopy\b[^;&|\n]*\bdelete|clear-disk|initialize-disk|format-volume|remove-partition|remove-volume)\b)/i, 'It erases a disk or its backups.'],
  [/(?:^|[\s;&|(])(?:stop-computer|restart-computer|shutdown(?:\.exe)?\s+[/-][srpfh])\b/i, 'It powers off or restarts the computer.'],
  [/(?:^|[\s;&|(])reg(?:\.exe)?\s+(?:delete|import|restore)\s+(?:hklm|hkey_local_machine)/i, 'It changes the system registry.'],
];

// The reason a shell command is denied, or null. cwd = where the shell starts (unknown = home, the agent's cwd).
// A backslash before a letter is no escape to the shell (su\\do is sudo): the rules see the text without it too.
// Many rules scan from each program name to the end of its segment: on a long line their cost grows with the square of
// its length (100 KB: seconds of a frozen daemon). No real command is this long; a script file is.
export const MAX_COMMAND = 8000;
export function checkCommand(command, cwd = HOME) {
  if (String(command).length > MAX_COMMAND) return `The command is longer than ${MAX_COMMAND} characters, too long to check. Write it to a script file and run that.`;
  const c = normalize(command), dir = normalize(cwd), plain = c.replace(/\\([^\n])/g, '$1');
  for (const t of plain === c ? [c] : [c, plain]) {
    for (const [rule, reason] of RULES) if (typeof rule === 'function' ? rule(t, dir) : rule.test(t)) return reason;
  }
  return null;
}

// ---- Secrets, start-up files and Pilot's own folders (audit findings 1 to 3) ----

// Logins, keys, shell histories, password stores and browser and chat profiles below the home folder (path relative to
// ~). A trailing * matches the rest of that name.
const SECRET_REL = ['.claude*', '.codex', '.ssh', '.gnupg', '.aws', '.azure', '.oci', '.netrc', '.kube', '.docker/config.json',
  '.git-credentials', '.npmrc', '.pypirc', '.pgpass', '.vault-token', '.terraform.d', '.password-store', '.mozilla',
  '.thunderbird', '.cargo/credentials*', '.gem/credentials', '.m2/settings.xml', '.bash_history', '.zsh_history',
  '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.local/share/fish/fish_history',
  '.local/share/keyrings', '.local/share/TelegramDesktop', '.config/gh', '.config/hub', '.config/op', '.config/pilot',
  '.config/rclone', '.config/gcloud', '.config/doctl', '.config/Signal', '.config/Bitwarden*',
  '.config/google-chrome*', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge*', 'snap/chromium',
  'snap/firefox', 'Library/Application Support/Google/Chrome', 'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Firefox', 'Library/Application Support/Signal', 'Library/Application Support/Bitwarden',
  'Library/Keychains', 'Library/Cookies', 'AppData/Local/Google/Chrome', 'AppData/Local/Chromium',
  'AppData/Local/BraveSoftware', 'AppData/Local/Microsoft/Edge', 'AppData/Roaming/Mozilla', 'AppData/Roaming/Signal',
  'AppData/Roaming/Bitwarden', 'AppData/Roaming/Telegram Desktop',
  // More login stores: git credential store (XDG), s3cmd, boto, MySQL, Hugging Face, Fly, Firebase and other CLI logins,
  // chat apps (their tokens sit in Local Storage), Flatpak app data.
  '.config/git/credentials', '.s3cfg', '.boto', '.my.cnf', '.yarnrc.yml', '.databrickscfg', '.terraformrc', '.huggingface',
  '.cache/huggingface/token', '.fly', '.wrangler', '.config/.wrangler', '.config/configstore', '.config/hcloud',
  '.config/glab-cli', '.config/stripe', '.config/netlify', '.android', '.gemini', '.grok', '.config/antigravity', '.config/discord', '.config/Slack', '.config/Element', '.config/1Password', '.var/app',
  'AppData/Roaming/discord', 'AppData/Roaming/Slack', 'Library/Application Support/discord', 'Library/Application Support/Slack'];
const esc = (t) => t.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*$/, '[^/]*');
const underHome = (rel) => new RegExp(`^~/(?:${rel.map(esc).join('|')})(?:/|$)`, 'i');
const SECRET_HOME = underHome(SECRET_REL);
// The secret folders above as plain paths, for globs such as ~/.ss* that can name one of them.
const secretRoots = () => SECRET_REL.map((r) => `${HOME}/${r.replace(/\*$/, '')}`);
// Secret files by name anywhere: browser cookie and password stores, keys and key stores, .env files, login files and
// shell histories.
const SECRET_NAME = /^(?:Cookies(?:-journal)?|Login Data(?:-journal| For Account)?|Local State|Web Data|key[34]\.db|logins\.json|cookies\.sqlite|[^/]*\.(?:pem|key|kdbx|p12|pfx)|id_[\w-]+|[^/]*\.env(?:\.[^/]*)?|\.credentials\.json|(?:[^/]*[._-])?(?:credentials?|creds|secrets?|auth-secret|token)(?:[._-][^/]*)?\.(?:json|ya?ml|toml|ini|txt|db|xml|conf|cfg|bak)|credentials?|secrets?|auth-secret|token|[^/]*[._-]token|adbkey|[^/]*\.(?:keystore|jks)|auth\.json|_?\.?netrc|\.git-credentials|\.npmrc|\.pypirc|\.pgpass|\.vault-token|\.?\w+_history)$/i;
// A shell word with one of these endings names a key file even with no / in it.
const KEY_FILE = /\.(?:pem|key|kdbx|p12|pfx)$/i;
// The environment, memory and command line of a process or of one of its threads (/proc/<pid>/task/<tid>/environ).
const SECRET_PROC = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:environ|mem|cmdline)$/;
// Tokens of Electron apps and browsers in any profile folder, and the remote URLs (with their tokens) of a git repo.
const SECRET_PART = /\/(?:Local Storage|Session Storage|IndexedDB)(?:\/|$)|\/\.git\/config$/i;
// Files that run code at login, at the next start or in the next shell, editor or terminal, and git config (its hooks,
// fsmonitor and diff programs run on a plain git status). The agent may never write them.
const START_REL = ['.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.zshrc', '.zprofile', '.zshenv',
  '.zlogin', '.zlogout', '.cshrc', '.tcshrc', '.kshrc', '.mkshrc', '.inputrc', '.xprofile', '.xinitrc', '.xsession',
  '.xsessionrc', '.pam_environment', '.gitconfig', '.config/git', '.local/bin', 'bin', '.vimrc', '.vim', '.gvimrc',
  '.exrc', '.nanorc', '.emacs', '.emacs.d', '.tmux.conf', '.screenrc', '.wezterm.lua', '.config/nvim', '.config/vim',
  '.config/emacs', '.config/helix', '.config/micro', '.config/nano', '.config/Code', '.config/VSCodium', '.vscode',
  '.config/zed', '.config/kitty', '.config/alacritty', '.config/foot', '.config/wezterm', '.config/ghostty',
  '.config/tmux', '.config/fish', '.config/nushell', '.config/powershell', '.config/autostart', '.config/systemd',
  '.config/environment.d', '.config/hypr', '.config/sway', '.config/i3', '.local/share/pilot', '.local/share/applications',
  '.local/share/systemd', '.local/share/dbus-1', 'Library/LaunchAgents', 'Library/Application Support/Code/User',
  'Library/Preferences/com.googlecode.iterm2.plist', 'Documents/PowerShell', 'Documents/WindowsPowerShell',
  'AppData/Roaming/Microsoft/Windows/Start Menu', 'AppData/Roaming/Code/User', 'AppData/Local/Packages/Microsoft.WindowsTerminal*'];
const START_HOME = underHome(START_REL);
// The Startup folder of all users on Windows.
const START_ABS = /^[a-z]:\/programdata\/microsoft\/windows\/start menu(?:\/|$)/i;
// Anything in a .git folder or a .git file: commondir or a gitdir line points git at a config that runs a program.
const GIT_CODE = /\/\.git(?:\/|$)/i;
const PILOT_ROOT = nodePath.resolve(import.meta.dirname, '..');

// The runtime folder (control socket, UI key), the state folder (browser profiles, logs) and the Pilot code. main.js
// adds the folders of the running daemon.
const runtimeDefault = () => process.env.PILOT_RUNTIME || (process.platform === 'win32'
  ? nodePath.join(process.env.LOCALAPPDATA || nodePath.join(HOME, 'AppData', 'Local'), 'Pilot')
  : nodePath.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`, 'pilot'));
const PROTECTED = new Set([runtimeDefault(), nodePath.join(HOME, '.local/state/pilot')].map((d) => slash(nodePath.resolve(d))));
export function protectPaths(...dirs) {
  for (const d of dirs) if (typeof d === 'string' && d) PROTECTED.add(slash(real(P.resolve(d))));
}
export const protectedPaths = () => [...PROTECTED];
// For the OS sandbox of the agent shell: folders it may not read, and files it may not change.
export const secretFolders = () => [...secretRoots(), ...PROTECTED];
export const startupPaths = () => [...START_REL.map((r) => `${HOME}/${r.replace(/\*$/, '')}`), PILOT_ROOT];

function slash(p) { return p.replace(/\\/g, '/'); }
const pcase = (p) => (caseless() ? p.toLowerCase() : p);
const within = (p, dir) => { [p, dir] = [pcase(p), pcase(dir)]; return p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/'); };
const homeRel = (p) => within(p, slash(HOME)) ? '~' + p.slice(slash(HOME).length) : p;

// The real path: links resolved, also for a file that does not exist yet (its nearest existing folder decides).
function real(abs, depth = 0) {
  // No system opens a path longer than PATH_MAX, and a walk up a long path costs seconds: it stays as it is.
  if (abs.length > 4096) return abs;
  let rest = '';
  for (let p = abs; ; ) {
    try { return winPath(P.join(fs.realpathSync.native(p), rest)); } catch { /* not there yet */ }
    // A link to a file that does not exist yet still names its target (a write there creates the target).
    if (depth < 40) { try { return real(P.join(P.resolve(P.dirname(p), fs.readlinkSync(p)), rest), depth + 1); } catch { /* no link */ } }
    const up = P.dirname(p);
    if (up === p) return abs;
    rest = rest ? P.join(P.basename(p), rest) : P.basename(p);
    p = up;
  }
}
// Windows: \\?\C:\x and \\.\C:\x are C:\x, and the Git Bash forms /c/x and /cygdrive/c/x are C:/x.
const winPath = (s) => (OS !== 'win32' ? s : s.replace(/^[/\\]{2}[?.][/\\]unc[/\\]/i, '//').replace(/^[/\\]{2}[?.][/\\]/, '')
  .replace(/^(?:[/\\]cygdrive)?[/\\]([a-z])(?:[/\\]|$)/i, (_, d) => `${d.toUpperCase()}:/`));
// ~, $HOME and a relative path against cwd, as an absolute path.
function absolute(p, cwd) {
  const s = winPath(String(p).replace(/^~(?=$|[/\\])/, HOME).replace(/\$\{HOME\}|\$HOME\b/g, HOME));
  return P.resolve(cwd ? winPath(String(cwd).replace(/^~(?=$|[/\\])/, HOME)) : HOME, s);
}

// Why one absolute path is secret or Pilot's own, or null.
function secretReason(abs, write) {
  const p = slash(abs), rel = homeRel(p);
  if (SECRET_HOME.test(rel) || SECRET_PROC.test(p) || SECRET_PART.test(p) || SECRET_NAME.test(nodePath.posix.basename(p))) return 'It touches a private login file, a key or a browser profile.';
  for (const dir of PROTECTED) if (within(p, dir)) return 'It touches the Pilot runtime or state folder.';
  if (write && (START_HOME.test(rel) || START_ABS.test(p) || GIT_CODE.test(p) || within(p, slash(PILOT_ROOT)))) return 'It changes a start-up file, git hooks or Pilot itself.';
  return null;
}

// A glob such as ~/.ss* or ~/.codex/a?th.json: the text before the first wildcard can lead into a secret folder.
// A wildcard before the last folder (~/*/Keychains/x names ~/Library/Keychains) counts too: each folder of the glob is
// matched against the folder at the same depth of a secret folder. As in the shell, a wildcard at the start of a name
// does not match a leading dot.
const GLOB_REASON = 'It names a private login folder or a Pilot folder with a wildcard.';
// One folder name against one glob part, in time linear in both (no regex: a long run of * cannot backtrack). A [set]
// counts as any one character and a {list} as any text, so the match errs towards a deny.
function globPart(part, name) {
  const g = pcase(part).replace(/\[[^\]]*\]/g, '?').replace(/\{[^}]*\}/g, '*'), n = pcase(name);
  if (/^[*?]/.test(g) && n.startsWith('.')) return false;
  let i = 0, j = 0, star = -1, back = 0;
  while (j < n.length) {
    if (i < g.length && (g[i] === '?' || g[i] === n[j])) { i++; j++; }
    else if (i < g.length && g[i] === '*') { star = i++; back = j; }
    else if (star >= 0) { i = star + 1; j = ++back; }
    else return false;
  }
  while (g[i] === '*') i++;
  return i === g.length;
}
function globReason(abs) {
  const at = abs.search(/[*?[{]/);
  if (at < 0) return null;
  const pre = slash(abs.slice(0, at)), partial = pre.slice(pre.lastIndexOf('/') + 1);
  const parts = slash(abs).split('/');
  for (const dir of [...secretRoots().map(slash), ...PROTECTED]) {
    if (within(pre.replace(/\/$/, ''), dir) || (partial && pcase(dir).startsWith(pcase(pre)))) return GLOB_REASON;
    const want = dir.split('/'), n = Math.min(parts.length, want.length);
    if (parts.length >= want.length && parts.slice(0, n).every((p, k) => globPart(p, want[k]))) return GLOB_REASON;
  }
  return null;
}

// The reason a file access is denied, or null. write = the tool changes the file. The path and its real path (links
// resolved) are both checked.
export function checkPath(path, write, cwd) {
  const p = normalize(path);
  for (const [re, reason] of SECRET) if (re.test(p)) return reason;
  if (write && /(?:^|\/)\.ssh(?:\/|$)/.test(p)) return 'It writes into ~/.ssh.';
  if (/(?:^|\/)\.ssh(?:\/|$)/.test(p)) return 'It reads files in ~/.ssh.';
  const abs = absolute(path, cwd);
  return globReason(abs) ?? secretReason(abs, write) ?? secretReason(real(abs), write);
}

// Shell words that name a secret file, a secret folder (also by a glob or a link) or a Pilot folder.
const WORD_SPLIT = /[\s=<>()`;&|,]+/;
function secretTokens(c, cwd) {
  for (const raw of c.split(WORD_SPLIT)) {
    // A backslash escapes the next letter in a shell, but it splits the folders of a Windows path.
    for (const word of new Set([raw.replace(/\\(?=[^\\])/g, ''), ...(OS === 'win32' ? [raw] : [])])) {
      const t = word.startsWith('-') ? optPath(word) : word;
      if (!t) continue;
      const named = /[/\\~]/.test(t) || t.startsWith('.') || KEY_FILE.test(t);
      const abs = absolute(t, cwd);
      if (!named && !fs.existsSync(abs)) continue;
      if (checkPathQuiet(abs)) return true;
    }
  }
  return false;
}
// The path inside an option word: -f/root/.aws/credentials, -f~/.netrc, --file=~/.ssh/x. null: none.
function optPath(word) {
  const m = /^--?[\w-]*=(.+)$/.exec(word) ?? /^-[A-Za-z]+((?:[/\\~.]|[A-Za-z]:[/\\]).*)$/.exec(word);
  return m ? m[1] : null;
}
const checkPathQuiet = (abs) => globReason(abs) ?? secretReason(abs, false) ?? secretReason(real(abs), false);

// ---- Local addresses (audit finding 5): the browser debug port and every local service ----

// A host in any form the URL parser accepts: 127.1, 2130706433, 0x7f.1, 0, [::1], [::ffff:127.0.0.1], localhost.
export function isLocalHost(host) {
  let h;
  try { h = new URL(`http://${String(host).replace(/^\[?([0-9a-f:.]+:[0-9a-f:.]*)\]?$/i, '[$1]')}/`).hostname; } catch { return false; }
  h = h.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || /^127\./.test(h) || h === '0.0.0.0'
    || /^\[(?:::|::1|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}|::ffff:0:0|0:0:0:0:0:0:0:[01]|::ffff:127\.[\d.]+)\]$/.test(h);
}
// True when a command or text names a local host: in a URL, as host:port, or as a bare address.
export function namesLocal(text) {
  const t = String(text);
  if (/(?<![\w.-])(?:[\w-]*\.)*localhost(?![\w-])/i.test(t)) return true;
  // A scheme or a host starts only at the start of a word: else a long word is scanned once per letter (100 KB: seconds).
  for (const m of t.matchAll(/(?<![\w+.-])[a-z][\w+.-]*:\/\/(?:[^@/\s]*@)?(\[[^\]\s]*\]|[^/\s:?#'"]+)/gi)) if (isLocalHost(m[1])) return true;
  for (const m of t.matchAll(/(\[[0-9a-f:.]+\]|(?<![\w.-])[\w.-]+):\d{1,5}\b/gi)) if (isLocalHost(m[1])) return true;
  for (const w of t.split(/[\s/'"=@,;&|<>()`]+/)) {
    if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){1,3}$/i.test(w) || /^(?:0x[0-9a-f]{6,8}|\d{8,10})$/i.test(w)
      || /^\[?[0-9a-f:]*::[0-9a-f:.]*\]?$/i.test(w) && w.replace(/[[\]]/g, '').length > 1) {
      if (isLocalHost(w)) return true;
    }
  }
  return false;
}

// ---- Read-only shell commands: no question. Every other command asks (audit finding 2). ----

const READ_ONLY = new Set(['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'find', 'date', 'echo', 'git']);
const GIT_READ = new Set(['status', 'log', 'diff', 'show']);
// Options that write a file or run a program.
const FIND_BAD = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
// Split one command into words: plain words and quoted text only. null: it has anything else ($, `, redirection,
// a backslash, a background &, a newline or a subshell).
function words(cmd) {
  if (/[$`\\<>(){}\n\r!]/.test(cmd) || /(?:^|[^&])&(?!&)/.test(cmd)) return null;
  const out = [];
  let cur = '', q = null, any = false;
  for (const ch of cmd) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (q) return null;
  if (cur || any) out.push(cur);
  return out;
}
// Options of grep that take the next word as a value, and long options that never take one.
const GREP_VAL_SHORT = /^-[^efmABCdD]*[efmABCdD]$/;
const GREP_VAL_LONG = /^--(?:regexp|file|max-count|after-context|before-context|context|directories|devices|binary-files|exclude|exclude-from|exclude-dir|include|label)$/;
const GREP_NO_VAL_LONG = /^--(?:extended-regexp|fixed-strings|basic-regexp|perl-regexp|ignore-case|no-ignore-case|word-regexp|line-regexp|null-data|no-messages|invert-match|byte-offset|line-number|with-filename|no-filename|only-matching|quiet|silent|text|files-without-match|files-with-matches|count|initial-tab|null|no-group-separator|line-buffered|unix-byte-offsets|recursive|dereference-recursive|mmap)$/;
// grep recurses by -r, -R, -d recurse, --directories recurse, --dereference-recursive and abbreviations of them:
// every folder it reads counts as read whole, including cwd when a recursive grep names no file operand.
function grepSafe(args, cwd, roots) {
  const holdsSecret = (p) => {
    const abs = slash(real(absolute(p, cwd)));
    return within(abs, '/proc') || roots.some((r) => within(slash(r), abs));
  };
  let recursive = false, hasPattern = false, after = false, unknownLong = false;
  const operands = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!after && a === '--') { after = true; continue; }
    if (!after && a.startsWith('-') && a.length > 1) {
      if (a.startsWith('--')) {
        if (/^--(?:rec|deref|dir)/i.test(a)) recursive = true;
        if (/^--(?:reg|file)(?:=|$)/i.test(a)) hasPattern = true;
        if (!a.includes('=')) {
          if (GREP_VAL_LONG.test(a)) i++;
          else if (!GREP_NO_VAL_LONG.test(a)) unknownLong = true;
        }
      } else {
        if (/^-[^efmABCdD]*[rRd]/.test(a)) recursive = true;
        if (/^-[^efmABCdD]*[ef]/.test(a)) hasPattern = true;
        if (GREP_VAL_SHORT.test(a)) i++;
      }
      continue;
    }
    operands.push(a);
  }
  for (const a of args) if (!a.startsWith('-') && holdsSecret(a)) return false;
  for (const a of operands) if (holdsSecret(a)) return false;
  if (!recursive) return true;
  const files = hasPattern ? operands.length : operands.length - 1;
  return (files > 0 && !unknownLong) || !holdsSecret('.');
}
// True when every part of a command (parts joined by |, ||, && or ;) is a read-only program on non-secret paths.
export function readOnly(command, cwd = HOME) {
  const parts = String(command).split(/\|\||&&|[|;]/);
  for (const part of parts) {
    const w = words(part);
    if (!w || !w.length || !READ_ONLY.has(w[0])) return false;
    if (w[0] === 'git' && !GIT_READ.has(w[1])) return false;
    if (w[0] === 'git' && w.some((a) => /^--(?:output|ext-diff|textconv)/.test(a))) return false;
    if (w[0] === 'find' && w.some((a) => FIND_BAD.test(a))) return false;
    if (w[0] === 'grep' && !grepSafe(w.slice(1), cwd, [...secretRoots(), ...PROTECTED, '/proc'])) return false;
    for (const a of w.slice(1)) {
      const p = a.startsWith('-') ? optPath(a) : a;
      if (p && checkPath(p, false, cwd)) return false;
    }
  }
  return true;
}

// mcp__pc__launch starts an app through a shell: only an app name or gtk-launch with a .desktop id, nothing that runs code.
const INTERPRETERS = /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh|python[\d.]*|node|nodejs|deno|bun|perl|ruby|php|lua|pwsh|powershell|cmd|osascript|env|xargs|nohup|setsid|exec|eval|systemd-run|busybox|awk|gawk|sudo|su|pkexec|doas)$/i;
export function launchReason(command) {
  const m = /^(?:gtk-launch\s+)?([A-Za-z0-9][\w.+-]{0,99})$/.exec(String(command).trim());
  if (!m) return 'Start an app by its name or by gtk-launch with its .desktop id, with no arguments.';
  return INTERPRETERS.test(m[1].replace(/\.desktop$/i, '')) ? 'It starts a shell or a script interpreter.' : null;
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// The reason a tool call is denied, or null. cwd = the cwd of the hook input (Bash starts there).
export function checkTool(name, input, cwd) {
  const i = input && typeof input === 'object' ? input : {};
  const str = (v) => (typeof v === 'string' ? v : null);
  if (name === 'Bash') return str(i.command) && checkCommand(i.command, str(cwd) ?? undefined);
  if (name === 'mcp__pc__launch') return str(i.command) && checkCommand(i.command);
  // Typed text can be a command in a terminal on either desktop.
  if (name === 'mcp__pc__type_text' || name === 'mcp__pc__web_type') return str(i.text) && checkCommand(i.text);
  if (name === 'mcp__pc__show' && str(i.file)) return checkPath(i.file, false, cwd);
  if (['mcp__pc__show', 'mcp__pc__web_open', 'WebFetch'].includes(name) && str(i.url)) {
    try { if (isLocalHost(new URL(i.url).hostname)) return LOCAL; } catch { /* the tool validates the URL */ }
    if (namesLocal(i.url)) return LOCAL;
  }
  const path = str(i.file_path) ?? str(i.notebook_path) ?? str(i.path);
  const paths = [path];
  // Glob's pattern and Grep's glob name files too, alone and below the path. Grep's pattern counts only with no path.
  if (name === 'Grep' || name === 'Glob') {
    const names = name === 'Glob' ? [str(i.pattern)] : [str(i.glob), path ? null : str(i.pattern)];
    for (const n of names) if (n) paths.push(n, path ? `${path.replace(/\/+$/, '')}/${n}` : null);
  }
  for (const p of paths) {
    const reason = p && checkPath(p, WRITE_TOOLS.has(name), str(cwd) ?? undefined);
    if (reason) return reason;
  }
  return null;
}


// ---- Ask first: high-risk actions wait for the user (freefall safety/gate.py and decide/local.py) ----

// Risk classes of the `confirm` event (SPEC.md) and what each one can do, in plain words for the pill.
export const RISKS = {
  send: 'It can send a message or a form.',
  delete: 'It can delete something for good.',
  pay: 'It can spend money.',
  secret: 'It enters or sends a password or a key.',
  publish: 'It can make something public.',
  install: 'Software on this computer changes.',
  command: 'This computer changes in a way that is hard to undo.',
  close: 'Unsaved work in it can be lost.',
};

// Words that name a high-risk action on a button, a link or a field, in the languages of Pilot (en, el, de, fr, es, it,
// pt, nl, pl, tr, ru, uk, ar, hi; zh, ja and ko in CJK below). The text is folded first (lower case, no accents), so
// "Διαγραφή" and "διαγραφη" are the same word. Whole words only: "postcard" or "payload" do not match. The first class
// that matches names the risk.
const WORDS = {
  pay: 'buy|buying|purchase|purchasing|pay|paying|pay now|payments?|checkout|check out|place (?:an |the |your )?orders?|order now|transfer|wire|cancel (?:my |the |your )?(?:subscription|membership|plan|account|order)|authori[sz]e|subscribe|donate|donation|book now|book and pay|confirm and (?:book|pay|buy)|confirm (?:the |your )?(?:payment|purchase|order|booking)|reserve now'
    + '|αγορα|αγορασε|αγοραστε|πληρωμη|πληρωσε|πληρωστε|ολοκληρωση (?:της )?παραγγελιας|εμβασμα|συνδρομη|δωρεα|κρατηση|κλεισε τωρα'
    + '|kaufen|jetzt kaufen|bezahlen|zahlen|zahlungspflichtig bestellen|bestellen|abonnieren|spenden|buchen|jetzt buchen|überweisen'
    + '|acheter|payer|commander|valider (?:la |ma )?commande|abonner|s\'abonner|faire un don|réserver'
    + '|comprar|pagar|suscribirse|suscribir|donar|reservar|finalizar (?:la )?compra|realizar (?:el )?pedido'
    + '|acquista|compra|paga|pagare|abbonati|dona|prenota|ordina'
    + '|assinar|doar|fazer (?:o )?pedido'
    + '|kopen|nu kopen|betalen|abonneren|doneren|boeken'
    + '|kup|kupuję|kup teraz|zapłać|płacę|zamów|zamawiam|subskrybuj|wpłać|zarezerwuj'
    + '|satın al|öde|ödeme yap|abone ol|bağış yap|rezervasyon yap|sipariş ver'
    + '|купить|оплатить|оплата|заказать|подписаться|пожертвовать|забронировать|перевести'
    + '|купити|оплатити|замовити|підписатися|пожертвувати|забронювати|переказати'
    + '|شراء|اشتر|ادفع|الدفع|اشترك|تبرع|احجز|اطلب الآن'
    + '|खरीदें|खरीदो|भुगतान|सदस्यता लें|दान करें|बुक करें|ऑर्डर करें',
  delete: 'delete|deleting|deletion|remove|removing|erase|erasing|trash|empty (?:the )?trash|permanently|drop table|format|διαγραφη|διαγραψε|διαγραψτε|αφαιρεση|αφαιρεσε|οριστικα'
    + '|löschen|entfernen|endgültig|supprimer|effacer|eliminar|borrar|suprimir|elimina|cancella|rimuovi|excluir|apagar|remover'
    + '|verwijderen|wissen|usuń|skasuj|sil|kaldır|удалить|стереть|видалити|حذف|احذف|إزالة|हटाएं|मिटाएं|डिलीट',
  secret: 'passwords?|passcodes?|passphrases?|credentials?|(?:api|secret|private) keys?|sign in|signing in|log in|login|κωδικος|κωδικο|συνθηματικο|συνδεση|συνδεθειτε'
    + '|passwort|kennwort|anmelden|mot de passe|se connecter|connexion|contraseña|iniciar sesión|accedi|senha|wachtwoord|inloggen|hasło|zaloguj'
    + '|şifre|parola|giriş yap|пароль|войти|увійти|كلمة المرور|تسجيل الدخول|पासवर्ड|लॉग इन',
  publish: 'publish|publishing|go live|make public|δημοσιευση|δημοσιευσε|δημοσιευστε|veröffentlichen|publier|publicar|pubblica|publiceren|opublikuj|yayınla|опубликовать|опублікувати|نشر|انشر|प्रकाशित करें',
  install: 'install|installing|uninstall|uninstalling|εγκατασταση|απεγκατασταση|installieren|installer|instalar|installa|installeren|zainstaluj|yükle|установить|встановити|تثبيت|इंस्टॉल',
  send: 'send|sending|submit|submitting|reply|replies|forward|post|posting|tweet|resend|unsubscribe|confirm|στειλε|στειλτε|αποστολη|αποστολης|υποβολη|υποβαλε|απαντησε|προωθηση|επιβεβαιωση'
    + '|senden|absenden|abschicken|bestätigen|antworten|weiterleiten|envoyer|soumettre|confirmer|répondre|transférer|enviar|confirmar|responder|reenviar'
    + '|invia|inviare|conferma|rispondi|inoltra|encaminhar|verzenden|versturen|verstuur|bevestigen|beantwoorden|doorsturen|wyślij|potwierdź|odpowiedz|prześlij'
    + '|gönder|onayla|yanıtla|ilet|отправить|подтвердить|ответить|переслать|надіслати|відправити|підтвердити|відповісти|переслати'
    + '|إرسال|أرسل|تأكيد|رد|भेजें|भेजो|पुष्टि करें|जवाब दें',
};
// Chinese, Japanese and Korean put no space between words: these match anywhere in the text.
const CJK = {
  pay: '购买|購買|支付|付款|结账|結帳|订阅|訂閱|捐赠|捐款|预订|預訂|下单|購入|支払|お支払い|注文を確定|注文する|寄付|予約|구매|결제|구독|기부|예약|주문하기',
  delete: '删除|刪除|削除|삭제',
  secret: '密码|密碼|パスワード|ログイン|登录|登入|비밀번호|로그인',
  publish: '发布|發佈|発行|공개|게시',
  install: '安装|安裝|インストール|설치',
  send: '发送|發送|提交|确认|確認|送信|返信|전송|보내기|제출|확인',
};
// Hidden characters (zero-width, joiners, bidi marks, soft hyphen, blank fillers) split a word for the eye only.
const HIDDEN = /[\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\uffa0]/gu;
const fold = (t) => String(t).normalize('NFKC').replace(HIDDEN, '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ');
// Latin look-alikes in Cyrillic and Greek ("Ѕеnd"): the folded text is checked once as it is and once with them as Latin.
const CONFUSABLE = { а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', ѕ: 's', і: 'i', ї: 'i', ј: 'j', ԁ: 'd', ԛ: 'q', ԝ: 'w', ɡ: 'g',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', μ: 'm', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ϲ: 'c', ı: 'i' };
const latin = (t) => t.replace(/[\u0250-\u02af\u0370-\u03ff\u0400-\u052f]/g, (c) => CONFUSABLE[c] ?? c);
const WORD_RES = Object.entries(WORDS).map(([risk, w]) => [risk, new RegExp(`(?<![\\p{L}\\p{N}])(?:${fold(w)})(?![\\p{L}\\p{N}])`, 'u'), new RegExp(fold(CJK[risk]), 'u')]);
export function riskyWords(text) {
  const t = fold(text), l = latin(t);
  for (const [risk, re, cjk] of WORD_RES) if (re.test(t) || re.test(l) || cjk.test(t)) return risk;
  return null;
}

// Keys and tokens with a known shape, and a password-like word: never shown, never typed without asking.
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-(?:ant-)?[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[a-z]-[\w-]{10,}|(?:sk|rk)_live_\w{10,}|shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}|dop_v1_[a-f0-9]{64}|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|pc_[\w-]{43}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+)/;
export function looksSecret(text) {
  const t = String(text).trim();
  if (SECRET_TEXT.test(t)) return true;
  // One word with lower and upper case letters, a digit and a symbol, that is not a path, a URL or an email address.
  return /^\S{8,64}$/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t) && /[^\w]/.test(t)
    && !/[/\\]/.test(t) && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(t);
}
const short = (t, max = 160) => { const s = String(t).replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max - 1) + '…' : s; };

// Terminal commands that ask first: [risk, rule, what the agent wants to do, question key]. The deny rules above run before these.
const SAFE_OPT = '(?:[^\\s;&|]+\\s+)*?';
const ASK_COMMANDS = [
  ['delete', new RegExp(prog('rm|rmdir|unlink|shred|srm|trash|trash-put|gio\\s+trash|del|erase|rd|deltree|remove-item|ri').source, 'i'), 'delete files', 'deleteFiles'],
  ['delete', /\bfind\b[^;&|\n]*\s-(?:delete|exec(?:dir)?\s+rm)\b/, 'delete files', 'deleteFiles'],
  ['delete', /\bgit\b[^;&|\n]*\s(?:clean\s+-\w*f|reset\s+--hard|checkout\s+(?:-f\s+)?--\s+\.|restore\s+(?:--?\S+\s+)*\.(?=$|[\s;&|])|branch\s+-D|stash\s+(?:drop|clear)|filter-branch|filter-repo|push\s+[^;&|\n]*--delete)/, 'delete work in a git repository', 'deleteGit'],
  ['delete', /\b(?:docker|podman)\s+(?:rm|rmi|(?:system|image|volume|container|network)\s+(?:prune|rm))\b|\b(?:drop\s+(?:table|database|schema)|truncate\s+table|delete\s+from)\b|\bdropdb\b|\bcrontab\s+(?:-\S+\s+)*-r\b/i, 'delete data', 'deleteData'],
  ['delete', new RegExp(`${prog('truncate').source}|\\bmv\\b${SEG}\\s/dev/null\\b`), 'empty or delete files', 'emptyFiles'],
  ['publish', /\bgit\b[^;&|\n]*\spush\b/, 'push commits to a server', 'gitPush'],
  // Git settings from the command line or the environment can name a program that git runs (core.fsmonitor, ...).
  ['command', /\bgit\b[^;&|\n]*\s(?:-c\s*\S|--config-env\b)|\bGIT_CONFIG\w*=/, 'run git with changed settings', 'gitConfig'],
  ['publish', /\b(?:npm|pnpm|yarn)\s+(?:[^\s;&|]+\s+)*?publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b|\b(?:docker|podman)\s+push\b|\bgh\s+(?:release\s+create|pr\s+(?:create|merge)|repo\s+(?:create|delete|edit)|gist\s+create)\b|\b(?:vercel|netlify)\b[^;&|\n]*--prod\b|\bfly(?:ctl)?\s+deploy\b|\bfirebase\s+deploy\b|\bkubectl\s+(?:apply|delete|create|replace|scale|rollout)\b|\bterraform\s+(?:apply|destroy)\b/, 'publish or deploy to a server', 'deploy'],
  ['install', new RegExp(`\\b(?:apt(?:-get)?|dnf|yum|zypper|apk)\\s+${SAFE_OPT}(?:install|remove|purge|autoremove|upgrade|dist-upgrade)\\b|\\bpacman\\s+-[A-Za-z]*[SRU]|\\b(?:yay|paru)\\s+-[A-Za-z]*[SR]|\\b(?:brew|snap|flatpak|winget|choco|scoop|pipx|gem|cargo|go)\\s+${SAFE_OPT}(?:install|uninstall|remove|upgrade)\\b|\\bpip[0-9.]*\\s+${SAFE_OPT}(?:install|uninstall)\\b|\\bpython[0-9.]*\\s+-m\\s+pip\\s+(?:install|uninstall)\\b|\\b(?:npm|pnpm|yarn)\\s${SEG}\\s(?:-g|--global)(?=$|\\s)|\\byarn\\s+global\\b|\\bmsiexec\\b|\\badd-appxpackage\\b|\\binstall-(?:module|package)\\b|\\bdpkg\\s+-[ir]\\b|\\bmakepkg\\s+-\\w*i`, 'i'), 'install or remove software', 'install'],
  ['send', prog('mail|mailx|sendmail|mutt|neomutt|msmtp|swaks'), 'send an email', 'email'],
  ['send', /\b(?:curl|wget)\b[^;&|\n]*\s(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|-T|--upload-file|--json|--post-(?:data|file)|-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|--method=(?:POST|PUT|PATCH|DELETE))(?=$|[\s=@])/, 'send data to a website', 'sendData'],
  ['send', /\b(?:http|https|xh)\s+(?:POST|PUT|PATCH|DELETE)\b|\binvoke-(?:restmethod|webrequest)\b[^;&|\n]*-method\s+(?:post|put|patch|delete)\b|\bgh\s+(?:issue|pr)\s+(?:create|comment|close|edit|review)\b|\bgh\s+api\b[^;&|\n]*\s(?:-X|--method)\s*(?:POST|PUT|PATCH|DELETE)/i, 'send data to a website', 'sendData'],
  ['send', /\b(?:scp|rsync)\b[^;&|\n]*\s(?:[\w.-]+@)?[\w.-]+:[^\s;&|]*\s*(?=$|[;&|])/, 'copy files to another computer', 'copyRemote'],
  ['command', new RegExp(`${prog('kill|pkill|killall|taskkill|xkill').source}|\\bstop-process\\b`, 'i'), 'stop a running program', 'kill'],
  ['command', new RegExp(`\\bsystemctl\\b${SEG}\\b(?:stop|disable|mask|restart|kill|isolate|edit)\\b|\\bservice\\s+\\S+\\s+(?:stop|restart)\\b`), 'stop or change a service', 'service'],
  ['command', new RegExp(`${prog('chmod|chown|chgrp').source}${SEG}(?:\\s(?:-[a-zA-Z]*R|--recursive)\\b|\\s0?777\\b|\\s[ugoa]*\\+s\\b|\\s[2467][0-7]{3}\\b)`), 'change file permissions', 'permissions'],
  ['command', /\bcrontab\b(?![^;&|\n]*\s-l\b)|\bschtasks\s+\/(?:create|delete|change)\b/i, 'change scheduled tasks', 'schedule'],
  ['command', /(?:>>?|\btee\b(?:\s+-a)?)\s*~\/\.(?:bashrc|zshrc|profile|bash_profile|zprofile|zshenv|config\/fish\/config\.fish|config\/systemd|config\/autostart)\b/, 'change the shell or start-up files', 'startup'],
  ['command', new RegExp(`${prog('iptables|nft|ufw|firewall-cmd|useradd|userdel|usermod|passwd|chpasswd|mount|umount|swapoff|modprobe|insmod|rmmod').source}|\\bsc(?:\\.exe)?\\s+(?:stop|delete|config)\\b|\\breg(?:\\.exe)?\\s+(?:add|delete|import)\\b|\\bset-executionpolicy\\b|\\bnetsh\\s+(?:advfirewall|firewall)\\b`, 'i'), 'change system settings', 'system'],
  ['command', /\bdd\b[^;&|\n]*\bif=/, 'write raw data', 'rawWrite'],
];

// The question for a terminal command (Bash, launch, typed text with Return), or null.
export function commandAsk(command) {
  const c = normalize(command);
  for (const [risk, rule, what, key] of ASK_COMMANDS) {
    if (rule.test(c)) return question(risk, key, { detail: short(redact(command)) }, what, `Command: ${short(redact(command))}`);
  }
  return null;
}
// key and params let each UI show the question in its own language (app/ui/i18n "confirm.q.<key>"); text is the
// English sentence, the fallback. params hold plain text only: app, button, host, file, command and the like.
const question = (risk, key, params, what, detail = '') => {
  const p = {};
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') p[k] = short(String(v), 160);
  return { risk, key, params: p, text: short(`The agent wants to ${what}. ${RISKS[risk]}${detail ? ' ' + detail : ''}`, 300) };
};

// Any character that types as Return (freefall gate.py LINE_BREAKS).
const BREAK = /[\n\r\x03\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/;
// Terminals run the typed line on Return: the line itself is checked then. Document apps start a new line on Return.
// Every other app (browsers, mail, chat, code editors with chat boxes) can send on Return, so it asks.
const TERMINALS = /^(?:kitty|alacritty|foot|footclient|ghostty|com\.mitchellh\.ghostty|wezterm|org\.wezfurlong\.wezterm|konsole|org\.kde\.konsole|gnome-terminal(?:-server)?|org\.gnome\.terminal|org\.gnome\.console|kgx|xterm|urxvt|st|terminator|tilix|com\.gexperts\.tilix|xfce4-terminal|windowsterminal|cmd|powershell|pwsh|conhost|com\.apple\.terminal|com\.googlecode\.iterm2)$/i;
const DOCUMENTS = /^(?:libreoffice[\w-]*|soffice|org\.gnome\.texteditor|gnome-text-editor|gedit|org\.gnome\.gedit|kate|org\.kde\.kate|kwrite|mousepad|xed|pluma|abiword|notepad|wordpad|winword|com\.apple\.textedit|com\.apple\.iwork\.pages|com\.microsoft\.word)$/i;
const MODS = { control: 'ctrl', ctl: 'ctrl', meta: 'super', cmd: 'super', command: 'super', win: 'super', logo: 'super', mod4: 'super', option: 'alt', opt: 'alt' };
const RETURN_KEYS = /^(?:return|enter|kp_enter|kp_return|kpenter|numpadenter|iso_enter|linefeed|3270_enter)$/;
// A terminal runs its line on these too: ctrl+j is a line feed, ctrl+m a carriage return, ctrl+o runs it in bash.
const TERMINAL_RUN = /^ctrl\+[jmo]$/;
// Space presses a focused button or link, the same as Return.
const SPACE_KEYS = /^(?:space|spacebar)$/;
// The apps where a click on the user's screen can send, buy or post: browsers, mail and chat.
const SENDING_APPS = /chrom|firefox|brave|vivaldi|opera|edge|safari|librewolf|waterfox|floorp|zen|epiphany|falkon|qutebrowser|thunderbird|betterbird|evolution|geary|mailspring|kmail|outlook|mail|slack|discord|vesktop|telegram|signal|whatsapp|element|teams|zoom|skype|viber|messenger|wechat|mattermost|rocket|zulip|fractal|nheko|beeper|ferdium|franz/i;
const CLOSE_COMBOS = ['ctrl+w', 'ctrl+q', 'ctrl+f4', 'alt+f4', 'super+q', 'ctrl+shift+w', 'ctrl+shift+q'];

// A key combo: ctx.app = the app id of the focused window, ctx.typed = the line typed since the last Return there.
const ORDER = ['ctrl', 'shift', 'alt', 'super'];
function parseCombo(combo) {
  const keys = String(combo).toLowerCase().split('+').filter(Boolean).map((k) => MODS[k] ?? k);
  const main = keys.at(-1) ?? '', mods = [...new Set(keys.slice(0, -1))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  const named = [...mods, main].join('+');
  return { main, mods, named, plainReturn: RETURN_KEYS.test(main) && mods.every((m) => m === 'shift'),
    space: SPACE_KEYS.test(main) && mods.every((m) => m === 'shift') };
}
const isTerminal = (app) => typeof app === 'string' && TERMINALS.test(app);
// True when the combo runs the typed line of a terminal (and clears it there): any Return, ctrl+j, ctrl+m, ctrl+o.
export function runsLine(combo) {
  const { main, named } = parseCombo(combo);
  return RETURN_KEYS.test(main) || TERMINAL_RUN.test(named);
}
// at: the params of the question ({ where } on the user's screen, { host } on a web page).
function keyAsk(combo, ctx, where, at = {}) {
  const { main, mods, named, space } = parseCombo(combo);
  const app = typeof ctx.app === 'string' ? ctx.app : null;
  if (isTerminal(app) && runsLine(combo)) return ctx.typed ? commandAsk(ctx.typed) : null;
  if (RETURN_KEYS.test(main) && mods.some((m) => m !== 'shift')) return question('send', 'pressCombo', { combo: short(combo, 40), ...at }, `press ${combo}${where}`, 'This shortcut sends in most mail and chat apps.');
  if (main === 'delete' && mods.includes('shift')) return question('delete', 'deleteSelected', at, `delete the selected items for good${where}`, 'Shift+Delete skips the trash.');
  if (CLOSE_COMBOS.includes(named)) return question('close', 'closeWindow', at, `close a window or quit an app${where}`);
  // Space types in a terminal or a document; elsewhere it can press the focused button, as Return does.
  if (!RETURN_KEYS.test(main) && !space) return null;
  if (isTerminal(app) || (app && DOCUMENTS.test(app))) return null;
  return question('send', 'pressKeyIn', { key: space ? 'Space' : 'Return', app: app && short(app, 60), ...at }, `press ${space ? 'Space' : 'Return'} in ${app ? short(app, 60) : 'the focused window'}${where}`);
}

// Return (or Space) on a web page: el = the focused element (null: not known). Space in a field types a space.
function webReturn(el, at, key = 'Enter') {
  const host = at.host ?? 'the page';
  if (!el || el.unknown) return question('send', 'pressKeyOn', { key, ...at }, `press ${key} on ${host}`, 'The focused element could not be read.');
  if (!el.editable) return nameAsk(el, at, `press ${key} on`, 'pressName');
  if (key === 'Space') return null;
  if (el.password) return question('secret', 'submitPassword', at, `submit a password on ${host}`);
  if (el.search && !el.multiline) return null;
  return question(el.formPassword ? 'secret' : 'send', 'pressEnterField', { field: short(el.name || el.tag, 60), ...at }, `press Enter in the field "${short(el.name || el.tag, 60)}" on ${host}`);
}
// A button or link whose name is a risky word, or a submit button of a sign-in form. The accessible name, the visible
// text and the label are checked together: a button that shows "Pay 500 EUR" with aria-label="Next" asks.
// A button or link with no readable name (an icon "Buy" button) asks too: nothing tells what it does.
const CLICKABLE = /^(?:a|button|link|push button|toggle button|menu item|menuitem|summary)$/i;
// at: { host, where } of the question (no host: the page or window is not known). key: clickName or pressName.
function nameAsk(el, at, verb = 'click', key = 'clickName', fallback = 'the page') {
  const names = [el.name, el.text, el.label].filter((n) => typeof n === 'string').join(' | ');
  const risk = riskyWords(names) ?? (el.type === 'submit' && el.formPassword ? 'secret' : null);
  const host = `${at.host ?? fallback}${at.where ? ' on your screen' : ''}`;
  if (risk) return question(risk, key, { button: short(el.name || el.tag, 60), ...at }, `${verb} "${short(el.name || el.tag, 60)}" on ${host}`);
  const clickable = [el.tag, el.role].some((t) => typeof t === 'string' && CLICKABLE.test(t))
    || (el.tag === 'input' && /^(?:button|submit|image|reset)$/i.test(el.type ?? ''));
  return clickable && !fold(names.replace(/\|/g, '')).trim() ? question('send', key === 'clickName' ? 'clickNoName' : 'pressNoName', { role: short(el.role || el.tag, 20), ...at }, `${verb} a ${short(el.role || el.tag, 20)} with no name on ${host}`, 'What it does cannot be read.') : null;
}
// Scripts that can change the page or send data (web_eval is for reading). A text check cannot read every JavaScript
// trick, so it asks for each sign of one: a write method named at all (also aliased, .call, or in brackets), network and
// storage APIs, assignments to DOM properties, bracket access by a string or a computed key that is called or
// assigned, and the reflection APIs that reach a method by a built name. web.js runs the script in an isolated world
// where password fields read as empty.
const PAGE_WRITE = new RegExp([
  /\b(?:click|submit|requestSubmit|dispatchEvent|removeChild|replaceWith|replaceChildren|setAttribute\w*|removeAttribute\w*|toggleAttribute|insertAdjacent\w+|appendChild|insertBefore|replaceChild|sendBeacon|postMessage|execCommand|showModal|showPicker|setSelectionRange|setRangeText|cloneNode|importNode|adoptNode|attachShadow|registerProtocolHandler)\b/.source,
  /\.(?:remove|append|prepend|after|before|select|focus|blur|write|writeln|open|close|play|pause|reset|requestFullscreen|scroll\w*)\s*\(/.source,
  /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|WebTransport|RTCPeerConnection|Worker|SharedWorker|BroadcastChannel|eval|Function|import|open|setTimeout|setInterval|this|defaultView|Reflect|Proxy|globalThis|constructor|__proto__|prototype|defineProperty|defineProperties|getOwnPropertyDescriptors?|getPrototypeOf|setPrototypeOf|navigator|opener|parent|top|frames|contentWindow|contentDocument|serviceWorker|clipboard|cookieStore|caches|history|localStorage|sessionStorage|indexedDB)\b/.source,
  /\.(?:call|apply|bind)\s*\(/.source,
  /\.\s*(?:value\w*|checked|selected\w*|disabled|hidden|type|pattern|min|max\w*|minLength|innerHTML|outerHTML|innerText|outerText|textContent|nodeValue|data|href|src\w*|action|method|target|name|id|className|style|cookie|title|on\w+|search|hash|pathname|host\w*|protocol|port|files|defaultValue|scroll\w+)\s*(?:[-+*/%&|^]|\*\*|<<|>>>?|\?\?|&&|\|\|)?=(?!=)/.source,
  /\b(?:location|document\.(?:cookie|title|domain|body|designMode)|name)\s*=(?!=)|\blocation\.(?:assign|replace|reload)\b|\bObject\.assign\b/.source,
  /[\w$)\]{,]\s*\[[^\]]*['"`+][^\]]*\]|[{,]\s*\[|[\w$)\]]\s*\[[^\]]*\]\s*(?:\(|\?\.\(|(?:[-+*/%&|^]|\*\*|<<|>>>?|\?\?|&&|\|\|)?=(?!=))/.source,
  /\bwith\s*\(|\b(?:document|window|self)\s*\[/.source,
].join('|'));

// True when a URL cannot carry much data out: no query, no fragment, short path parts and no encoded-looking text in
// the host or the path (a long hex run, or letters of both cases with digits as in base64).
const ENCODED = (t) => t.length > 16 && (/^[0-9a-f]+$/i.test(t) || (/\d/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t)));
function urlPlain(url) {
  let u;
  try { u = new URL(url); } catch { return true; } // the tool refuses an address it cannot read
  if (u.search || u.hash || u.username || u.password) return false;
  const parts = [...u.hostname.split('.'), ...u.pathname.split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } })];
  if (parts.some((s) => s.length > 24 || s.split(/[^A-Za-z0-9+/=_-]+/).some(ENCODED))) return false;
  // Many short parts carry a long text too (a key cut in pieces of 16): the letters and digits of the subdomains and the
  // path together stay short, and no part of a known key shape shows.
  const carried = [...u.hostname.split('.').slice(0, -2), ...u.pathname.split('/')].join('').replace(/[^A-Za-z0-9]/g, '');
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch { /* checked as it is */ }
  path = path.replace(/\//g, ' ');
  return carried.length <= 64 && redact(path) === path;
}

// Write, Edit and NotebookEdit change files with no question only below the work folder (cwd) and the temp folder.
// With the home folder or / as work folder, a hidden folder or file asks too: other programs read their settings there.
function writeAsk(file, cwd) {
  if (!file) return null;
  const abs = slash(real(absolute(file, cwd))), work = slash(real(absolute(cwd ?? HOME)));
  if (within(abs, slash(real(P.resolve(TMP))))) return null;
  if (within(abs, work)) {
    const top = within(slash(HOME), work), below = abs.slice(work.length);
    if (!top || !/(?:^|\/)\./.test(below)) return null;
  }
  return question('command', 'writeOutside', { file: short(redact(file), 120) }, 'change a file outside its work folder', `File: ${short(redact(file), 120)}`);
}

// ctx (from tools.js): app, typed (key tool); target (web element info), host (web tools).
function askFor(name, i, ctx) {
  const str = (v) => (typeof v === 'string' ? v : null);
  if (name === 'mcp__pc__launch') return str(i.command) && commandAsk(i.command);
  // A shell command that is not on the read-only list asks: text rules alone cannot see what a script does.
  if (name === 'Bash') {
    if (!str(i.command)) return null;
    return commandAsk(i.command) ?? (readOnly(i.command, str(ctx.cwd) ?? undefined) ? null
      : question('command', 'shell', { detail: short(redact(i.command)) }, 'run a shell command', `Command: ${short(redact(i.command))}`));
  }
  if (WRITE_TOOLS.has(name)) return writeAsk(str(i.file_path) ?? str(i.notebook_path), str(ctx.cwd));
  if ((name === 'mcp__pc__web_open' || name === 'mcp__pc__show') && str(i.url) && !urlPlain(i.url)) {
    let host = null;
    try { host = new URL(i.url).host || null; } catch { /* shown as a website */ }
    return question('send', 'open', { host: host && short(host, 80) }, `open ${short(host ?? 'a website', 80)}`, 'The address can carry data out of this computer.');
  }
  if (name === 'WebFetch') {
    let host = null;
    try { host = new URL(str(i.url) ?? '').host || null; } catch { /* shown as a website */ }
    return question('send', 'open', { host: host && short(host, 80) }, `open ${short(host ?? 'a website', 80)}`, 'The address can carry data out of this computer.');
  }
  const where = i.desktop === 'user' ? ' on your screen' : '';
  const known = typeof ctx.host === 'string' && ctx.host ? short(ctx.host, 80) : null, host = known ?? 'the page';
  // The params of a web question (host) and of a desktop question (the app as host, where; place: no host means the
  // focused window, not the page).
  const page = { host: known }, desk = { host: known, where: where ? 'user' : null, place: 'window' }, at = { where: desk.where };
  const el = ctx.target && typeof ctx.target === 'object' ? ctx.target : null;
  switch (name) {
    case 'mcp__pc__type_text': {
      const t = str(i.text);
      if (!t) return null;
      if (looksSecret(t)) return question('secret', 'typeSecret', at, `type a password or a key${where}`, 'The text is not shown.');
      if (!BREAK.test(t)) return null;
      // The line typed before joins the first line of this text: "sud" then "o id" plus Return runs "sudo id".
      return commandAsk(joined(ctx, t)) ?? commandAsk(t) ?? question('send', 'typeReturn', { detail: short(redact(t), 120), ...at }, `type text with Return in it${where}`, `Return can send a message or run a command. Text: ${short(redact(t), 120)}`);
    }
    case 'mcp__pc__key': return str(i.combo) && keyAsk(i.combo, ctx, where, at);
    case 'mcp__pc__web_type': {
      if (el?.password) return question('secret', 'typeSecretOn', page, `type a password on ${host}`, 'The text is not shown.');
      if (looksSecret(i.text ?? '')) return question('secret', 'typeSecretOn', page, `type a password or a key on ${host}`, 'The text is not shown.');
      return i.submit === true ? webReturn(el, page) : null;
    }
    case 'mcp__pc__web_press': {
      if (!str(i.key)) return null;
      const k = parseCombo(i.key);
      return k.plainReturn || k.space ? webReturn(el, page, k.space ? 'Space' : 'Enter') : keyAsk(i.key, {}, ` on ${host}`, page);
    }
    // A pixel click: ctx.target = the element of the last elements table whose bounds hold the point (tools.js), else
    // ctx.app = the app of the window under the point. Pilot's own desktop allows the rest; the user's screen asks in a
    // browser, a mail or a chat app (and when the window is not known). A right click only opens a menu.
    case 'mcp__pc__click': {
      if (i.button === 'right') return null;
      const app = typeof ctx.host === 'string' && ctx.host ? short(ctx.host, 80) : 'the focused window';
      const xy = { x: String(i.x), y: String(i.y) };
      if (el) return el.unknown ? question('send', 'clickAt', { ...xy, app: known, ...at }, `click at ${i.x},${i.y} in ${app}${where}`, 'What it is could not be read.') : nameAsk(el, desk, 'click', 'clickName', 'the focused window');
      if (i.desktop !== 'user') return null;
      const win = typeof ctx.app === 'string' && ctx.app ? ctx.app : null;
      if (win && !SENDING_APPS.test(win)) return null;
      return question('send', 'clickAt', { ...xy, app: win && short(win, 60), ...at }, `click at ${i.x},${i.y} in ${win ? short(win, 60) : 'a window that could not be read'}${where}`, 'A click there can send, buy or post.');
    }
    case 'mcp__pc__web_click': return el && !el.unknown ? nameAsk(el, page) : question('send', 'clickRef', { ref: short(String(i.ref), 20), ...page }, `click ${short(String(i.ref), 20)} on ${host}`, 'What it is could not be read.');
    case 'mcp__pc__element_act': {
      const app = typeof ctx.host === 'string' && ctx.host ? short(ctx.host, 80) : 'the focused window';
      if (i.action === 'set_text') {
        if (el?.password) return question('secret', 'typeSecretIn', { app: known, ...at }, `type a password in ${app}${where}`, 'The text is not shown.');
        return askFor('mcp__pc__type_text', { text: i.text, desktop: i.desktop }, ctx);
      }
      if (i.action !== 'press') return null;
      return el && !el.unknown ? nameAsk(el, desk, 'press', 'pressName', 'the focused window') : question('send', 'pressElement', { id: short(String(i.id), 10), app: known, ...at }, `press element #${short(String(i.id), 10)} in ${app}${where}`, 'What it is could not be read.');
    }
    case 'mcp__pc__web_eval': return str(i.js) && PAGE_WRITE.test(i.js) ? question('send', 'runScript', { detail: short(redact(i.js), 120), ...page }, `run a script on ${host} that can change the page or send data`, `Script: ${short(redact(i.js), 120)}`) : null;
  }
  return null;
}

// The terminal line that Return runs: the text typed since the last Return (ctx.typed) and the first line of t.
const joined = (ctx, t = '') => `${typeof ctx?.typed === 'string' ? ctx.typed : ''}${t.split(BREAK)[0]}`;
// The deny rules for the joined line, when the action runs it: a Return key in a terminal, or typed text with Return.
function lineDeny(name, i, ctx) {
  if (typeof ctx?.typed !== 'string' || !ctx.typed) return null;
  if (name === 'mcp__pc__key' && typeof i.combo === 'string' && runsLine(i.combo) && (isTerminal(ctx.app) || !ctx.app)) return checkCommand(ctx.typed);
  if (name === 'mcp__pc__type_text' && typeof i.text === 'string' && BREAK.test(i.text)) return checkCommand(joined(ctx, i.text));
  return null;
}

// deny: the reason it never runs. ask: { risk, text } for the confirmation pill. null: it runs.
// The agent's launch: only an app name. Instant commands (instant.js) start installed apps by their own entry.
const agentDeny = (name, input, cwd) => (name === 'mcp__pc__launch' && typeof input?.command === 'string' && launchReason(input.command))
  || checkTool(name, input, cwd);

export function classify(name, input, ctx = {}) {
  const deny = agentDeny(name, input, ctx.cwd) || lineDeny(name, input && typeof input === 'object' ? input : {}, ctx ?? {});
  if (deny) return { deny };
  const ask = askFor(name, input && typeof input === 'object' ? input : {}, ctx ?? {});
  return ask ? { ask } : null;
}

// ---- The confirmation gate (freefall: "the confirmation pill never approves itself") ----

export const ASK_MS = 45000;
// One question at a time. Only the user answers it: the daemon's `confirm` command (SPEC.md), never a tool. The id is
// random and goes only to the control clients. A timeout, an abort or Stop is a no.
export class Gate extends EventEmitter {
  #open = null;
  constructor({ timeoutMs = ASK_MS } = {}) { super(); this.timeoutMs = timeoutMs; }
  get open() { return this.#open ? { id: this.#open.id, text: this.#open.text, risk: this.#open.risk, key: this.#open.key, params: this.#open.params } : null; }

  // Resolves 'allowed', 'denied', 'timeout', 'stopped' or 'busy' (another question is open).
  // key and params (optional): the question in the UI language (see question()).
  ask({ text, risk, key = null, params = {} }, { signal } = {}) {
    if (this.#open) return Promise.resolve('busy');
    if (signal?.aborted) return Promise.resolve('stopped');
    const id = crypto.randomBytes(16).toString('hex');
    return new Promise((resolve) => {
      const onAbort = () => end('stopped');
      const timer = setTimeout(() => end('timeout'), this.timeoutMs);
      const end = (why) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#open = null;
        this.emit('settled', { id, allow: why === 'allowed', why });
        resolve(why);
      };
      this.#open = { id, text, risk, key, params, end };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.emit('request', { id, text, risk, key, params });
    });
  }

  // The user's answer. false: no open question has this id.
  answer(id, allow) {
    if (!this.#open || typeof id !== 'string' || this.#open.id !== id || typeof allow !== 'boolean') return false;
    this.#open.end(allow ? 'allowed' : 'denied');
    return true;
  }

  // Stop, a new session or the daemon close: the open question is a no.
  cancel() { this.#open?.end('stopped'); }
}

// The gate of the running daemon. Tools and hooks run in the daemon process; without a daemon (the standalone stdio
// server) nobody can answer, so every question is a no.
let gate = null;
export function useGate(g) {
  gate = g;
  return () => { if (gate === g) gate = null; };
}

const NO = {
  denied: 'The user said no.',
  timeout: `The user did not answer within ${ASK_MS / 1000} s.`,
  stopped: 'The turn stopped before the user answered.',
  busy: 'Another question to the user is open.',
  none: 'Pilot cannot ask the user here.',
};
export const OPEN = 'A question to the user is open, so nothing else runs until the user answers.';

// Typing into a password field of a web page (src/web.js type): the same one-question pill, risk "secret". True only on
// the user's yes; no daemon, a timeout, Stop or another open question is a no. The question never holds the text.
export async function confirmSecret({ desktop, site } = {}, { signal } = {}) {
  if (!gate) return false;
  const known = typeof site === 'string' && site ? short(site, 80) : null;
  const where = desktop === 'user' ? ' on your screen' : '';
  const params = { host: known, where: where ? 'user' : null };
  return (await gate.ask(question('secret', 'typePasswordField', params, `type into a password field on ${known ?? 'the page'}${where}`, 'The text is not shown.'), { signal })) === 'allowed';
}

// The reason an action may not run, or null when it may. A high-risk action waits for the user's answer. While a
// question is open every other call is refused, so the agent cannot act (or answer) behind the user's back.
export async function decide(name, input, ctx = {}, { signal } = {}) {
  if (gate?.open) return OPEN;
  const verdict = classify(name, input, ctx);
  if (!verdict) return null;
  if (verdict.deny) return verdict.deny;
  const why = gate ? await gate.ask(verdict.ask, { signal }) : 'none';
  return why === 'allowed' ? null : `${NO[why]} It did not run.`;
}

// The hook callback. safetyHooks() registers it for query({ options: { hooks: { PreToolUse } } }). The mcp__pc__ tools
// ask in their own handler, which reads the web element or the focused window first; here they get the deny rules.
export async function preToolUse(input, _toolUseId, options) {
  if (input?.hook_event_name !== 'PreToolUse') return {};
  const name = input.tool_name, mcp = typeof name === 'string' && name.startsWith('mcp__pc__');
  const reason = mcp ? (gate?.open ? OPEN : agentDeny(name, input.tool_input, input.cwd))
    : await decide(name, input.tool_input, { cwd: typeof input.cwd === 'string' ? input.cwd : undefined }, { signal: options?.signal });
  if (!reason) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Pilot safety rule: ${reason} Do not try another way to do it.`,
    },
  };
}

// onFailure block: if a rule throws, the call is denied, not allowed. onDeny(toolName, reason) reports each deny.
// The timeout leaves room for the user's answer; a hook that times out blocks the call.
export const safetyHooks = (onDeny = () => {}) => [{
  hooks: [async (input, toolUseId, options) => {
    const out = await preToolUse(input, toolUseId, options);
    if (out.hookSpecificOutput) onDeny(input.tool_name, out.hookSpecificOutput.permissionDecisionReason);
    return out;
  }],
  timeout: ASK_MS / 1000 + 30,
  onFailure: 'block',
}];
