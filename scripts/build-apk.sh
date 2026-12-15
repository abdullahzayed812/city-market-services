#!/usr/bin/env bash
# Builds Android APKs for the React Native apps in mobile/.
#
# Usage:
#   ./scripts/build-apk.sh customer                 # one app
#   ./scripts/build-apk.sh vendor delivery          # several
#   ./scripts/build-apk.sh all                      # every app
#   ./scripts/build-apk.sh customer --debug         # debug build (default: release)
#   ./scripts/build-apk.sh all --all-abis           # also include x86/x86_64 (emulators)
#   npm run apk -- customer                         # same, through npm
#
# Output: apk/<App>-v<versionName>-<debug|release>-<YYYYMMDD-HHMM>.apk (gitignored)
#
# By default only real-phone CPUs are built (arm64-v8a, armeabi-v7a): a smaller APK.
# One app failing does not stop the others; a summary is printed at the end.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MOBILE="$ROOT/mobile"
OUT="$ROOT/apk"
APPS_ALL=(Admin Courier Customer Delivery Vendor)

BUILD_TYPE=release
ABIS="arm64-v8a,armeabi-v7a"
APPS=()

usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

# Match an app name case-insensitively (customer -> Customer)
resolve_app() {
  local want="${1,,}" a
  for a in "${APPS_ALL[@]}"; do
    [[ "${a,,}" == "$want" ]] && { echo "$a"; return 0; }
  done
  return 1
}

for arg in "$@"; do
  case "$arg" in
    --debug)    BUILD_TYPE=debug ;;
    --release)  BUILD_TYPE=release ;;
    --all-abis) ABIS="armeabi-v7a,arm64-v8a,x86,x86_64" ;;
    -h|--help)  usage; exit 0 ;;
    all)        APPS=("${APPS_ALL[@]}") ;;
    -*)         echo "Unknown option: $arg"; usage; exit 1 ;;
    *)
      if app=$(resolve_app "$arg"); then
        APPS+=("$app")
      else
        echo "Unknown app: $arg (choose from: ${APPS_ALL[*]}, all)"; exit 1
      fi ;;
  esac
done

if [[ ${#APPS[@]} -eq 0 ]]; then
  usage; exit 1
fi
# Drop duplicates, keep order
mapfile -t APPS < <(printf '%s\n' "${APPS[@]}" | awk '!seen[$0]++')

# ── Toolchain ─────────────────────────────────────────────────────────────────
command -v java >/dev/null || { echo "ERROR: java not found (JDK 17 needed)."; exit 1; }
if [[ -z "${ANDROID_HOME:-}" ]]; then
  for d in "${ANDROID_SDK_ROOT:-}" /opt/android-sdk "$HOME/Android/Sdk"; do
    [[ -n "$d" && -d "$d" ]] && { export ANDROID_HOME="$d"; break; }
  done
fi
[[ -n "${ANDROID_HOME:-}" ]] || { echo "ERROR: Android SDK not found: set ANDROID_HOME."; exit 1; }
echo "==> Android SDK: $ANDROID_HOME"
echo "==> Build: $BUILD_TYPE | ABIs: $ABIS | Apps: ${APPS[*]}"

# ── Shared packages (apps consume their compiled dist/) ───────────────────────
echo "==> Building shared/ ..."
(cd "$ROOT" && npm run build:shared >/dev/null) || { echo "ERROR: shared build failed."; exit 1; }
echo "==> Building mobile/shared-ui ..."
(cd "$MOBILE/shared-ui" && { [[ -d node_modules ]] || npm ci; } && npm run build >/dev/null) \
  || { echo "ERROR: mobile/shared-ui build failed."; exit 1; }

mkdir -p "$OUT"
TASK="assemble${BUILD_TYPE^}"
STAMP="$(date +%Y%m%d-%H%M)"
declare -a OK=() FAILED=()

for app in "${APPS[@]}"; do
  dir="$MOBILE/$app"
  echo ""
  echo "════ $app ($BUILD_TYPE) ════"
  if [[ ! -d "$dir/android" ]]; then
    echo "  missing $dir/android"; FAILED+=("$app (no android/)"); continue
  fi

  if [[ ! -d "$dir/node_modules" ]]; then
    echo "  installing dependencies ..."
    (cd "$dir" && npm ci) || { FAILED+=("$app (npm ci)"); continue; }
  fi

  if ! (cd "$dir/android" && ./gradlew "$TASK" -PreactNativeArchitectures="$ABIS"); then
    FAILED+=("$app (gradle)"); continue
  fi

  apk="$dir/android/app/build/outputs/apk/$BUILD_TYPE/app-$BUILD_TYPE.apk"
  if [[ ! -f "$apk" ]]; then
    FAILED+=("$app (no APK at $apk)"); continue
  fi

  version=$(grep -m1 -oP 'versionName\s+"\K[^"]+' "$dir/android/app/build.gradle" || echo "0")
  dest="$OUT/$app-v$version-$BUILD_TYPE-$STAMP.apk"
  cp "$apk" "$dest"
  OK+=("$dest ($(du -h "$dest" | cut -f1))")
done

echo ""
echo "════ Summary ════"
for x in "${OK[@]}";     do echo "  ✔ $x"; done
for x in "${FAILED[@]}"; do echo "  ✘ $x"; done
[[ ${#FAILED[@]} -eq 0 ]]
