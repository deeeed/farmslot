#!/usr/bin/env bash
# scripts/lib/capture-helper.sh resolution precedence tests:
# CAPTURE_HELPER_PATH > SITEED_CAPTURE_HELPER_BIN > packages/capture-helper/native/capture-helper
# > node_modules/@farmslot/capture-helper > /Applications/Farmslot.app > ~/Applications/Farmslot.app
# > global npm (@farmslot, then legacy @siteed) > PATH.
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
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "PATH fallback" "$actual" "$PATH_HELPER"

# 2. Legacy @siteed/capture-helper in npm root -g beats PATH
LEGACY_NPM_ROOT="$NPM_GLOBAL_ROOT/@siteed/capture-helper/native/capture-helper"
make_exec "$LEGACY_NPM_ROOT"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "legacy @siteed npm-root beats PATH" "$actual" "$LEGACY_NPM_ROOT"

# 2b. Legacy @siteed/capture-helper still resolves even when FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE=@farmslot/capture-helper
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
    FARMSLOT_CAPTURE_HELPER_NPM_PACKAGE="@farmslot/capture-helper" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "legacy @siteed fallback preserved with @farmslot npm pkg" "$actual" "$LEGACY_NPM_ROOT"

# 3. Legacy @siteed/capture-helper in HOME/.npm-global beats npm root -g
LEGACY_HOME_GLOBAL="$FAKE_HOME/.npm-global/lib/node_modules/@siteed/capture-helper/native/capture-helper"
make_exec "$LEGACY_HOME_GLOBAL"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "legacy @siteed HOME/.npm-global beats npm-root" "$actual" "$LEGACY_HOME_GLOBAL"

# 4. Repo node_modules/@farmslot/capture-helper beats legacy @siteed fallbacks
REPO_SCOPED="$FAKE_REPO/node_modules/@farmslot/capture-helper/native/capture-helper"
make_exec "$REPO_SCOPED"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "node_modules/@farmslot/capture-helper beats legacy @siteed" "$actual" "$REPO_SCOPED"

# 5. Monorepo packages/capture-helper/native/capture-helper beats node_modules/@farmslot/capture-helper
MONOREPO_BIN="$FAKE_REPO/packages/capture-helper/native/capture-helper"
make_exec "$MONOREPO_BIN"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "monorepo packages/capture-helper beats node_modules" "$actual" "$MONOREPO_BIN"

# 6. SITEED_CAPTURE_HELPER_BIN beats monorepo binary
ENV_LEGACY="$WORK/env-legacy-capture-helper"
make_exec "$ENV_LEGACY"
actual="$(
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$FAKE_HOME" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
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
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$FAKE_REPO" FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="" \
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

# 10. App bundle ranks after overrides and the checkout, before npm and PATH, as in Node's
# capture-helper-path.ts. Removing +x from each winner must hand over to the next one.
APP_ROOT="$WORK/app-bundle"
IN_APP="Farmslot.app/Contents/Helpers/capture-helper"
RANKED=(
  "$APP_ROOT/override-capture-helper"
  "$APP_ROOT/siteed-capture-helper"
  "$APP_ROOT/repo/packages/capture-helper/native/capture-helper"
  "$APP_ROOT/repo/node_modules/@farmslot/capture-helper/native/capture-helper"
  "$APP_ROOT/system/$IN_APP"
  "$APP_ROOT/home/Applications/$IN_APP"
  "$APP_ROOT/home/.npm-global/lib/node_modules/@farmslot/capture-helper/native/capture-helper"
  "$LEGACY_NPM_ROOT"
  "$PATH_HELPER"
)
for helper in "${RANKED[@]}"; do make_exec "$helper"; done
resolve_ranked() {
  env -i PATH="$FAKE_PATH_BIN:$STUB_BIN:/usr/bin:/bin" HOME="$APP_ROOT/home" \
    CAPTURE_HELPER_PATH="${RANKED[0]}" \
    SITEED_CAPTURE_HELPER_BIN="${RANKED[1]}" \
    FARMSLOT_CAPTURE_HELPER_REPO_ROOT="$APP_ROOT/repo" \
    FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR="$1" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
}
for helper in "${RANKED[@]}"; do
  assert_eq "app-bundle precedence" "$(resolve_ranked "$APP_ROOT/system")" "$helper"
  chmod -x "$helper"
done

# 11. An empty applications directory skips the system bundle, not the per-user one.
chmod +x "${RANKED[4]}" "${RANKED[5]}"
assert_eq "empty applications dir" "$(resolve_ranked "")" "${RANKED[5]}"

# 12. Unset, the system directory is /Applications. Compared only, so no app needs installing.
SYSTEM_HELPER="/Applications/$IN_APP"
expected="${RANKED[5]}"
{ [ ! -f "$SYSTEM_HELPER" ] || [ ! -x "$SYSTEM_HELPER" ]; } || expected="$SYSTEM_HELPER"
actual="$(
  env -i PATH="$STUB_BIN:/usr/bin:/bin" HOME="$APP_ROOT/home" \
    bash -c ". '$HELPER_LIB' && resolve_capture_helper_bin"
)"
assert_eq "default applications dir" "$actual" "$expected"
grep -qF 'FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR-/Applications}' "$HELPER_LIB" ||
  fail "system applications directory must default to /Applications"

# 13. An executable directory is not a helper: resolution falls through to the next candidate.
rm "${RANKED[4]}"
mkdir "${RANKED[4]}"
assert_eq "directory in app bundle" "$(resolve_ranked "$APP_ROOT/system")" "${RANKED[5]}"

echo "[capture-helper-resolve] PASS"
