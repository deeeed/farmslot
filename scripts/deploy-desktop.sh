#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

PROFILE="dev"
INSTALL_DIR="${HOME}/Applications"
SKIP_IF_UNCHANGED=0
RELAUNCH=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: scripts/deploy-desktop.sh [options]

Build and install Farmslot Desktop (.app) bundles on macOS.

Options:
  --profile <dev|prod|both>  Profile to build and install (default: dev)
  --install-dir <dir>        Destination Applications directory (default: ~/Applications)
  --skip-if-unchanged        Skip rebuild/install when clean HEAD matches installed build-info.json
  --relaunch                 Gracefully stop running app, atomically swap bundle, and relaunch
  --dry-run                  Print planned actions without building or modifying files
  --repo-root <dir>          Override repository root (default: parent of scripts/)
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      [[ $# -ge 2 ]] || { echo "Missing value for --profile" >&2; exit 2; }
      PROFILE="$2"
      shift 2
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || { echo "Missing value for --install-dir" >&2; exit 2; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --repo-root)
      [[ $# -ge 2 ]] || { echo "Missing value for --repo-root" >&2; exit 2; }
      REPO_ROOT="$2"
      shift 2
      ;;
    --skip-if-unchanged)
      SKIP_IF_UNCHANGED=1
      shift
      ;;
    --relaunch)
      RELAUNCH=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "${PROFILE}" in
  dev)
    PROFILES=(dev)
    ;;
  prod)
    PROFILES=(prod)
    ;;
  both)
    PROFILES=(dev prod)
    ;;
  *)
    echo "Invalid --profile '${PROFILE}'. Expected: dev, prod, or both." >&2
    exit 2
    ;;
esac

DESKTOP_DIR="${REPO_ROOT}/apps/command-center-desktop"
HEAD_SHA="$(git -C "${REPO_ROOT}" rev-parse HEAD 2>/dev/null || echo unknown)"
GIT_DIRTY=0
if [[ -n "$(git -C "${REPO_ROOT}" status --porcelain 2>/dev/null || true)" ]]; then
  GIT_DIRTY=1
fi

app_name_for_profile() {
  if [[ "$1" == "dev" ]]; then
    echo "Farmslot Dev.app"
  else
    echo "Farmslot.app"
  fi
}

release_dir_for_profile() {
  if [[ "$1" == "dev" ]]; then
    echo "${DESKTOP_DIR}/release-dev"
  else
    echo "${DESKTOP_DIR}/release"
  fi
}

read_installed_build_info() {
  local app_path="$1"
  local build_info="${app_path}/Contents/Resources/build-info.json"
  if [[ ! -f "${build_info}" ]]; then
    return 1
  fi
  node -e '
    const fs = require("node:fs");
    try {
      const info = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const sha = typeof info.commitSha === "string" ? info.commitSha : "";
      const dirty = info.dirty === true ? "1" : "0";
      process.stdout.write(`${sha} ${dirty}\n`);
    } catch {
      process.exit(1);
    }
  ' "${build_info}"
}

should_skip_profile() {
  local app_path="$1"
  if [[ "${SKIP_IF_UNCHANGED}" -ne 1 ]]; then
    return 1
  fi
  if [[ "${GIT_DIRTY}" -ne 0 || "${HEAD_SHA}" == "unknown" ]]; then
    return 1
  fi
  local installed_meta installed_sha installed_dirty
  if ! installed_meta="$(read_installed_build_info "${app_path}")"; then
    return 1
  fi
  read -r installed_sha installed_dirty <<<"${installed_meta}"
  if [[ "${installed_dirty}" == "0" && "${installed_sha}" == "${HEAD_SHA}" ]]; then
    return 0
  fi
  return 1
}

stop_running_app() {
  local app_path="$1"
  local binary_prefix="${app_path}/Contents/MacOS/"
  local pids
  pids="$(pgrep -f "${binary_prefix}" 2>/dev/null || true)"
  if [[ -z "${pids}" ]]; then
    return 0
  fi
  echo "Stopping running app (${app_path})..."
  kill -TERM ${pids} 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if ! pgrep -f "${binary_prefix}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  pids="$(pgrep -f "${binary_prefix}" 2>/dev/null || true)"
  if [[ -n "${pids}" ]]; then
    kill -KILL ${pids} 2>/dev/null || true
    sleep 0.2
  fi
}

find_built_app() {
  local release_dir="$1"
  local app_name="$2"
  for arch_dir in mac-arm64 mac-universal mac; do
    if [[ -d "${release_dir}/${arch_dir}/${app_name}" ]]; then
      echo "${release_dir}/${arch_dir}/${app_name}"
      return 0
    fi
  done
  return 1
}

