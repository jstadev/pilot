#!/bin/bash
# Build, hash and sign a Pilot release on the build host. It does not publish: upload the output to GitHub Releases.
#   deploy/release.sh [--no-build|--build-only] [linux] [win] [mac]     (default: all three)
# Out: $PILOT_DIST/<version>/ (default ./dist-release): the installers, SHA256SUMS, pilot-update.json and its
# Ed25519 signature pilot-update.json.sig (src/update.js checks both before the app offers the update).
# Each OS builds from a staged copy with the node_modules of that OS and CPU (npm ci --os --cpu), so a build holds only
# its own native modules. --no-build signs the installers already in $PILOT_BUILD (tests, or a build made elsewhere).
# --build-only builds into $PILOT_BUILD and stops: no key, no manifest (a build box with wine, then --no-build here).
# Env: PILOT_NSIS=1 (the Windows installer on Linux too; needs wine32), PILOT_UPDATE_KEY (the Ed25519 private key
# file, PEM, mode 0600; required to sign; keep it out of the repo), PILOT_UPDATE_KEYS (the public keys to check the
# signature with, default src/update-keys.json: the keys the app ships), PILOT_BUILDER (the electron-builder binary,
# default node_modules/.bin), APPLE_DIR (the Apple signing files, see deploy/sign-mac.sh; unset: no Developer ID).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
KEY=${PILOT_UPDATE_KEY:-}
PUBKEYS=${PILOT_UPDATE_KEYS:-$ROOT/src/update-keys.json}
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")
OUT=${PILOT_DIST:-$ROOT/dist-release}/$VERSION
BUILD=${PILOT_BUILD:-$ROOT/dist}
BUILDER=${PILOT_BUILDER:-$ROOT/node_modules/.bin/electron-builder}

die() { echo "release: $*" >&2; exit 1; }
build=1 sign=1 targets=()
for a in "$@"; do
  case $a in
    --no-build) build=0 ;;
    --build-only) sign=0 ;;
    linux|win|mac) targets+=("$a") ;;
    *) die "usage: release.sh [--no-build|--build-only] [linux] [win] [mac]" ;;
  esac
done
((${#targets[@]})) || targets=(linux win mac)

[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "package.json version $VERSION is not like 1.2.3"
((build || sign)) || die "--no-build and --build-only together do nothing"
((sign)) && { [[ -n $KEY ]] || die "set PILOT_UPDATE_KEY to the Ed25519 private key file that signs the release"
[[ -r $KEY ]] || die "cannot read the signing key $KEY"
# A version is released once: a second manifest for the same version would confuse every app that saw the first.
[[ ! -e $OUT ]] || die "$OUT exists already; raise the version in package.json"; }

# One staged build: $1 npm os, $2 npm cpu, then the electron-builder target arguments.
stage_build() {
  local os=$1 cpu=$2 dir; shift 2
  local rc=0
  dir=$(mktemp -d /tmp/pilot-stage-XXXXXX)
  # Production modules only, no install scripts: every native module is a prebuilt package of its OS and CPU.
  # npmRebuild off: the prebuilt modules are for the target OS, and a rebuild on Linux would build Linux ones.
  { rsync -a --exclude node_modules --exclude .git --exclude dist "$ROOT/" "$dir/" &&
    (cd "$dir" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error --os="$os" --cpu="$cpu") &&
    "$BUILDER" --projectDir "$dir" "$@" --publish never -c.npmRebuild=false -c.directories.output="$BUILD"; } || rc=$?
  # The unpacked app folders are only steps of the build: drop them to save disk space.
  rm -rf "$dir" "$BUILD"/*-unpacked "$BUILD"/mac "$BUILD"/mac-*/
  return $rc
}

if ((build)); then
  rm -rf "$BUILD"
  for t in "${targets[@]}"; do
    case $t in
      linux) stage_build linux x64 --linux --x64 ;;
      # Portable zip, and the NSIS installer with PILOT_NSIS=1 or off Linux. No signing certificate yet (docs/INSTALL.md:
      # SmartScreen). On Linux, NSIS runs its 32-bit uninstaller stub under wine, so it needs wine32 (i386 multiarch).
      win) w=(zip); [[ $(uname) != Linux || ${PILOT_NSIS:-} == 1 ]] && w=(nsis zip)
           # rcedit gives the exe its icon and version; it needs Windows or wine (the build container). No certificate
           # is set, so nothing is signed.
           e=(); { [[ $(uname) != Linux ]] || command -v wine >/dev/null; } && e=(-c.win.signAndEditExecutable=true)
           stage_build win32 x64 --win "${w[@]}" --x64 "${e[@]}" ;;
      # A dmg needs hdiutil, so macOS only; other hosts build the zip of each CPU.
      mac) if [[ $(uname) == Darwin ]]; then m=(zip dmg); else m=(zip); fi
           stage_build darwin arm64 --mac "${m[@]}" --arm64
           stage_build darwin x64 --mac "${m[@]}" --x64 ;;
    esac
  done
fi

((sign)) || { echo "release: built into $BUILD (not signed)"; ls -l "$BUILD"; exit 0; }

# The platform id (src/update.js PLATFORMS) of an installer name pilot-<version>-<os>-<arch>.<ext>; other files skip.
platform_of() {
  case $1 in
    # The x64 names of electron-builder only: an arm64 or aarch64 build is no linux-x64 file.
    pilot-$VERSION-linux-x86_64.AppImage|pilot-$VERSION-linux-amd64.deb|pilot-$VERSION-linux-x64.pacman) echo linux-x64 ;;
    pilot-$VERSION-win-x64.exe|pilot-$VERSION-win-x64.zip) echo win32-x64 ;;
    pilot-$VERSION-mac-arm64.zip|pilot-$VERSION-mac-arm64.dmg) echo darwin-arm64 ;;
    pilot-$VERSION-mac-x64.zip|pilot-$VERSION-mac-x64.dmg) echo darwin-x64 ;;
  esac
}

