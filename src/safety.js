// Safety: every agent action is checked before it runs. Two outcomes: deny (actions Pilot must never take, whatever the
// voice asked) or allow. Pilot asks the user nothing: installing it gives the agent full permission, except for these denies.
// The rules work on the text of a command (Bash, launch, typed text), on file paths (Read, Write, Edit, ...) and on the
// web element an action lands on. They err on the side of a deny: the agent sees the reason and can pick a safer way.
import fs from 'node:fs';
import os from 'node:os';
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
  // Speed and visibility: the web_* tools drive Chrome by CDP and show the agent cursor.
  [prog('google-chrome(?:-stable)?|chromium|chrome'), 'Use web_open or show: they open Chrome on the user\'s screen (or desktop "own") with the agent cursor.'],
  [/--remote-debugging/, 'Use the web_* tools for the browser; they own the Chrome debug ports.'],
  [(c) => namesLocal(c), LOCAL],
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

// ---- Terminal lines: what a Return runs ----
// Pilot asks the user nothing. An action is denied here (it never runs) or it runs. This file holds the denies.

// Any character that types as Return (freefall gate.py LINE_BREAKS).
const BREAK = /[\n\r\x03\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/;
// Terminals run the typed line on Return: the line itself is checked then.
const TERMINALS = /^(?:kitty|alacritty|foot|footclient|ghostty|com\.mitchellh\.ghostty|wezterm|org\.wezfurlong\.wezterm|konsole|org\.kde\.konsole|gnome-terminal(?:-server)?|org\.gnome\.terminal|org\.gnome\.console|kgx|xterm|urxvt|st|terminator|tilix|com\.gexperts\.tilix|xfce4-terminal|windowsterminal|cmd|powershell|pwsh|conhost|com\.apple\.terminal|com\.googlecode\.iterm2)$/i;
const MODS = { control: 'ctrl', ctl: 'ctrl', meta: 'super', cmd: 'super', command: 'super', win: 'super', logo: 'super', mod4: 'super', option: 'alt', opt: 'alt' };
const RETURN_KEYS = /^(?:return|enter|kp_enter|kp_return|kpenter|numpadenter|iso_enter|linefeed|3270_enter)$/;
// A terminal runs its line on these too: ctrl+j is a line feed, ctrl+m a carriage return, ctrl+o runs it in bash.
const TERMINAL_RUN = /^ctrl\+[jmo]$/;
const ORDER = ['ctrl', 'shift', 'alt', 'super'];
function parseCombo(combo) {
  const keys = String(combo).toLowerCase().split('+').filter(Boolean).map((k) => MODS[k] ?? k);
  const main = keys.at(-1) ?? '', mods = [...new Set(keys.slice(0, -1))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  return { main, mods, named: [...mods, main].join('+') };
}
const isTerminal = (app) => typeof app === 'string' && TERMINALS.test(app);
// True when the combo runs the typed line of a terminal (and clears it there): any Return, ctrl+j, ctrl+m, ctrl+o.
export function runsLine(combo) {
  const { main, named } = parseCombo(combo);
  return RETURN_KEYS.test(main) || TERMINAL_RUN.test(named);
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

// The agent's launch: only an app name. Instant commands (instant.js) start installed apps by their own entry.
const agentDeny = (name, input, cwd) => (name === 'mcp__pc__launch' && typeof input?.command === 'string' && launchReason(input.command))
  || checkTool(name, input, cwd);

// The reason an action never runs, or null. ctx: app and typed (the key and type_text tools), cwd.
export function classify(name, input, ctx = {}) {
  const deny = agentDeny(name, input, ctx?.cwd) || lineDeny(name, input && typeof input === 'object' ? input : {}, ctx ?? {});
  return deny ? { deny } : null;
}

// The reason an action may not run, or null when it runs at once. Nothing waits for the user.
export async function decide(name, input, ctx = {}) {
  return classify(name, input, ctx)?.deny ?? null;
}

// The hook callback. safetyHooks() registers it for query({ options: { hooks: { PreToolUse } } }). The mcp__pc__ tools
// get their line rules in their own handler (it knows the focused app and the typed line); here they get the deny rules.
export async function preToolUse(input) {
  if (input?.hook_event_name !== 'PreToolUse') return {};
  const name = input.tool_name, mcp = typeof name === 'string' && name.startsWith('mcp__pc__');
  const reason = mcp ? agentDeny(name, input.tool_input, input.cwd)
    : await decide(name, input.tool_input, { cwd: typeof input.cwd === 'string' ? input.cwd : undefined });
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
export const safetyHooks = (onDeny = () => {}) => [{
  hooks: [async (input, toolUseId, options) => {
    const out = await preToolUse(input, toolUseId, options);
    if (out.hookSpecificOutput) onDeny(input.tool_name, out.hookSpecificOutput.permissionDecisionReason);
    return out;
  }],
  timeout: 30,
  onFailure: 'block',
}];