atomic_install_app() {
  local source_app="$1"
  local target_app="$2"
  local target_dir
  target_dir="$(dirname "${target_app}")"
  local base_name
  base_name="$(basename "${target_app}")"
  local staging="${target_dir}/.${base_name}.staging.$$"
  local backup="${target_dir}/.${base_name}.backup.$$"

  mkdir -p "${target_dir}"
  rm -rf "${staging}" "${backup}"

  if command -v ditto >/dev/null 2>&1; then
    ditto "${source_app}" "${staging}"
  else
    cp -R "${source_app}" "${staging}"
  fi

  local had_existing=0
  if [[ -e "${target_app}" ]]; then
    mv "${target_app}" "${backup}"
    had_existing=1
  fi

  if ! mv "${staging}" "${target_app}"; then
    if [[ "${had_existing}" -eq 1 && -e "${backup}" ]]; then
      mv "${backup}" "${target_app}" || true
    fi
    rm -rf "${staging}"
    echo "Failed to move staged bundle into ${target_app}" >&2
    exit 1
  fi

  rm -rf "${backup}"
}

PROFILES_TO_BUILD=()
for prof in "${PROFILES[@]}"; do
  app_name="$(app_name_for_profile "${prof}")"
  target_app="${INSTALL_DIR}/${app_name}"
  if should_skip_profile "${target_app}"; then
    echo "SKIP [${prof}]: ${target_app} already matches clean HEAD (${HEAD_SHA:0:7})."
  else
    PROFILES_TO_BUILD+=("${prof}")
  fi
done

if [[ "${#PROFILES_TO_BUILD[@]}" -eq 0 ]]; then
  echo "All requested desktop profiles are up to date."
  exit 0
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "DRY-RUN: repo=${REPO_ROOT} head=${HEAD_SHA:0:7} dirty=${GIT_DIRTY}"
  echo "DRY-RUN: would run: yarn --cwd apps/command-center-desktop build"
  for prof in "${PROFILES_TO_BUILD[@]}"; do
    app_name="$(app_name_for_profile "${prof}")"
    target_app="${INSTALL_DIR}/${app_name}"
    if [[ "${prof}" == "dev" ]]; then
      echo "DRY-RUN: [${prof}] would package with build/development.cjs (--dir)"
    else
      echo "DRY-RUN: [${prof}] would package with default production config (--dir)"
    fi
    if [[ "${RELAUNCH}" -eq 1 ]]; then
      echo "DRY-RUN: [${prof}] would stop running ${target_app}"
    fi
    echo "DRY-RUN: [${prof}] would atomically install to ${target_app}"
    if [[ "${RELAUNCH}" -eq 1 ]]; then
      echo "DRY-RUN: [${prof}] would relaunch ${target_app}"
    fi
  done
  exit 0
fi

echo "Building Farmslot Desktop UI & metadata (HEAD ${HEAD_SHA:0:7})..."
yarn --cwd "${DESKTOP_DIR}" build

ARCH_FLAG="--arm64"
if [[ "$(uname -m)" == "x86_64" ]]; then
  ARCH_FLAG="--x64"
fi

for prof in "${PROFILES_TO_BUILD[@]}"; do
  app_name="$(app_name_for_profile "${prof}")"
  release_dir="$(release_dir_for_profile "${prof}")"
  target_app="${INSTALL_DIR}/${app_name}"

  echo "Packaging [${prof}] (${app_name})..."
  if [[ "${prof}" == "dev" ]]; then
    (
      cd "${DESKTOP_DIR}"
      CSC_IDENTITY_AUTO_DISCOVERY=false yarn electron-builder --config build/development.cjs --mac "${ARCH_FLAG}" --dir --config.mac.identity=null
    )
  else
    (
      cd "${DESKTOP_DIR}"
      CSC_IDENTITY_AUTO_DISCOVERY=false yarn electron-builder --mac "${ARCH_FLAG}" --dir --config.mac.identity=null
    )
  fi

  built_app="$(find_built_app "${release_dir}" "${app_name}")" || {
    echo "Could not locate built bundle ${app_name} under ${release_dir}" >&2
    exit 1
  }

  if [[ "${RELAUNCH}" -eq 1 ]]; then
    stop_running_app "${target_app}"
  fi

  echo "Installing [${prof}] -> ${target_app}..."
  atomic_install_app "${built_app}" "${target_app}"

  if [[ "${RELAUNCH}" -eq 1 ]]; then
    echo "Relaunching ${target_app}..."
    open -a "${target_app}"
  fi
done

echo "Done."
