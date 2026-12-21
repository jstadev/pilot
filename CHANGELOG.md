# Changelog

Each entry lists the changes that you notice as a user. The version numbers follow [Semantic Versioning](https://semver.org/).

## 0.5.3 (2026-12-21)

- Pilot works on your real screens and on every monitor (Linux; macOS and Windows monitor lists too). A Lock-on cursor
  shows where it acts.
- Pilot keeps working while you use the mouse: web pages go through its own Chrome window, other apps through
  accessibility actions or a short borrow of the pointer when you pause.
- No permission prompts and no blocked actions: installing Pilot is the permission. Pilot can change its own settings
  when you ask ("make the popup bigger").
- Pilot finishes the whole task in one go: it picks a sensible default and names it, and asks you only for something
  only you have (a password, a code, a document). Thanks, bye and okay never stop its work.
- Pilot remembers facts you tell it or that it finds ("remember that ..."), and carries a short summary into a new
  session. Secrets are never stored.
- One sentence is one request: a short pause no longer splits it, and speech that continues a request joins it.
- The popup shows only the result, in a glass card, with a typing effect. Popup text size setting (default 1.5).
- New round glass pill with a live voice wave; purple is the main colour; the name on screen is always Pilot.
- New app window: a click on the pill opens the message capsule, the latest results and four one-tap settings.
- Cloud speech falls back to local speech when the cloud fails. Dictate mode lasts one mic session.
- Linux: Pilot is in the app menu.

## 0.5.2 (2026-12-18)

- First open-source release: the code is public; the self-hosted speech server option is removed; Pilot Cloud needs
  an address you enter.

## 0.5.1 (2026-12-17)

### All platforms

- Settings show the basic rows first. "Advanced settings" shows every other row. A search shows all rows.
- Speech never types or sends invented subtitle lines such as "Υπότιτλοι AUTHORWAVE" or "Thanks for watching".
- The panel has a Quit Pilot button. On Linux, the Talk and Dictate keys start Pilot again after a quit.
- Speech errors name no server address.

### macOS

- Check setup reads the permissions again. The check script used two calls that macOS 26 no longer gives to scripts, so
  Microphone, Accessibility and Screen Recording always showed as off, even after you turned them on. The agent's
  Screen Recording check had the same fault.
- Fix is now a button. It asks macOS for the permission, so Pilot shows up in the privacy list, and opens the right
  page of System Settings. The setup list checks again when you come back to Pilot.
- A microphone that macOS has not asked about yet shows as a warning, not as off.
- When Pilot runs from a temporary copy of the download (App Translocation), macOS does not keep its permissions. Check
  setup says so, and Fix moves Pilot to Applications.

## 0.5.0 (2026-12-17)

The first release. Pilot is tested on Linux (Hyprland). The Windows and macOS builds are not yet tested on real
machines.

### Agent

- You talk or type to an agent that acts in your apps and in a browser. You choose Claude (Claude Agent SDK) or
  ChatGPT (Codex SDK).
- You sign in with your own subscription inside Pilot, or with an API key.
- The agent works in its own environment: a hidden sway desktop on Linux, its own browser on Windows and macOS. It
  acts on your screen when you ask, with a second cursor. Your mouse and keyboard stop it at once.
- Early start: a request that is complete in the live text goes to the agent before you stop talking.
- Short answers by default. The answer length setting has `short`, `normal` and `detailed`.
- Instant commands run with no model call: scroll, tabs, zoom, keys, open an app or a site.
- The agent reads and uses the elements of app windows on Linux, Windows and macOS.
- Paste images into the text field of the panel (Ctrl+V). They go with the next message.
- Cookie banners: the agent refuses them first.
- "Insert that" types the last answer into the focused app.

### Safety and privacy

- Every agent action is checked. Risky actions (send, delete, pay, password, publish, install, system command, close)
  wait for your answer in a confirmation pill. Some actions are always blocked.
- The confirmation question shows in your interface language.
- The agent shell is off by default. When you turn it on, each command runs in the operating system sandbox of the SDK.
- Pilot masks keys, tokens, passwords and card numbers in the feed, the logs, the memory and the pages that the agent reads.
- The agent never reads the value of a password field, and screenshots have known password fields painted black.
- Double Escape in a focused Pilot window and the stop key stop the agent and the mic.

### Speech

- Local speech: Silero VAD, Whisper and NVIDIA Parakeet speech to text, Piper voices for text to speech (sherpa-onnx).
  GPU acceleration with CUDA or Vulkan where it exists.
- Automatic language detection across 15 languages. 12 international voices, plus Greek and English voices.
- Voice reply: Pilot speaks the answer. A new word from you or Stop ends it.
- Pilot Cloud (optional, off by default): ElevenLabs speech through a device token.
- Choose your microphone in the settings.
- The `auto` speech language waits for 3 s of audio before it decides, which gives fewer recognition errors.

### Dictation

- Dictate mode types your words into the focused app.
- Styles: `clean` (fillers out, spoken punctuation and numbers), `verbatim` and `polish` (grammar fix by the agent).
- "Delete that" and "undo" commands. App styles per app.
- Repeated number words (phone numbers, PINs) and spoken years stay as you said them.
- Greek text types correctly on Linux.

### App

- Desktop app (Electron): pill bar, panel with the feed, settings, popups, agent cursor, tray, first-run window.
- The first-run window signs you in, downloads the speech models with a progress bar and tests the microphone.
- The interface exists in 17 languages, with right-to-left layout for Arabic.
- Themes: system, dark and light.
- Toggle shortcuts: the talk key and the dictation key start and stop, and switch between the modes.
- History window: search past tasks, delete a task, a day or all, forget memory items, and add notes per app.
- Settings: search, groups, import, export and reset.
- `pilot doctor` and the Check setup button check the microphone, speech models, typing, sign-in, network and disk.
- Updates: Pilot checks a signed release list at start and every 6 hours. It installs an update only after your click.
- Installers for Windows (installer and zip), macOS (zip, Apple silicon and Intel) and Linux (AppImage, deb, pacman).
