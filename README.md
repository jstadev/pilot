# Pilot

![Pilot: say the task, keep your screen. Your cursor and the Pilot agent cursor side by side.](docs/images/pilot.png)

Pilot is an open-source voice agent and dictation app for Windows, macOS and Linux.

- **Agent mode:** you talk, and an AI agent acts in your apps and in a browser. The agent works in its own environment
  by default, so you can keep working. It acts on your screen when you ask it to, with its own second cursor.
- **Dictate mode:** you talk, and Pilot types the text into the app in front of you.

You sign in with your own Claude or ChatGPT account. Speech to text and the voice reply run on your computer.

Status: Pilot is tested on Linux (Hyprland). The Windows and macOS builds are not yet tested on many real machines.
Expect bugs there, and report them (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Features

- **Two agents.** Claude (through the Claude Agent SDK) or ChatGPT (through the Codex SDK). You choose one in the
  settings.
- **Local speech.** Voice activity detection (Silero VAD), speech to text (Whisper, NVIDIA Parakeet) and text to speech
  (Piper voices) run on your computer through sherpa-onnx. Pilot downloads the models on first use, with a progress bar
  and a SHA-256 check.
- **Languages.** Speech recognition detects the language, or you choose one of 98 languages. The interface, the instant
  commands, the stop words and the dictation rules exist in 17 languages.
- **Voice reply.** Pilot can speak the answer. A new word from you or the stop key ends the speech at once.
- **Smart dictation.** The `clean` style removes fillers and turns spoken punctuation and numbers into marks and digits.
  The `verbatim` style types the words as spoken. The `polish` style also lets the agent fix the grammar. You can say
  "delete that" or "undo".
- **Instant commands.** Common commands (scroll, tabs, zoom, keys, open an app or a site) run at once, with no model call.
- **Full permission.** The agent asks you nothing. It works on your own screens, on every monitor, with a visible cursor.
  A few actions are always blocked in code (wide deletes, disk erase, logins and keys, Pilot's own folders).
- **Memory.** Pilot learns the steps of past tasks on your computer. You can search the history, forget items and add
  notes per app.
- **Pilot Cloud (optional).** Off by default. If you enter a Pilot Cloud address and a device token, speech goes to that
  service instead of the local models.

## Install

Download the file for your computer from the
[latest release](https://github.com/jstadev/pilot/releases/latest).

| Your computer | File |
|---|---|
| Windows 10 or 11, x64 | `pilot-<version>-win-x64.zip` (no install), or `pilot-<version>-win-x64.exe` (installer) when the release has one |
| Mac with Apple silicon | `pilot-<version>-mac-arm64.zip` |
| Mac with an Intel processor | `pilot-<version>-mac-x64.zip` |
| Linux, any distribution, x64 | `pilot-<version>-linux-x86_64.AppImage` |
| Debian or Ubuntu, x64 | `pilot-<version>-linux-amd64.deb` |
| Arch Linux, x64 | `pilot-<version>-linux-x64.pacman` |

Each release has a `SHA256SUMS` file to check your download.

### Windows

The builds have no code signature yet, so Windows SmartScreen warns you.

1. Unzip `pilot-<version>-win-x64.zip` and double-click `Pilot.exe`, or double-click the installer.
2. If you see "Windows protected your PC", click **More info**, then click **Run anyway**.

### macOS

The builds are not notarized yet, so macOS blocks the first start. You allow it one time.

1. Double-click the zip file. Drag `Pilot.app` into the Applications folder.
2. Double-click Pilot. macOS says that it cannot open the app. Click **Done** or **OK**.
3. Open **System Settings > Privacy & Security**. Find the message about Pilot and click **Open Anyway**.
4. Give Pilot the Microphone, Accessibility and Screen Recording permissions when macOS asks.

### Linux

- AppImage: `chmod +x pilot-<version>-linux-x86_64.AppImage`, then start the file.
- Debian or Ubuntu: `sudo apt install ./pilot-<version>-linux-amd64.deb`.
- Arch Linux: `sudo pacman -U pilot-<version>-linux-x64.pacman`.

Dictation on Wayland needs `wtype`. The agent's own desktop needs `sway`. Install them from your distribution.

[docs/INSTALL.md](docs/INSTALL.md) has every step, the updates and the download check.

## Default keys

Each key is a toggle. You can change each key in the settings.

| Key | Action |
|---|---|
| `Super + Alt + Space` | Talk to the agent |
| `Super + Alt + D` | Dictate into the focused app |
| `Super + Alt + X` | Stop the agent, the speech and the mic |
| `Super + Alt + P` | Show a live view of the agent's own environment |

## Build from source

You need Node 24 or later.

```
git clone https://github.com/jstadev/pilot.git
cd pilot
npm ci                 # install the dependencies
npm test               # unit tests
npm run test:e2e       # app tests (needs a display, or Xvfb on Linux)
npm run app            # start the app from the source tree
```

Installers: `npm run dist:linux`, `npm run dist:win` or `npm run dist:mac`. `deploy/release.sh` builds all installers
and signs the update manifest with your own Ed25519 key (`PILOT_UPDATE_KEY`). Read the comments at the top of the
script. Mac signing and notarization: `deploy/sign-mac.sh` (needs an Apple Developer ID in `APPLE_DIR`).

On Linux, `deploy/install.sh` installs Pilot from a source tree in `~/.local/share/pilot` as systemd user services.

## Project layout

```
app/        Electron app: pill, panel, settings, popups, agent cursor, first run, tray
src/        Node core: daemon, voice, speech, agent providers, tools, safety, memory, platform layer
src/speech/ local speech (sherpa-onnx): VAD, speech to text, text to speech, model manager
src/lang/   language packs
shell/      Quickshell overlay for Linux (Hyprland)
bin/pilot   command line client of the control socket
deploy/     release, install and update scripts, systemd user units
test/       tests (node --test)
docs/       install and privacy
SPEC.md     control socket protocol, events and settings
```

## Privacy

- Your requests go to the agent provider that you choose (Anthropic or OpenAI). Their terms apply.
- Your microphone audio stays on your computer, unless you turn on Pilot Cloud.
- Pilot sends no analytics and no crash reports.
- Pilot masks keys, passwords and card numbers before it saves text or gives page text to the agent.

[docs/PRIVACY.md](docs/PRIVACY.md) lists what stays on your computer and what leaves it.

## Security

The agent can act on your computer with full permission: it asks you nothing. Pilot checks every action against a list of
blocked actions before it runs. The agent shell is on by default and runs in a sandbox. [SECURITY.md](SECURITY.md) lists the known limits and tells you how to report a
vulnerability.

## Credits

Parts of Pilot port logic from [freefall](https://github.com/walidboulanouar/freefall) (MIT License).
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists the ported parts and the licenses of the bundled dependencies.

## License

Pilot is released under the [MIT License](LICENSE).
