# Install Pilot

Pilot is one program. You download one file for your computer, install it and start it. The app downloads the speech
models and the agent program on first use, with a progress bar.

Download the files from the [latest release](https://github.com/jstadev/pilot/releases/latest).

## Which file you need

| Your computer | File |
|---|---|
| Linux, any distribution, x64 | `pilot-<version>-linux-x86_64.AppImage` |
| Debian or Ubuntu, x64 | `pilot-<version>-linux-amd64.deb` |
| Arch Linux or Omarchy, x64 | `pilot-<version>-linux-x64.pacman` |
| Windows 10 or 11, x64 | `pilot-<version>-win-x64.exe` (installer) or `pilot-<version>-win-x64.zip` (no install) |
| Mac with Apple silicon (M1 or later) | `pilot-<version>-mac-arm64.zip` |
| Mac with an Intel processor | `pilot-<version>-mac-x64.zip` |

To see the processor of a Mac, open the Apple menu and click About This Mac. "Chip: Apple" means Apple silicon.

## Check the download (optional)

Each release has a `SHA256SUMS` file. Compare the line of your file with the hash that your computer calculates:

- Linux: `sha256sum -c SHA256SUMS --ignore-missing`
- Windows (PowerShell): `Get-FileHash .\pilot-<version>-win-x64.exe -Algorithm SHA256`
- macOS: `shasum -a 256 pilot-<version>-mac-arm64.zip`

If the hashes differ, delete the file and download it again.

## Linux

AppImage:

1. Make the file executable: `chmod +x pilot-<version>-linux-x86_64.AppImage`.
2. Start it: `./pilot-<version>-linux-x86_64.AppImage`. You need no other package. The AppImage starts without libfuse2.

Debian or Ubuntu: `sudo apt install ./pilot-<version>-linux-amd64.deb`. Then start Pilot from the app menu.

Arch Linux: `sudo pacman -U pilot-<version>-linux-x64.pacman`. Then start Pilot from the app menu.

Dictation types into your windows with `wtype` (Wayland). The agent's own desktop uses `sway`. Install both from your
distribution if you want these features: `sudo pacman -S wtype sway` or `sudo apt install wtype sway`.

## Windows

The installer has no code signature yet, so Windows SmartScreen warns you when you open it.

1. Double-click `pilot-<version>-win-x64.exe`.
2. If you see "Windows protected your PC", click **More info**, then click **Run anyway**.
3. The installer installs Pilot for your user only (no administrator password) and starts it.

No install: extract `pilot-<version>-win-x64.zip` to a folder of your choice and double-click `Pilot.exe` in it.

To remove Pilot, open Settings, Apps, Installed apps, find Pilot and click Uninstall.

## macOS

The app has no Apple signature yet, so Gatekeeper blocks the first start. You allow it one time.

1. Double-click the zip file. You get `Pilot.app`.
2. Drag `Pilot.app` into the Applications folder.
3. Double-click Pilot. macOS shows "Pilot cannot be opened" or "Apple could not verify". Click **Done** or **OK**.
4. Open System Settings, Privacy & Security. Scroll down to the message about Pilot and click **Open Anyway**.
   Enter your password. Then click **Open**.

macOS asks for these permissions. Pilot needs each one:

| Permission | Why |
|---|---|
| Microphone | Pilot hears you when you turn on the mic. |
| Accessibility | Pilot types your dictation and clicks for you. |
| Screen Recording | The agent sees your screen when you ask it to act there. |

If you denied a permission, turn it on in System Settings, Privacy & Security, then restart Pilot.

A `.dmg` file comes only from a build on a Mac. Until then, the zip is the Mac download.

## First run

A window with three steps opens:

1. **Sign in.** Choose Claude or ChatGPT. Sign in with your subscription, or paste an API key.
2. **Speech models.** The window shows the download size. The download shows its progress. If it stops, click Retry.
3. **Microphone and shortcut.** Say a few words to test the microphone. Then learn the talk shortcut.

After that, the pill bar appears. Click the mic button and talk.

## Updates

Each release has a list of its files with their sizes and SHA-256 hashes. The list is signed with the Pilot update
key. That key is not on GitHub. Pilot does the checks below, and it refuses the update if one check fails:

- The signature of the list matches the public key inside your copy of Pilot.
- The version is newer than your version. Pilot never installs an older version.
- The downloaded file has the size and the SHA-256 hash of the signed list.

How each install updates:

| Install | Update |
|---|---|
| AppImage | Pilot replaces its own file, then restarts. The folder of the AppImage must be writable for you. |
| Windows installer | Pilot starts the new installer. It closes Pilot, installs the update and starts Pilot again. |
| macOS zip | Pilot shows the verified zip in Finder. Replace `Pilot.app` in Applications with the new one. |
| deb, pacman, Windows zip | Download the new file from the releases page and install it the same way as the first time. |

An update check sends only the file requests to GitHub. It sends no account data and no machine id.
