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
GIT_REMOTE="${COMPANION_GIT_REMOTE:-https://github.com/${GITHUB_REPO}.git}"
INSTALL_DOCS_URL="https://farmslot.io/docs/products/mobile-companion#install"
BUILD_ID=""
VARIANT="production"
TAG=""
TARGET=""
TITLE=""
NOTES=""
EXECUTE=0

usage() {
  cat <<USAGE
Usage: bash scripts/release/publish-apk-release.sh --build-id <id> [options]

Publish one finished EAS <variant>_apk build as a Companion GitHub Release asset.
The build is read with eas build:view, also on dry runs: its appVersion sets the default tag and
its gitCommitHash is the release target. An existing tag at another commit is refused.
Dry-run by default. Add --execute to download the APK and create the release.

Options:
  --build-id <id>        EAS build to publish (required)
  --variant preview|production (default: production)
  --tag <tag>            Release tag (default with --build-id: companion-v<appVersion>, -preview suffix for preview)
  --target <sha>         Expected build commit; refused when it differs from the build's gitCommitHash
  --title <title>        Release title
  --notes <text>         Release notes
  --execute              Actually download the build and create the GitHub Release
  -h, --help             Show this help

Environment:
  EAS_CLI_VERSION        eas-cli version for default npx invocation (default: 18.13.0)
  EAS_CLI_BIN            Optional EAS CLI binary override
  KEYS_RUN_BIN           keys-run path (default: ~/.local/bin/keys-run)
  COMPANION_GITHUB_REPO  Release repository (default: deeeed/farmslot)
  COMPANION_GIT_REMOTE   Remote checked for an existing tag (default: https://github.com/<repo>.git)
USAGE
}

fail() {
  echo "ERROR: $1" >&2
  exit 1
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --build-id) BUILD_ID="${2:-}"; shift 2 ;;
    --build-id=*) BUILD_ID="${1#*=}"; shift ;;
    --variant) VARIANT="${2:-}"; shift 2 ;;
    --variant=*) VARIANT="${1#*=}"; shift ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --tag=*) TAG="${1#*=}"; shift ;;
    --target) TARGET="${2:-}"; shift 2 ;;
    --target=*) TARGET="${1#*=}"; shift ;;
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

[[ -n "${BUILD_ID}" ]] || fail "--build-id <eas-build-id> is required (see eas build:list --platform android --build-profile ${EAS_PROFILE})."
if [[ -n "${TARGET}" && ! "${TARGET}" =~ ^[0-9a-f]{40}$ ]]; then
  fail "--target must be a full 40-character commit SHA: ${TARGET}"
fi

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

cd "${APP_DIR}"
# Read-only lookup, also on dry runs, so the plan shows the build's real version and commit.
view_cmd=(env APP_VARIANT="${VARIANT}" NODE_ENV="${VARIANT}" "${EAS_CLI_CMD[@]}" build:view "${BUILD_ID}" --json)
printf '[apk-release] '
print_command "${view_cmd[@]}"
BUILD_JSON="$("${view_cmd[@]}")" || fail "eas build:view ${BUILD_ID} failed; check the EAS login and build ID."
BUILD_FIELDS="$(node -e '
  const [raw, profile, target] = process.argv.slice(1);
  let b;
  try {
    b = JSON.parse(raw);
  } catch {
    console.error("ERROR: eas build:view returned no build JSON.");
    process.exit(1);
  }
  const url = b?.artifacts?.buildUrl ?? "";
  const problems = [];
  if (b?.status !== "FINISHED") problems.push(`status ${b?.status} is not FINISHED`);
  if (b?.platform !== "ANDROID") problems.push(`platform ${b?.platform} is not ANDROID`);
  if (b?.buildProfile !== profile) problems.push(`profile ${b?.buildProfile} is not ${profile}`);
  if (!/\.apk$/i.test(url ? new URL(url).pathname : "")) problems.push("artifact is not an .apk");
  if (!b?.appVersion) problems.push("appVersion is missing");
  if (!/^[0-9a-f]{40}$/.test(b?.gitCommitHash ?? "")) problems.push("gitCommitHash is missing");
  if (target && b?.gitCommitHash !== target) problems.push(`--target ${target} differs from the build commit ${b?.gitCommitHash}`);
  if (problems.length) {
    console.error(`ERROR: EAS build ${b?.id} cannot be published: ${problems.join("; ")}.`);
    process.exit(1);
  }
  process.stdout.write([b.appVersion, b.gitCommitHash, url].join("\n"));
  ' "${BUILD_JSON}" "${EAS_PROFILE}" "${TARGET}")"
{ read -r VERSION; read -r TARGET; read -r APK_URL; } <<<"${BUILD_FIELDS}"

TAG="${TAG:-companion-v${VERSION}${TAG_SUFFIX}}"
# gh release create only uses --target for a new tag, so an existing tag must already point at the build.
printf '[apk-release] '
print_command git ls-remote --tags "${GIT_REMOTE}" "refs/tags/${TAG}" "refs/tags/${TAG}^{}"
TAG_REFS="$(git ls-remote --tags "${GIT_REMOTE}" "refs/tags/${TAG}" "refs/tags/${TAG}^{}")" \
  || fail "could not read tags from ${GIT_REMOTE}."
TAG_COMMIT="$(awk '$2 ~ /\^\{\}$/ { peeled = $1 } !($2 ~ /\^\{\}$/) { plain = $1 } END { print (peeled != "" ? peeled : plain) }' <<<"${TAG_REFS}")"
if [[ -n "${TAG_COMMIT}" && "${TAG_COMMIT}" != "${TARGET}" ]]; then
  fail "tag ${TAG} already points at ${TAG_COMMIT}, not the build commit ${TARGET}."
fi
TITLE="${TITLE:-Farmslot Companion ${VERSION} (Android ${VARIANT} APK)}"
NOTES="${NOTES:-Android ${VARIANT} APK for Farmslot Companion ${VERSION}, built from ${TARGET}. Download ${ASSET_NAME}, allow installs from your browser, then pair from Command Center. Install guide: ${INSTALL_DOCS_URL}}"

STAGE_DIR="<staging-dir>"
if [[ "${EXECUTE}" -eq 1 ]]; then
  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/companion-apk-release.XXXXXX")"
  trap 'rm -rf "${STAGE_DIR}"' EXIT
fi
STAGED_APK="${STAGE_DIR}/${ASSET_NAME}"

echo "[apk-release] Variant: ${VARIANT}"
echo "[apk-release] Tag: ${TAG}"
echo "[apk-release] Target: ${TARGET}"
echo "[apk-release] Asset: ${ASSET_NAME}"
if [[ "${EXECUTE}" -eq 1 ]]; then
  echo "[apk-release] EXECUTE enabled; the GitHub Release will be created."
else
  echo "[apk-release] DRY RUN; add --execute to download the APK and create the release."
fi

run_cmd curl -fsSL -o "${STAGED_APK}" "${APK_URL}"

release_args=(gh release create "${TAG}" "${STAGED_APK}" --repo "${GITHUB_REPO}" --target "${TARGET}" --title "${TITLE}" --notes "${NOTES}")
if [[ "${VARIANT}" == "preview" ]]; then
  release_args+=(--prerelease)
fi
run_cmd "${KEYS_RUN_BIN}" GH_TOKEN=GITHUB_TOKEN_DEEEED -- "${release_args[@]}"
