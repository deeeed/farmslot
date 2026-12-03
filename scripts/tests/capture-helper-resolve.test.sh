#!/usr/bin/env bash
# scripts/lib/capture-helper.sh resolution precedence tests:
# CAPTURE_HELPER_PATH > SITEED_CAPTURE_HELPER_BIN > packages/capture-helper/native/capture-helper
# > node_modules/@farmslot/capture-helper > legacy @siteed/capture-helper > PATH.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HELPER_LIB="$REPO_ROOT/scripts/lib/capture-helper.sh"

fail() {
  echo "[capture-helper-resolve] FAIL: $1" >&2
  exit 1
}

assert_eq() {
  local label="$1" actual="$2" expected="$3"
  [ "$actual" = "$expected" ] || fail "${label}: got '${actual}', expected '${expected}'"
}

make_exec() {
  mkdir -p "$(dirname "$1")"
  printf '#!/bin/sh\necho ok\n' >"$1"
  chmod +x "$1"
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/farmslot-capture-helper-resolve-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Minimal PATH containing only a stub `npm` (no real global capture-helper leakage)
STUB_BIN="$WORK/stub-bin"
NPM_GLOBAL_ROOT="$WORK/npm-global-root"
mkdir -p "$STUB_BIN" "$NPM_GLOBAL_ROOT"
cat >"$STUB_BIN/npm" <<EOF
#!/bin/sh
echo '$NPM_GLOBAL_ROOT'
EOF
chmod +x "$STUB_BIN/npm"

FAKE_REPO="$WORK/repo"
FAKE_HOME="$WORK/home"
FAKE_PATH_BIN="$WORK/path-bin"
mkdir -p "$FAKE_REPO" "$FAKE_HOME" "$FAKE_PATH_BIN"

run_resolve() {
  (
    # shellcheck disable=SC1090
    . "$HELPER_LIB"
    resolve_capture_helper_bin
  )
}

# 1. Fallback to PATH when nothing else exists
PATH_HELPER="$FAKE_PATH_BIN/capture-helper"
make_exec "$PATH_HELPER"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "PATH fallback" "$actual" "$PATH_HELPER"

# 2. Legacy @siteed/capture-helper in npm root -g beats PATH
LEGACY_NPM_ROOT="$NPM_GLOBAL_ROOT/@siteed/capture-helper/native/capture-helper"
make_exec "$LEGACY_NPM_ROOT"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "legacy @siteed npm-root beats PATH" "$actual" "$LEGACY_NPM_ROOT"

# 2b. Legacy @siteed/capture-helper still resolves even when FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE=@farmslot/capture-helper
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE="@farmslot/capture-helper" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "legacy @siteed fallback preserved with @farmslot npm pkg" "$actual" "$LEGACY_NPM_ROOT"

# 3. Legacy @siteed/capture-helper in HOME/.npm-global beats npm root -g
LEGACY_HOME_GLOBAL="$FAKE_HOME/.npm-global/lib/node_modules/@siteed/capture-helper/native/capture-helper"
make_exec "$LEGACY_HOME_GLOBAL"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "legacy @siteed HOME/.npm-global beats npm-root" "$actual" "$LEGACY_HOME_GLOBAL"

# 4. Repo node_modules/@farmslot/capture-helper beats legacy @siteed fallbacks
REPO_SCOPED="$FAKE_REPO/node_modules/@farmslot/capture-helper/native/capture-helper"
make_exec "$REPO_SCOPED"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "node_modules/@farmslot/capture-helper beats legacy @siteed" "$actual" "$REPO_SCOPED"

# 5. Monorepo packages/capture-helper/native/capture-helper beats node_modules/@farmslot/capture-helper
MONOREPO_BIN="$FAKE_REPO/packages/capture-helper/native/capture-helper"
make_exec "$MONOREPO_BIN"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "monorepo packages/capture-helper beats node_modules" "$actual" "$MONOREPO_BIN"

# 6. SITEED_CAPTURE_HELPER_BIN beats monorepo binary
ENV_LEGACY="$WORK/env-legacy-capture-helper"
make_exec "$ENV_LEGACY"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    SITEED_CAPTURE_HELPER_BIN="$ENV_LEGACY" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "SITEED_CAPTURE_HELPER_BIN beats monorepo" "$actual" "$ENV_LEGACY"

# 7. CAPTURE_HELPER_PATH beats SITEED_CAPTURE_HELPER_BIN and unwraps npm wrapper shim
WRAPPER_PKG="$WORK/wrapped/@farmslot/capture-helper"
make_exec "$WRAPPER_PKG/bin/capture-helper.js"
make_exec "$WRAPPER_PKG/native/capture-helper"
ln -s "$WRAPPER_PKG/bin/capture-helper.js" "$WORK/capture-helper-shim"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" \
    SITEED_CAPTURE_HELPER_BIN="$ENV_LEGACY" \
    CAPTURE_HELPER_PATH="$WORK/capture-helper-shim" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
expected_native="$(cd "$WRAPPER_PKG/native" && pwd -P)/capture-helper"
assert_eq "CAPTURE_HELPER_PATH unwraps wrapper shim" "$actual" "$expected_native"

# 8. install.sh capture_helper_bin propagates CLONE to resolve_capture_helper_bin
mkdir -p "$FAKE_REPO/scripts/lib"
cp "$HELPER_LIB" "$FAKE_REPO/scripts/lib/capture-helper.sh"
INSTALL_FN="$(awk '/^capture_helper_bin\(\)/,/^}/' "$REPO_ROOT/install.sh")"
actual="$(
  env -i PATH="$STUB_BIN:/usr/bin:/bin" HOME="$WORK/empty-home" \
    CLONE="$FAKE_REPO" \
    bash -c "${INSTALL_FN}; capture_helper_bin"
)"
assert_eq "install.sh capture_helper_bin resolves monorepo native binary" "$actual" "$MONOREPO_BIN"

# 9. install.sh defaults FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE to @farmslot/capture-helper
default_npm_expr="$(grep -oE 'FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE:-[^}"]+' "$REPO_ROOT/install.sh" | head -1)"
default_npm_pkg="${default_npm_expr#FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE:-}"
assert_eq "install.sh default npm package" "$default_npm_pkg" "@farmslot/capture-helper"

echo "[capture-helper-resolve] PASS"
