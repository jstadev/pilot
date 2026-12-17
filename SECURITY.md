# Pilot security

## Report a vulnerability

Do not report a vulnerability in a public issue.

1. Open the **Security** tab of [jstadev/pilot](https://github.com/jstadev/pilot/security).
2. Click **Report a vulnerability**. This is GitHub private vulnerability reporting. Only the maintainer sees the report.
3. Describe the problem, the Pilot version, your operating system and the steps that show the problem.

You get the answer in the same report. The advisory of the fix can name you, if you want that.

Pilot gets security fixes only in its latest release.

## Known limits

This section lists the risks that stay open in the current release. Each entry says what the risk is and what you can do.

### Browser debug port (other local users)

Pilot drives its two Chrome windows through a debug port on 127.0.0.1. Another user account on the same computer can
connect to that port too, because Chrome does not ask for a password there.

- Before Pilot connects, it checks the port. On Linux, Pilot refuses a port that another user account owns. If the
  profile has a `DevToolsActivePort` file, Pilot also checks the random browser path in it.
- `--remote-debugging-pipe` would close this risk. Pilot does not use it yet, because Pilot must reconnect to a
  browser that is already open after a restart.
- On Windows and macOS, Pilot does not check the owner of the port.
- If other people have an account on your computer, use Pilot only when they are not signed in.

### Windows control pipe (other local users)

On Windows, Pilot's control channel is the named pipe `\\.\pipe\pilot-<user>`. Another user account on the same
computer can create that pipe first.

- Pilot then does not start, and it shows that another Pilot runs.
- The `pilot` command line could then send a sign-in key or a cloud token to the other account's pipe.
- Node has no way to set the pipe's access list or to check the pipe's owner. A small native helper would close this.
- If other people have an account on your computer, sign in through the app window, not through `pilot login`.

### Installer signatures

Pilot checks every update with an Ed25519 signature before it installs it (`src/update.js`). On Linux,
`deploy/update.sh` installs only the commit that a signed release names.

- The Windows installer and the macOS app have no code-signing certificate yet.
  Windows SmartScreen and macOS Gatekeeper warn you when you open them.
- Code signing needs the Windows and Apple certificates of the publisher. Until then, download Pilot only from its
  release page.
