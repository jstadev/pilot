#!/usr/bin/env bash
# Sign and notarize the macOS zips of a build folder in place, so Pilot opens without the Gatekeeper dialog.
# Runs on Linux with rcodesign (github.com/indygreg/apple-platform-rs, 0.29+). No Mac needed. deploy/release.sh calls
# it before it hashes the installers, so the signed manifest names the notarized zips.
#
#   deploy/sign-mac.sh <dir>              sign each pilot-*-mac-*.zip, notarize it with Apple, staple the ticket
#   DRY_RUN=1 deploy/sign-mac.sh <dir>    sign only: no call to Apple (a test with any certificate)
#   ADHOC=1 deploy/sign-mac.sh <dir>      no Developer ID: an ad-hoc signature of the whole bundle. macOS still shows its
#                                         "Not Opened" dialog, but the app has a valid signature, so the privacy
#                                         permissions attach to Pilot (the Linux build has only Electron's own signature).
#
# APPLE_DIR (required except with ADHOC=1; a folder with mode 0700, never in the repo):
#   developer-id.key  private key, PEM           developer-id.cer  "Developer ID Application" certificate (DER)
#   asc.json          App Store Connect API key (rcodesign encode-app-store-connect-api-key)
set -euo pipefail

dir=${1:?usage: deploy/sign-mac.sh <dir>}
[[ -d $dir ]] || { echo "sign-mac: no folder $dir" >&2; exit 2; }
dir=$(realpath "$dir")
apple=${APPLE_DIR:-}
dry=${DRY_RUN:-} adhoc=${ADHOC:-}
ent="$(cd "$(dirname "$0")/.." && pwd)/build/entitlements.mac.plist"
command -v rcodesign >/dev/null || { echo "sign-mac: rcodesign is missing" >&2; exit 1; }

need=()
[[ $adhoc ]] || need+=(developer-id.key developer-id.cer)
[[ $dry || $adhoc ]] || need+=(asc.json)
[[ $adhoc || -n $apple ]] || { echo "sign-mac: set APPLE_DIR to the folder with the Apple signing files" >&2; exit 1; }
for f in "${need[@]+"${need[@]}"}"; do [[ -r $apple/$f ]] || { echo "sign-mac: missing $apple/$f" >&2; exit 1; }; done

shopt -s nullglob
zips=("$dir"/pilot-*-mac-*.zip)
((${#zips[@]})) || { echo "sign-mac: no mac zips in $dir" >&2; exit 1; }
# A dmg holds the unsigned app: the notarized zip replaces it.
rm -f "$dir"/pilot-*-mac-*.dmg "$dir"/pilot-*-mac-*.dmg.blockmap

if [[ $adhoc ]]; then sign=()
else
  sign=(--pem-file "$apple/developer-id.key" --certificate-der-file "$apple/developer-id.cer")
  if [[ $dry ]]; then sign+=(--timestamp-url none); else sign+=(--for-notarization); fi
fi

work=$(mktemp -d /tmp/pilot-sign-XXXXXX)
trap 'rm -rf "$work"' EXIT
for zip in "${zips[@]}"; do
  rm -rf "$work/app" && mkdir "$work/app" && unzip -q "$zip" -d "$work/app"
  app="$work/app/Pilot.app"
  [[ -d $app ]] || { echo "sign-mac: no Pilot.app in $zip" >&2; exit 1; }
  # Apple wants the hardened runtime on every Mach-O file, also the native modules in Resources (some are not
  # executable files), and rcodesign puts flags only on the main binary unless a path scope names the file.
  # Ad-hoc: no hardened runtime (it needs a team for the native modules); the entitlements still name the microphone.
  if [[ $adhoc ]]; then scoped=(--entitlements-xml-file "$ent"); else scoped=(--code-signature-flags runtime --entitlements-xml-file "$ent"); fi
  n=0
  : >"$work/sign.log"
  while IFS= read -r -d '' f; do
    case $(od -An -tx1 -N4 "$app/$f" | tr -d ' \n') in
      cffaedfe|cefaedfe|cafebabe|bebafeca) ;;
      *) continue ;;
    esac
    n=$((n + 1))
    [[ $f == Contents/MacOS/Pilot || $adhoc ]] && continue
    # A scope with "@" (node_modules/@scope/...) is an rcodesign expression, not a path: sign that file alone
    # first; the bundle signature then keeps its runtime flag.
    if [[ $f == *@* ]]; then
      rcodesign sign "${sign[@]}" --code-signature-flags runtime "$app/$f" >>"$work/sign.log" 2>&1 || { tail -20 "$work/sign.log" >&2; exit 1; }
      continue
    fi
    scoped+=(--code-signature-flags "$f:runtime")
    # The helpers run the renderers and the speech worker: they need the JIT and the microphone too.
    [[ $f != *"/Pilot Helper"*"/Contents/MacOS/"* ]] || scoped+=(--entitlements-xml-file "$f:$ent")
  done < <(cd "$app" && find Contents -type f ! -name '*.js' ! -name '*.json' -print0)
  ((n > 1)) || { echo "sign-mac: no Mach-O files found in $zip" >&2; exit 1; }
  rcodesign sign "${sign[@]+"${sign[@]}"}" "${scoped[@]}" "$app" >>"$work/sign.log" 2>&1 || { tail -20 "$work/sign.log" >&2; exit 1; }
  [[ $dry || $adhoc ]] || rcodesign notary-submit --api-key-file "$apple/asc.json" --staple "$app"
  rm "$zip"
  (cd "$work/app" && zip -qry "$dir/${zip##*/}" Pilot.app)
  echo "sign-mac: ${zip##*/}: $n Mach-O files signed${dry:+ (dry run, not notarized)}${adhoc:+ (ad-hoc, not notarized)}"
done
