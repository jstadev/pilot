# Third-party notices

## freefall

Parts of Pilot port logic from freefall (https://github.com/walidboulanouar/freefall), used under the MIT License.
The ported parts are listed below the license text.

```
MIT License

Copyright (c) 2026 Freefall contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Ported parts:

| Pilot file | freefall source |
|---|---|
| `src/platform/input.js`, `src/platform/native.js` | `interrupt.py`, `interrupt_win.py`, `InjectedInput.swift`, `InputTap.swift`, `KeyboardLayout.swift`, `act/windows.py`, `act/keys.py`, `AppState.swift` (settings deep links) |
| `src/redact.js` | `src/freefall/redact.py` |
| `src/instant.js` | `src/freefall/instant.py`, `act/keys.py`, `open_links.py`, `tlds.py` |
| `src/dictation.js` | `src/freefall/audio/utterance.py` (`clean_transcript`, `_norm`, `is_stop`), `instant.py` (whole-phrase rule) |
| `src/elements.js`, `src/platform/scripts/*` | `app/Sources/FreefallClient/AX.swift`, `Elements.swift` |
| `src/screen.js` | `capture/gate.py` |
| `src/voice.js`, `src/main.js` (early start) | `src/freefall/audio/early.py`, `brain/loop.py` (`add_utterance`) |
| `src/safety.js` | `src/freefall/safety/gate.py`, `decide/local.py`, `safety/killswitch.py`, `app/Sources/FreefallClient/SecureFieldMask.swift` |
| `src/doctor.js`, `src/main.js` (agent error text) | `src/freefall/server/session.py` (`failure_message`), `src/freefall/cli.py` (`doctor_fixes`) |
| `src/memory.js` (hint fence, app notes) | `src/freefall/server/session.py` (`memory_hint`), `src/freefall/app_notes.py`, `src/freefall/brain/prompt.py` |
| `src/lang/*` (stop and polite words) | `src/freefall/audio/utterance.py` |

## Bundled dependencies with a native part or data

The installers include these packages. The license comes from the `license` field and the license file of each package in
`node_modules`. Some packages have only the `license` field. The versions are the ones of `package-lock.json` for 0.5.0.

| Package | Version | License | What it does in Pilot | Note |
|---|---|---|---|---|
| `sherpa-onnx-node` and `sherpa-onnx-<os>-<arch>` | 2.0.4 | Apache-2.0 | Local VAD, speech to text and text to speech (native addon) | |
| ONNX Runtime (`libonnxruntime`, inside `sherpa-onnx-<os>-<arch>`) | as shipped by sherpa-onnx | MIT | Runs the speech models | |
| `@echogarden/espeak-ng-emscripten` (eSpeak NG and its data, WebAssembly) | 0.3.5 | GPL-3.0 | Turns text into phonemes for the Piper voices. Runs in its own process. | See "GPL component" below. |
| `@nut-tree-fork/nut-js`, `@nut-tree-fork/libnut-<os>` | 4.2.6, 2.7.5 | Apache-2.0 | Keyboard and mouse input on Windows and macOS (native addon) | |
| `playwright-core` | 1.66.0 | Apache-2.0 (with a NOTICE file) | Browser control over CDP | |
| `@anthropic-ai/claude-agent-sdk` | 0.3.348 | Proprietary: "© Anthropic PBC. All rights reserved." Use is subject to https://code.claude.com/docs/en/legal-and-compliance | The Claude agent | Not open source. The Claude Code binary is not in the installer. Pilot downloads it from the npm registry on first use. |
| `@openai/codex-sdk` | 0.178.0 | Apache-2.0 | The ChatGPT agent | The Codex binary (`@openai/codex`, Apache-2.0) is not in the installer. Pilot downloads it on first use. |
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT | Agent tools over MCP | |
| `@fugood/node-whisper-<os>-x64-vulkan` (optional) | 1.1.3 | MIT | Whisper speech to text on a Vulkan GPU (native addon) | |
| `jpeg-js` | 0.4.4 | BSD-3-Clause | Screen frame encoding | |
| `zod` | 4.6.7 | MIT | Input validation | |
| Electron | 45.6.1 | MIT; Chromium and its parts under their own licenses (`LICENSES.chromium.html` in the app folder) | The desktop app | |

### GPL component

`@echogarden/espeak-ng-emscripten` is under the GNU General Public License version 3. The MIT License of Pilot covers
only the code of Pilot. eSpeak NG keeps its GPL-3.0 license inside the installers. Its source code is at
https://github.com/espeak-ng/espeak-ng and https://github.com/echogarden-project/espeak-ng-emscripten.

## Models and voices that Pilot downloads

Pilot does not include these files in the installers. It downloads them on first use, from the release page of
sherpa-onnx (https://github.com/k2-fsa/sherpa-onnx/releases) and from Hugging Face. Each model keeps the license of its
authors.

| Model | License of the original model |
|---|---|
| Silero VAD | MIT |
| OpenAI Whisper (sherpa-onnx export and whisper.cpp `ggml` files) | MIT |
| NVIDIA Parakeet TDT 0.6B v3 | CC-BY-4.0 |
| Piper voices | Each voice has its own license, from the data set it was trained on. Read the `MODEL_CARD` of each voice. |
| eSpeak NG data inside the Piper voice archives | GPL-3.0 |
