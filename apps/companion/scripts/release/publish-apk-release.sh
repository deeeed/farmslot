#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
EAS_CLI_VERSION="${EAS_CLI_VERSION:-18.13.0}"
EAS_CLI_BIN="${EAS_CLI_BIN:-}"
if [[ -n "${EAS_CLI_BIN}" ]]; then
  EAS_CLI_CMD=("${EAS_CLI_BIN}")
else
  EAS_CLI_CMD=(npx --yes "eas-cli@${EAS_CLI_VERSION}")
fi
KEYS_RUN_BIN="${KEYS_RUN_BIN:-${HOME}/.local/bin/keys-run}"
GITHUB_REPO="${COMPANION_GITHUB_REPO:-deeeed/farmslot}"
INSTALL_DOCS_URL="https://farmslot.io/docs/products/mobile-companion#install"
APK_PATH=""
VARIANT="production"
TAG=""
TITLE=""
NOTES=""
EXECUTE=0

usage() {
  cat <<USAGE
Usage: bash scripts/release/publish-apk-release.sh [options]

Publish a Companion Android APK as a GitHub Release asset.
Dry-run by default. Add --execute to download the APK and create the release.

Options:
  --apk <path>           Local .apk to upload (default: latest finished EAS <variant>_apk build)
  --variant preview|production (default: production)
  --tag <tag>            Release tag (default: companion-v<package.json version>, -preview suffix for preview)
  --title <title>        Release title
  --notes <text>         Release notes
  --execute              Actually download the build and create the GitHub Release
  -h, --help             Show this help

Environment:
  EAS_CLI_VERSION        eas-cli version for default npx invocation (default: 18.13.0)
  EAS_CLI_BIN            Optional EAS CLI binary override
  KEYS_RUN_BIN           keys-run path (default: ~/.local/bin/keys-run)
  COMPANION_GITHUB_REPO  Release repository (default: deeeed/farmslot)
USAGE
}

fail() {
  echo "ERROR: $1" >&2
  exit 1
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --apk) APK_PATH="${2:-}"; shift 2 ;;
    --apk=*) APK_PATH="${1#*=}"; shift ;;
    --variant) VARIANT="${2:-}"; shift 2 ;;
    --variant=*) VARIANT="${1#*=}"; shift ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --tag=*) TAG="${1#*=}"; shift ;;
    --title) TITLE="${2:-}"; shift 2 ;;
    --title=*) TITLE="${1#*=}"; shift ;;
    --notes) NOTES="${2:-}"; shift 2 ;;
    --notes=*) NOTES="${1#*=}"; shift ;;
    --execute) EXECUTE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "ERROR: unknown option '$1'." >&2
      usage >&2
      exit 1 ;;
  esac
done

case "${VARIANT}" in
  production) ASSET_NAME="farmslot-companion.apk"; TAG_SUFFIX="" ;;
  preview) ASSET_NAME="farmslot-companion-preview.apk"; TAG_SUFFIX="-preview" ;;
  *) fail "unsupported variant '${VARIANT}' (use preview or production)." ;;
esac
EAS_PROFILE="${VARIANT}_apk"

if [[ -n "${APK_PATH}" ]]; then
  [[ "${APK_PATH}" == *.apk ]] || fail "--apk must point to a .apk file: ${APK_PATH}"
  [[ -f "${APK_PATH}" ]] || fail "APK not found: ${APK_PATH}"
  APK_PATH="$(cd "$(dirname "${APK_PATH}")" && pwd)/$(basename "${APK_PATH}")"
fi

VERSION="$(node -p 'require(process.argv[1]).version' "${APP_DIR}/package.json")"
[[ -n "${VERSION}" && "${VERSION}" != "undefined" ]] || fail "no version in ${APP_DIR}/package.json"
TAG="${TAG:-companion-v${VERSION}${TAG_SUFFIX}}"
TITLE="${TITLE:-Farmslot Companion ${VERSION} (Android ${VARIANT} APK)}"
NOTES="${NOTES:-Android ${VARIANT} APK for Farmslot Companion ${VERSION}. Download ${ASSET_NAME}, allow installs from your browser, then pair from Command Center. Install guide: ${INSTALL_DOCS_URL}}"

print_command() {
  local arg
  for arg in "$@"; do
    printf '%q ' "${arg}"
  done
  printf '\n'
}

run_cmd() {
  printf '[apk-release] '
  print_command "$@"
  if [[ "${EXECUTE}" -eq 1 ]]; then
    "$@"
  fi
}

STAGE_DIR="<staging-dir>"
if [[ "${EXECUTE}" -eq 1 ]]; then
  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/companion-apk-release.XXXXXX")"
  trap 'rm -rf "${STAGE_DIR}"' EXIT
fi
STAGED_APK="${STAGE_DIR}/${ASSET_NAME}"

echo "[apk-release] Variant: ${VARIANT}"
echo "[apk-release] Tag: ${TAG}"
echo "[apk-release] Asset: ${ASSET_NAME}"
if [[ "${EXECUTE}" -eq 1 ]]; then
  echo "[apk-release] EXECUTE enabled; the GitHub Release will be created."
else
  echo "[apk-release] DRY RUN; add --execute to download the APK and create the release."
fi

cd "${APP_DIR}"
if [[ -n "${APK_PATH}" ]]; then
  run_cmd cp "${APK_PATH}" "${STAGED_APK}"
else
  BUILD_JSON="${STAGE_DIR}/build.json"
  list_cmd=(env APP_VARIANT="${VARIANT}" NODE_ENV="${VARIANT}" "${EAS_CLI_CMD[@]}" build:list --platform android --build-profile "${EAS_PROFILE}" --status finished --limit 1 --json --non-interactive)
  printf '[apk-release] '
  print_command "${list_cmd[@]}"
  if [[ "${EXECUTE}" -eq 1 ]]; then
    "${list_cmd[@]}" > "${BUILD_JSON}"
    APK_URL="$(node -e '
      const builds = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const url = Array.isArray(builds) && builds[0]?.artifacts?.buildUrl;
      if (!url || !/\.apk$/i.test(new URL(url).pathname)) {
        console.error(`ERROR: no finished ${process.argv[2]} APK build found; run yarn build:android:${process.argv[3]}-apk or pass --apk.`);
        process.exit(1);
      }
      process.stdout.write(url);
    ' "${BUILD_JSON}" "${EAS_PROFILE}" "${VARIANT}")"
  else
    APK_URL="<latest-${EAS_PROFILE}-artifact-url>"
  fi
  run_cmd curl -fsSL -o "${STAGED_APK}" "${APK_URL}"
fi

release_args=(gh release create "${TAG}" "${STAGED_APK}" --repo "${GITHUB_REPO}" --title "${TITLE}" --notes "${NOTES}")
if [[ "${VARIANT}" == "preview" ]]; then
  release_args+=(--prerelease)
fi
run_cmd "${KEYS_RUN_BIN}" GH_TOKEN=GITHUB_TOKEN_DEEEED -- "${release_args[@]}"