mkdir -p "${OUT%/*}"
stage=$(mktemp -d "${OUT%/*}/.pilot-$VERSION-XXXXXX")
trap 'rm -rf "$stage"' EXIT
for f in "$BUILD"/pilot-"$VERSION"-*; do
  [[ -f $f && -n $(platform_of "${f##*/}") ]] && cp "$f" "$stage/${f##*/}"
done
# The Mac zips get a Developer ID signature and Apple's notarization before the hashes, so the manifest names the
# notarized files. Without the Apple files the zips stay unsigned and macOS shows its "Not Opened" dialog.
if compgen -G "$stage/pilot-$VERSION-mac-*.zip" >/dev/null; then
  if [[ -n ${APPLE_DIR:-} && -r $APPLE_DIR/developer-id.cer ]]; then bash "$ROOT/deploy/sign-mac.sh" "$stage" || die "mac signing failed"
  # 1: an ad-hoc signature of the whole bundle, so macOS keeps the permissions of this build. raw: as built (tests).
  elif [[ ${PILOT_MAC_UNSIGNED:-} == 1 ]]; then echo "release: the mac zips get only an ad-hoc signature (PILOT_MAC_UNSIGNED=1)" >&2
    ADHOC=1 bash "$ROOT/deploy/sign-mac.sh" "$stage" || die "mac ad-hoc signing failed"
  elif [[ ${PILOT_MAC_UNSIGNED:-} == raw ]]; then echo "release: the mac zips stay as built (PILOT_MAC_UNSIGNED=raw)" >&2
  else die "no Developer ID (set APPLE_DIR to the folder with developer-id.cer): sign the mac zips (README) or set PILOT_MAC_UNSIGNED=1"; fi
fi
list=()
for f in "$stage"/pilot-"$VERSION"-*; do
  n=${f##*/} p=$(platform_of "$n")
  [[ -n $p ]] || continue
  list+=("$n" "$p" "$(sha256sum "$f" | cut -d' ' -f1)" "$(stat -c %s "$f")")
done
((${#list[@]})) || die "no installers of $VERSION in $BUILD"

# The commit that update.sh installs. Its own line: inside an argument, a failed git would not stop the script.
commit=$(git -C "$ROOT" rev-parse HEAD) || die "cannot read the commit of $ROOT"
# The manifest through src/update.js, so its schema is the one the app parses.
node --input-type=module -e '
  const [root, version, commit, ...l] = process.argv.slice(1);
  const { buildManifest } = await import(root + "/src/update.js");
  const files = [];
  for (let i = 0; i < l.length; i += 4) files.push({ name: l[i], platform: l[i + 1], sha256: l[i + 2], size: Number(l[i + 3]) });
  process.stdout.write(buildManifest(version, files, new Date(), commit));
' "$ROOT" "$VERSION" "$commit" "${list[@]}" >"$stage/pilot-update.json"

# Ed25519 over the exact manifest bytes; the key stays in openssl.
openssl pkeyutl -sign -rawin -inkey "$KEY" -in "$stage/pilot-update.json" | base64 -w0 >"$stage/pilot-update.json.sig"
# The check the app does, with the keys it ships: a release that the app refuses stops here.
node --input-type=module -e '
  const [root, dir, keys] = process.argv.slice(1);
  const { readFileSync } = await import("node:fs");
  const u = await import(root + "/src/update.js");
  const raw = readFileSync(dir + "/pilot-update.json");
  u.verifySignature(raw, readFileSync(dir + "/pilot-update.json.sig"), u.loadKeys(keys));
  u.parseManifest(raw);
' "$ROOT" "$stage" "$PUBKEYS" || die "the signature does not verify with $PUBKEYS"

(cd "$stage" && sha256sum pilot-"$VERSION"-* pilot-update.json pilot-update.json.sig >SHA256SUMS)
chmod 0755 "$stage" && chmod 0644 "$stage"/*
mv -T "$stage" "$OUT"
trap - EXIT
echo "release: $OUT"
(cd "$OUT" && ls -l)
