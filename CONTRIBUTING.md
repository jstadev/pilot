# Contributing to Pilot

Thank you for your help. This page tells you how to report a bug, suggest a feature and send a change.

## Report a bug or suggest a feature

- Open an issue with the bug or feature form.
- Remove keys, tokens, passwords and private text from logs before you paste them.
- For a security problem, do not open an issue. Follow [SECURITY.md](SECURITY.md).

Reports from Windows and macOS are especially useful. These builds are not yet tested on real machines.

## Set up

You need Node 24 or later and git.

```
git clone https://github.com/<you>/pilot.git
cd pilot
npm ci
npm test
npm run app
```

## Tests

- `npm test` runs the unit tests (`node --test test/*.test.js`). They need no display and no network.
- `npm run test:e2e` starts the real Electron app. It needs a desktop, or Xvfb (`xvfb-run`) on Linux without one.
  The tests that use speech need the models in `./models` or in the folder that `PILOT_MODELS` names; they skip
  without them.
- Tests that need a real Linux desktop (sway, Hyprland, `wtype`) skip when the tool or the display is missing.

## Code rules

- Plain ESM JavaScript for Node 24 or later. No build step and no TypeScript. The Linux overlay is Quickshell QML in `shell/`.
- Keep the style of the file around your change. Write short comments that say why.
- Add no dependency without a reason in the pull request.
- No mocks, no TODOs and no placeholder text in product code. Tests can use fakes.
- Validate every input: types, lengths and allowed values. Files are mode 0600 and folders 0700.
- Keep secrets out of logs, events and error text.
- Never set or read `ANTHROPIC_API_KEY` outside the provider code that passes a key the user entered.

## The contract

[SPEC.md](SPEC.md) is the contract between the parts: the control socket protocol, the events and the settings.
If your change touches them, change SPEC.md first, then the code. Settings are validated only in `src/settings.js`.

## Agent freedom

The agent has full freedom on the computer. Pilot blocks no agent action and asks no question. Do not add a deny rule
or a confirmation. Keep secrets out of logs, the feed and the journal (`src/redact.js`).

## Text that users read

- Short, active sentences. "You" is the subject.
- No em-dashes.
- Interface text goes into each language pack in `src/lang/` and the UI translations. English is the fallback.

## Pull requests

1. Make one change per pull request.
2. Run `npm test`. It must pass.
3. Fill in the pull request form. Paste the commands that you ran and their output.

By sending a pull request, you agree that your change is released under the [MIT License](LICENSE).
