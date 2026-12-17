# Pilot: guide for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) too. The same rules apply to people and to agents.

## Layout

- `app/`: Electron app (pill, panel, settings, popups, agent cursor, first run, tray).
- `src/`: Node core (daemon, voice, speech, agent providers, tools, safety, memory, platform layer).
- `shell/`: Linux overlay in Quickshell QML.
- `bin/pilot`: command line client of the control socket.
- `deploy/`: release, install and update scripts, systemd user units.
- `test/`: `node --test` suites; `test/e2e/` drives the real Electron app.

## Rules

- `SPEC.md` is the contract between the parts (control socket protocol, events, settings, layout). Change it first,
  then the code. Settings are validated only in `src/settings.js`.
- Plain ESM JavaScript for Node 24 or later. No build step, no TypeScript. Keep the style of the file you change.
- `src/safety.js` blocks irreversible agent actions in code. Each new rule needs a test that shows it stops a real
  action.
- Never read `ANTHROPIC_API_KEY` or other keys from the environment. Pilot uses the login or the key that the user
  enters in the app.
- Keep secrets out of logs, events, error text and test fixtures that look real.

## Tests

- `npm test` (`node --test test/*.test.js`): must pass before each change.
- `npm run test:e2e`: the Electron app tests. They need a display, or `xvfb-run` on Linux.
