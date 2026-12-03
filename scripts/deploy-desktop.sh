#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

PROFILE="dev"
INSTALL_DIR="${HOME}/Applications"
ARCH=""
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
  --arch <arm64|x64>         Target macOS architecture (default: host architecture)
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
    --arch)
      [[ $# -ge 2 ]] || { echo "Missing value for --arch" >&2; exit 2; }
      ARCH="$2"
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

if [[ "${INSTALL_DIR}" != /* ]]; then
  INSTALL_DIR="${PWD}/${INSTALL_DIR}"
fi
if [[ "${INSTALL_DIR}" != "/" ]]; then
  INSTALL_DIR="${INSTALL_DIR%/}"
fi
if [[ -d "${INSTALL_DIR}" ]]; then
  INSTALL_DIR="$(cd "${INSTALL_DIR}" && pwd)"
fi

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

if [[ -z "${ARCH}" ]]; then
  case "$(uname -m)" in
    arm64|aarch64)
      ARCH="arm64"
      ;;
    x86_64)
      ARCH="x64"
      ;;
    *)
      echo "Unsupported host architecture: $(uname -m). Specify --arch arm64 or --arch x64." >&2
      exit 2
      ;;
  esac
fi

case "${ARCH}" in
  arm64)
    ARCH_FLAG="--arm64"
    ARCH_OUT_DIR="mac-arm64"
    ;;
  x64)
    ARCH_FLAG="--x64"
    ARCH_OUT_DIR="mac"
    ;;
  *)
    echo "Invalid --arch '${ARCH}'. Expected: arm64 or x64." >&2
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

built_app_path_for_profile() {
  local release_dir="$1"
  local app_name="$2"
  echo "${release_dir}/${ARCH_OUT_DIR}/${app_name}"
}

read_installed_build_info() {
  local app_path="$1"
  local build_info="${app_path}/Contents/Resources/build-info.json"
  if [[ ! -f "${build_info}" ]]; then
    return 1
  fi
  local meta sha dirty arch
  if ! meta="$(
    node -e '
      const fs = require("node:fs");
      try {
        const info = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const sha = typeof info.commitSha === "string" ? info.commitSha : "";
        const dirty = info.dirty === true ? "1" : "0";
        const arch = typeof info.arch === "string" ? info.arch : "";
        process.stdout.write(`${sha} ${dirty} ${arch}\n`);
      } catch {
        process.exit(1);
      }
    ' "${build_info}"
  )"; then
    return 1
  fi
  read -r sha dirty arch <<<"${meta}"
  # Prefer Mach-O executable arch via lipo as source of truth when the binary is present.
  if [[ -d "${app_path}/Contents/MacOS" ]] && command -v lipo >/dev/null 2>&1; then
    local bin lipo_archs
    bin="$(find "${app_path}/Contents/MacOS" -maxdepth 1 -type f -perm -111 | head -n 1 || true)"
    if [[ -n "${bin}" ]]; then
      lipo_archs="$(lipo -archs "${bin}" 2>/dev/null || true)"
      if [[ "${lipo_archs}" == *"arm64"* && "${lipo_archs}" != *"x86_64"* ]]; then
        arch="arm64"
      elif [[ "${lipo_archs}" == *"x86_64"* && "${lipo_archs}" != *"arm64"* ]]; then
        arch="x64"
      elif [[ "${lipo_archs}" == *"arm64"* && "${lipo_archs}" == *"x86_64"* ]]; then
        arch="${ARCH}"
      fi
    fi
  fi
  printf '%s %s %s\n' "${sha}" "${dirty}" "${arch}"
}

should_skip_profile() {
  local app_path="$1"
  if [[ "${SKIP_IF_UNCHANGED}" -ne 1 ]]; then
    return 1
  fi
  if [[ "${GIT_DIRTY}" -ne 0 || "${HEAD_SHA}" == "unknown" ]]; then
    return 1
  fi
  local installed_meta installed_sha installed_dirty installed_arch
  if ! installed_meta="$(read_installed_build_info "${app_path}")"; then
    return 1
  fi
  read -r installed_sha installed_dirty installed_arch <<<"${installed_meta}"
  if [[ "${installed_dirty}" == "0" && "${installed_sha}" == "${HEAD_SHA}" && "${installed_arch}" == "${ARCH}" ]]; then
    return 0
  fi
  return 1
}

find_running_app_pids() {
  local app_path="${1%/}"
  if [[ "${app_path}" != /* ]]; then
    app_path="${PWD}/${app_path}"
  fi
  local logical_path="${app_path}"
  local physical_path="${app_path}"
  if [[ -d "${app_path}" ]]; then
    logical_path="$(cd "${app_path}" && pwd -L)"
    physical_path="$(cd "${app_path}" && pwd -P)"
  fi
  local logical_prefix="${logical_path}/Contents/MacOS/"
  local physical_prefix="${physical_path}/Contents/MacOS/"
  local mac_alias_prefix=""
  if [[ "${physical_prefix}" == /private/* ]]; then
    mac_alias_prefix="${physical_prefix#/private}"
  fi
  local ps_locale="C.UTF-8"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    ps_locale="UTF-8"
  fi
  env -u LC_ALL LC_CTYPE="${ps_locale}" ps -eww -o pid=,args= 2>/dev/null | LC_ALL=C awk \
    -v p1="${logical_prefix}" \
    -v p2="${physical_prefix}" \
    -v p3="${mac_alias_prefix}" \
    -v self="$$" '
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (pid != self && (substr($0, 1, length(p1)) == p1 || substr($0, 1, length(p2)) == p2 || (p3 != "" && substr($0, 1, length(p3)) == p3))) {
        print pid
      }
    }
  ' || true
}

stop_running_app() {
  local app_path="${1%/}"
  local pids
  pids="$(find_running_app_pids "${app_path}")"
  if [[ -z "${pids}" ]]; then
    return 0
  fi
  echo "Stopping running app (${app_path})..."
  while IFS= read -r pid; do
    [[ -n "${pid}" ]] && kill -TERM "${pid}" 2>/dev/null || true
  done <<< "${pids}"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [[ -z "$(find_running_app_pids "${app_path}")" ]]; then
      return 0
    fi
    sleep 0.5
  done
  pids="$(find_running_app_pids "${app_path}")"
  if [[ -n "${pids}" ]]; then
    while IFS= read -r pid; do
      [[ -n "${pid}" ]] && kill -KILL "${pid}" 2>/dev/null || true
    done <<< "${pids}"
    sleep 0.2
  fi
}

macos_atomic_swap() {
  local source_dir="$1"
  local target_dir="$2"
  python3 - "$source_dir" "$target_dir" <<'PY'
import ctypes, sys

libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
RENAME_SWAP = 0x00000002
rc = libc.renamex_np(sys.argv[1].encode(), sys.argv[2].encode(), ctypes.c_uint(RENAME_SWAP))
if rc != 0:
    sys.exit(ctypes.get_errno() or 1)
PY
}

atomic_install_app() {
  local source_app="$1"
  local target_app="$2"
  local target_dir
  target_dir="$(dirname "${target_app}")"
  local base_name
  base_name="$(basename "${target_app}")"
  local staging="${target_dir}/.${base_name}.staging.$$"
  local prev="${target_dir}/.${base_name}.prev"

  mkdir -p "${target_dir}"
  rm -rf "${staging}"

  # Recover if a previous non-atomic replacement was interrupted between moves.
  if [[ ! -e "${target_app}" && -e "${prev}" ]]; then
    mv "${prev}" "${target_app}"
  fi

  if command -v ditto >/dev/null 2>&1; then
    ditto "${source_app}" "${staging}"
  else
    cp -R "${source_app}" "${staging}"
  fi

  if [[ ! -e "${target_app}" ]]; then
    mv "${staging}" "${target_app}"
    rm -rf "${prev}"
    return 0
  fi

  # Prefer kernel-atomic RENAME_SWAP on macOS so target_app never disappears mid-swap.
  if [[ "$(uname -s)" == "Darwin" ]] && command -v python3 >/dev/null 2>&1; then
    if macos_atomic_swap "${staging}" "${target_app}"; then
      # staging now holds the previous installed bundle; remove it cleanly.
      rm -rf "${staging}" "${prev}"
      return 0
    fi
  fi

  # Fallback: deterministic recoverable .prev backup path.
  rm -rf "${prev}"
  mv "${target_app}" "${prev}"
  if ! mv "${staging}" "${target_app}"; then
    if [[ -e "${prev}" ]]; then
      mv "${prev}" "${target_app}" || true
    fi
    rm -rf "${staging}"
    echo "Failed to move staged bundle into ${target_app}" >&2
    exit 1
  fi
  rm -rf "${prev}"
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
  echo "DRY-RUN: repo=${REPO_ROOT} head=${HEAD_SHA:0:7} dirty=${GIT_DIRTY} arch=${ARCH}"
  echo "DRY-RUN: would run: yarn --cwd apps/command-center-desktop build"
  for prof in "${PROFILES_TO_BUILD[@]}"; do
    app_name="$(app_name_for_profile "${prof}")"
    release_dir="$(release_dir_for_profile "${prof}")"
    built_app="$(built_app_path_for_profile "${release_dir}" "${app_name}")"
    target_app="${INSTALL_DIR}/${app_name}"
    if [[ "${prof}" == "dev" ]]; then
      echo "DRY-RUN: [${prof}] would package with build/development.cjs (${ARCH_FLAG} --dir -> ${built_app})"
    else
      echo "DRY-RUN: [${prof}] would package with default production config (${ARCH_FLAG} --dir -> ${built_app})"
    fi
    if [[ "${RELAUNCH}" -eq 1 ]]; then
      echo "DRY-RUN: [${prof}] would stop running ${target_app}"
    fi
    echo "DRY-RUN: [${prof}] would atomically install ${built_app} -> ${target_app}"
    if [[ "${RELAUNCH}" -eq 1 ]]; then
      echo "DRY-RUN: [${prof}] would relaunch ${target_app}"
    fi
  done
  exit 0
fi

echo "Building Farmslot Desktop UI & metadata (HEAD ${HEAD_SHA:0:7}, arch ${ARCH})..."
FARMSLOT_DESKTOP_ARCH="${ARCH}" yarn --cwd "${DESKTOP_DIR}" build

for prof in "${PROFILES_TO_BUILD[@]}"; do
  app_name="$(app_name_for_profile "${prof}")"
  release_dir="$(release_dir_for_profile "${prof}")"
  built_app="$(built_app_path_for_profile "${release_dir}" "${app_name}")"
  target_app="${INSTALL_DIR}/${app_name}"

  echo "Packaging [${prof}] (${app_name}, ${ARCH})..."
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

  if [[ ! -d "${built_app}" ]]; then
    echo "Could not locate built ${ARCH} bundle at ${built_app}" >&2
    exit 1
  fi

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
