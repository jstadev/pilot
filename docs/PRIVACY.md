# Pilot and your privacy

This page tells you what Pilot keeps on your computer, what leaves it, who gets it and when.

## In short

- You choose one agent provider: Claude (Anthropic) or ChatGPT (OpenAI). Your requests go to that provider.
- Speech to text and the voice reply run on your computer, unless you turn on Pilot Cloud.
- Pilot Cloud gets your voice only when you choose it in the settings and add a device token.
- Pilot sends no analytics and no crash reports of its own.
- Pilot masks keys, passwords and card numbers before it saves text or gives page text to the agent.

## What stays on your computer

| What | Where | Who can read it |
|---|---|---|
| Your microphone audio | Memory only, while you speak. With local speech, it never leaves your computer. | Pilot |
| Settings, your API key and your Pilot Cloud token | The settings file (`config.json`, mode 0600) | Your user account |
| Memory of past tasks: your words, the steps, the answer | `turns/`, `routes.json`, `lessons.json` in the Pilot state folder (mode 0600). Days older than 90 are deleted. | Your user account |
| The feed and the day log | `log/` in the Pilot state folder (mode 0600) | Your user account |
| The agent's browsers: cookies, history, saved logins | `chrome-user` and `chrome` in the Pilot state folder | Your user account |
| Speech models and voices | `models/` in the Pilot state folder | Your user account |

You can delete the Pilot state folder at any time. Pilot then starts with no memory.

## What leaves your computer

| Who gets it | What they get | When |
|---|---|---|
| Your agent provider: Anthropic (Claude) or OpenAI (ChatGPT) | The text of what you say or type to the agent. A short note from Pilot's memory about similar past tasks. With the dictation style Polished: each part you dictate, for a grammar fix. What the agent's tools return: page text, screenshots of the screen the agent looks at, the output of commands and the files it reads. | On each request you give the agent. The provider's own terms and data rules apply. |
| The agent program of that provider (Claude Code or Codex) | Pilot starts Claude Code with its telemetry, error reports and update checks off (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`). Pilot sets no such switch for Codex, so Codex can still send its own usage and error reports to OpenAI. | While the agent runs. |
| Pilot Cloud (the server address in your settings) | The audio of each spoken part, and the text of each voice reply, with your device token. What the server keeps and which speech service it passes them to depends on who runs that server: read its own privacy notice. | Only when you set the speech engine to `cloud` and add a server address and a device token. Without them, Pilot sends no speech anywhere. |
| Websites the agent opens | What any browser sends to a website: your IP address, cookies of that site, and what the agent types into the page. | When you ask the agent to use a website. |
| GitHub, Hugging Face and the npm registry | A download request. Pilot sends no data about you. | The first time you need a speech model or the agent program. |
| GitHub (Linux install only) | An update check. | Every 30 minutes. |

Nothing else leaves your computer.

## What Pilot masks

Pilot replaces these with `[redacted]`:

- API keys and tokens: Anthropic, OpenAI, Google, GitHub, AWS, Stripe, Slack, Pilot Cloud, JSON Web Tokens and other long random keys.
- Passwords in forms like `password: ...`, `my password is ...` or `ο κωδικός μου είναι ...`.
- An email address followed by its password.
- Card numbers (checked with the Luhn check), IBANs (checked with their check digits), private keys,
  and Greek AFM (after its label) and AMKA numbers.

Pilot masks them in two places:

1. **Before it saves text.** The memory files keep no key, password or card number.
2. **Before the agent reads a page.** Page text and script results from the browser tools are masked first.

What you say or type to the agent goes to it as you said it. The agent needs your words to do the task.
Screenshots are images: Pilot cannot mask text in them. Close a window with private data before you ask the agent to
look at your screen.

## Password fields

- The agent never reads the value of a password field. Pilot masks it in every page it gives to the agent.
- A browser script from the agent that names a password field does not run.
- The agent types into a password field only after you confirm it. Without your confirmation, the field stays unchanged.
- Pilot keeps no record of the text typed into a password field.

## Your choices

- To keep your voice on your computer, keep the speech engine at `local`.
- To stop the agent from seeing a page, do not ask it to open that page.
- To delete what Pilot learned, delete `turns/`, `routes.json` and `lessons.json` in the Pilot state folder.
