#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
EAS_CLI_VERSION="${EAS_CLI_VERSION:-18.13.0}"
EAS_CLI_BIN="${EAS_CLI_BIN:-}"
if [[ -n "${EAS_CLI_BIN}" ]]; then
  if [[ "${EAS_CLI_BIN}" == */* && "${EAS_CLI_BIN}" != /* ]]; then
    EAS_CLI_BIN="${PWD}/${EAS_CLI_BIN#./}"
  fi
  EAS_CLI_CMD=("${EAS_CLI_BIN}")
else
  EAS_CLI_CMD=(npx --yes "eas-cli@${EAS_CLI_VERSION}")
fi
VARIANT="production"
PLATFORM="android"
MESSAGE=""
EXECUTE=0
SKIP_BUILD=0
SKIP_UPDATE=0
SUBMIT=0
LOCAL_BUILD=0
CUT_RELEASE=0
UPDATE_ONLY=0
STORE_METADATA=0
PLATFORM_SET=0
COMMAND_COUNT=0

need_value() {
  if [[ -z "${2:-}" || "$2" == -* ]]; then
    echo "ERROR: $1 needs a value." >&2
    exit 1
  fi
}

usage() {
  cat <<USAGE
Usage: bash scripts/release/release.sh [options]

Dry-run by default. Add --execute to run EAS commands.

Options:
  --variant development|preview|production
  --platform ios|android (default: android; iOS must be explicit)
  --message <text>       EAS Update message
  --skip-build           Do not run EAS Build
  --skip-update          Do not run EAS Update
  --update-only          Publish one EAS Update to iOS and Android, no build or submission.
                         Refused unless native inputs match the companion-v<version> tag
  --store-metadata       Check the store listing in fastlane/ and plan its upload, nothing else.
                         With --execute, Google reviews and publishes it; Apple keeps it as a draft
  --cut-release          Regenerate companion release proposal from farmslot root
  --submit               Submit matching build (automatic for production Android)
  --local                Use local build for development profiles only
  --execute              Actually run the mutating commands
  -h, --help             Show this help

Environment:
  EAS_CLI_VERSION        eas-cli version for default npx invocation (default: 18.13.0)
  EAS_CLI_BIN            Optional EAS CLI binary override instead of npx --yes eas-cli@<version>
USAGE
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --variant)
      VARIANT="${2:-}"; shift 2 ;;
    --variant=*)
      VARIANT="${1#*=}"; shift ;;
    --platform)
      PLATFORM="${2:-}"; PLATFORM_SET=1; shift 2 ;;
    --platform=*)
      PLATFORM="${1#*=}"; PLATFORM_SET=1; shift ;;
    --message)
      need_value "$1" "${2:-}"; MESSAGE="$2"; shift 2 ;;
    --message=*)
      MESSAGE="${1#*=}"; shift ;;
    --skip-build)
      SKIP_BUILD=1; shift ;;
    --skip-update)
      SKIP_UPDATE=1; shift ;;
    --update-only)
      UPDATE_ONLY=1; shift ;;
    --store-metadata)
      STORE_METADATA=1; shift ;;
    --cut-release)
      CUT_RELEASE=1; shift ;;
    --submit)
      SUBMIT=1; shift ;;
    --local)
      LOCAL_BUILD=1; shift ;;
    --execute)
      EXECUTE=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "ERROR: unknown release option '$1'." >&2
      usage >&2
      exit 1 ;;
  esac
done

case "${VARIANT}" in
  development|preview|production) ;;
  *) echo "ERROR: unsupported variant '${VARIANT}'." >&2; exit 1 ;;
esac
case "${PLATFORM}" in
  ios|android) ;;
  *) echo "ERROR: unsupported platform '${PLATFORM}'." >&2; exit 1 ;;
esac
if [[ "${VARIANT}" == "development" && "${SUBMIT}" -eq 1 ]]; then
  echo "ERROR: development builds are not store-submitted." >&2
  exit 1
fi
if [[ "${VARIANT}" == "preview" && "${PLATFORM}" == "ios" && "${SUBMIT}" -eq 1 ]]; then
  echo "ERROR: preview iOS builds use internal distribution and cannot be submitted to App Store Connect." >&2
  exit 1
fi

if [[ "${STORE_METADATA}" -eq 1 ]]; then
  if [[ "${UPDATE_ONLY}" -eq 1 || "${SUBMIT}" -eq 1 || "${CUT_RELEASE}" -eq 1 || "${VARIANT}" != "production" ]]; then
    echo "ERROR: --store-metadata covers the production listing only and runs alone." >&2
    exit 1
  fi
  metadata_args=(--platform "${PLATFORM}")
  if [[ "${EXECUTE}" -eq 1 ]]; then
    metadata_args+=(--execute)
    if [[ "${PLATFORM}" == "android" ]]; then
      bash "${SCRIPT_DIR}/ensure-play-service-account.sh"
      export SUPPLY_JSON_KEY="${APP_DIR}/.eas/google-play-service-account.json"
    fi
  else
    echo "[release] DRY RUN; add --execute to upload the listing."
  fi
  exec node "${SCRIPT_DIR}/store-metadata.mjs" "${metadata_args[@]}"
fi
if [[ "${UPDATE_ONLY}" -eq 1 ]]; then
  if [[ "${SUBMIT}" -eq 1 || "${SKIP_UPDATE}" -eq 1 || "${PLATFORM_SET}" -eq 1 ]]; then
    echo "ERROR: --update-only updates both platforms and submits nothing; drop --submit, --skip-update and --platform." >&2
    exit 1
  fi
  SKIP_BUILD=1
  PLATFORM="all"
fi
# An update also reaches apps that are already installed, even when this run builds a new one.
if [[ "${SKIP_UPDATE}" -eq 0 ]]; then
  native_base_args=()
  [[ "${SKIP_BUILD}" -eq 1 ]] || native_base_args=(--new-build)
  node "${SCRIPT_DIR}/check-native-base.mjs" ${native_base_args[@]+"${native_base_args[@]}"}
fi

platforms=("${PLATFORM}")
PLAY_RELEASE=0
if [[ "${VARIANT}" == "production" && "${PLATFORM}" == "android" ]]; then
  PLAY_RELEASE=1
  SUBMIT=1
fi

print_command() {
  local arg
  for arg in "$@"; do
    printf '%q ' "${arg}"
  done
  printf '\n'
}

run_cmd() {
  COMMAND_COUNT=$((COMMAND_COUNT + 1))
  printf '[release] '
  print_command "$@"
  if [[ "${EXECUTE}" -eq 1 ]]; then
    "$@"
  fi
}

capture_cmd() {
  local output="$1"
  shift
  COMMAND_COUNT=$((COMMAND_COUNT + 1))
  printf '[release] '
  print_command "$@"
  if [[ "${EXECUTE}" -eq 1 ]]; then
    "$@" > "$output"
  fi
}

REPO_ROOT="$(cd "${APP_DIR}/../.." && pwd)"

if [[ "${CUT_RELEASE}" -eq 1 ]]; then
  run_cmd node "${REPO_ROOT}/scripts/release/curate-changelog.mjs" --group companion --out .release-cut/proposal.json
  echo "[release] Review ${REPO_ROOT}/.release-cut/proposal.json, then run:"
  echo "[release]   yarn release:cut --group companion --from-proposal .release-cut/proposal.json --execute"
fi

CAPTURE_BUILD=0
if [[ "${PLAY_RELEASE}" -eq 1 || ( "${SUBMIT}" -eq 1 && "${SKIP_BUILD}" -eq 0 ) ]]; then
  CAPTURE_BUILD=1
fi

cd "${APP_DIR}"
RELEASE_TMP="<private-release-state>"
if [[ "${CAPTURE_BUILD}" -eq 1 && "${EXECUTE}" -eq 1 ]]; then
  RELEASE_TMP="$(mktemp -d "${TMPDIR:-/tmp}/companion-release.XXXXXX")"
  trap 'rm -rf "$RELEASE_TMP"' EXIT
fi
BUILD_JSON="${RELEASE_TMP}/build.json"
PLAY_STATE="${RELEASE_TMP}/tracks-before.json"
echo "[release] Variant: ${VARIANT}"
echo "[release] Platform: ${PLATFORM}"
if [[ "${EXECUTE}" -eq 1 ]]; then
  echo "[release] EXECUTE enabled; mutating EAS commands will run."
else
  echo "[release] DRY RUN; add --execute to run mutating EAS commands."
fi

CAPTURED_BUILD_ID=""
for target_platform in "${platforms[@]}"; do
  if [[ "${SKIP_BUILD}" -eq 0 ]]; then
    build_args=(env APP_VARIANT="${VARIANT}" NODE_ENV="${VARIANT}" "${EAS_CLI_CMD[@]}" build --platform "${target_platform}" --profile "${VARIANT}" --non-interactive)
    if [[ "${VARIANT}" == "development" && "${LOCAL_BUILD}" -eq 1 ]]; then
      build_args+=(--local)
    fi
    if [[ "${CAPTURE_BUILD}" -eq 1 ]]; then
      capture_cmd "$BUILD_JSON" "${build_args[@]}" --wait --json
      if [[ "${PLAY_RELEASE}" -eq 0 && "${EXECUTE}" -eq 1 ]]; then
        CAPTURED_BUILD_ID="$(node -e 'const builds=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const expected=process.argv[2].toUpperCase();const variant=process.argv[3];const b=Array.isArray(builds)&&builds.length===1?builds[0]:null;if(!b?.id||b.status!=="FINISHED"||b.platform!==expected||(variant==="production"&&b.distribution!=="STORE")){console.error(`[release] Expected one finished ${expected} build in ${process.argv[1]}`);process.exit(1);}process.stdout.write(b.id);' "$BUILD_JSON" "$target_platform" "$VARIANT")"
      fi
    else
      run_cmd "${build_args[@]}"
    fi
  fi
done

if [[ "${PLAY_RELEASE}" -eq 1 && "${SKIP_BUILD}" -eq 1 ]]; then
  capture_cmd "$BUILD_JSON" env APP_VARIANT=production NODE_ENV=production "${EAS_CLI_CMD[@]}" build:list --platform android --build-profile production --distribution store --status finished --limit 1 --json --non-interactive
fi

if [[ "${SKIP_UPDATE}" -eq 0 ]]; then
  update_message="${MESSAGE:-${VARIANT} release $(date -u +%Y-%m-%dT%H:%M:%SZ)}"
  run_cmd env APP_VARIANT="${VARIANT}" NODE_ENV="${VARIANT}" "${EAS_CLI_CMD[@]}" update --platform "${PLATFORM}" --channel "${VARIANT}" --environment "${VARIANT}" --message "${update_message}" --non-interactive
fi

if [[ "${SUBMIT}" -eq 1 ]]; then
  for target_platform in "${platforms[@]}"; do
    if [[ "${PLAY_RELEASE}" -eq 1 ]]; then
      run_cmd bash "${SCRIPT_DIR}/ensure-play-service-account.sh"
      run_cmd node "${SCRIPT_DIR}/play-tracks.mjs" snapshot "$BUILD_JSON" "$PLAY_STATE"
      build_id="<built-production-android-id>"
      if [[ "${EXECUTE}" -eq 1 ]]; then
        build_id="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.buildId)' "$PLAY_STATE")"
      fi
      submit_source=(--id "$build_id" --wait)
    elif [[ "${CAPTURE_BUILD}" -eq 1 ]]; then
      build_id="<built-${VARIANT}-${target_platform}-id>"
      if [[ "${EXECUTE}" -eq 1 ]]; then
        build_id="${CAPTURED_BUILD_ID}"
      fi
      submit_source=(--id "$build_id" --wait)
    else
      submit_source=(--latest)
    fi
    submit_args=(
      env APP_VARIANT="${VARIANT}" NODE_ENV="${VARIANT}"
      "${EAS_CLI_CMD[@]}" submit
      --platform "${target_platform}"
      --profile "${VARIANT}"
      "${submit_source[@]}"
      --non-interactive
    )
    if [[ "${target_platform}" == "android" ]]; then
      if [[ "${PLAY_RELEASE}" -eq 1 ]]; then
        echo "[release] Upload once to internal, promote that versionCode to alpha, then verify both tracks."
        echo "[release] Public production-track publication remains manual."
      elif [[ "${EXECUTE}" -eq 1 ]]; then
        bash "${SCRIPT_DIR}/ensure-play-service-account.sh"
      else
        echo "[release] Android submit uses .eas/google-play-service-account.json (symlinked at execute time)."
      fi
    fi
    run_cmd "${submit_args[@]}"
    if [[ "${PLAY_RELEASE}" -eq 1 ]]; then
      run_cmd node "${SCRIPT_DIR}/play-tracks.mjs" promote "$BUILD_JSON" "$PLAY_STATE"
    fi
  done
fi

echo "[release] Planned ${COMMAND_COUNT} command(s)."
