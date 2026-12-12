#!/usr/bin/env bash
# Start command-center dev servers using per-worktree port config.
# Reads checkout ports, selected-home provider settings and a separate node credential.

set -euo pipefail

DEV_FRAMEWORK_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FARMSLOT_ROOT="${FARMSLOT_SLOT_REPO:-$DEV_FRAMEWORK_ROOT}"
PORT_ENV_FILE="$FARMSLOT_ROOT/.env.ports"

load_simple_env_file() {
  local file="$1"
  local keep_existing="${2:-}"
  local providers_only="${3:-}"
  local raw line key value
  while IFS= read -r raw || [ -n "$raw" ]; do
    line="${raw#"${raw%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    if [ -z "$line" ] || [[ "$line" == \#* ]]; then
      continue
    fi
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    if [[ "$line" != *=* ]]; then
      continue
    fi
    key="${line%%=*}"
    value="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    if [[ ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      continue
    fi
    if [ "${#value}" -ge 2 ] && { [ "${value:0:1}" = '"' ] || [ "${value:0:1}" = "'" ]; } && [ "${value: -1}" = "${value:0:1}" ]; then
      value="${value:1:${#value}-2}"
    fi
    if [ -n "$providers_only" ]; then
      case "$key" in
        TYPESAFE_API_KEY|FARMSLOT_ASSESSMENT_*) ;;
        *) echo "[dev] ERROR: unsupported provider setting: $key" >&2; exit 1 ;;
      esac
    fi
    if [ -n "$keep_existing" ] && [ -n "${!key+x}" ]; then
      continue
    fi
    export "$key=$value"
  done < "$file"
}

# Load port overrides. Caller-set GATEWAY_PORT/VITE_PORT (sandbox prepare) win over file values.
_gateway_override="${GATEWAY_PORT:-}"
_vite_override="${VITE_PORT:-}"
_sandbox_home_override="${FARMSLOT_SANDBOX_HOME:-}"
_sandbox_guard_override="${FARMSLOT_SANDBOX_HOME_GUARD:-}"
_sandbox_owner_override="${FARMSLOT_SANDBOX_NATIVE_OWNER:-}"
# Stack ports select an independent auth and bind scope. Clear inherited
# credentials, auth mode and bind host before this checkout loads its files.
source "$DEV_FRAMEWORK_ROOT/scripts/lib/stack-credentials.sh"
clear_inherited_gateway_credentials

if [ -f "$PORT_ENV_FILE" ]; then
  load_simple_env_file "$PORT_ENV_FILE"
  echo "[dev] Loaded ports from $PORT_ENV_FILE"
fi
if [ -n "$_gateway_override" ]; then export GATEWAY_PORT="$_gateway_override"; fi
if [ -n "$_vite_override" ]; then export VITE_PORT="$_vite_override"; fi

# Load the checkout's .env last, non-overriding (shell and the files above win) —
# the same order the CLI's loadCheckoutEnv uses (.env.ports, then .env). The gateway
# resolves execution-template source roots (CONSENSYS_RECIPE_COOK_ROOT,
# PERPS_RECIPE_LIBRARY_ROOT, …) from its own process env, so the dev stack must see
# the checkout .env exactly like `yarn farmslot` already does.
CHECKOUT_ENV_FILE="$FARMSLOT_ROOT/.env"
if [ -f "$CHECKOUT_ENV_FILE" ]; then
  load_simple_env_file "$CHECKOUT_ENV_FILE" keep-existing
  echo "[dev] Loaded checkout env from $CHECKOUT_ENV_FILE"
fi

# Sandbox wrappers select a private home for gateway, node and child clients.
# Checkout files may name the operator home; they cannot override that scope.
if [ -n "$_sandbox_home_override" ]; then
  export FARMSLOT_SANDBOX_HOME="$_sandbox_home_override"
  export FARMSLOT_SANDBOX_HOME_GUARD="$_sandbox_guard_override"
fi
pin_sandbox_home
# An authenticated sandbox owns its native sessions and state; checkout files name the solo
# owner and can name the operator's stores.
if [ -n "$_sandbox_owner_override" ]; then
  export FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="$_sandbox_owner_override"
  unset FARMSLOT_NODE_NATIVE_OWNER_PRINCIPAL_ID
  isolate_sandbox_state
fi
# Retired gateway env credentials must not reach co-launched clients even when
# an old checkout file still contains them. Gateway identity is store-owned.
unset FARMSLOT_NODE_TOKEN FARMSLOT_GATEWAY_TOKEN FARMSLOT_GATEWAY_PASSWORD FARMSLOT_GATEWAY_AUTH_MODE

# Providers belong to this gateway home and cannot set identity or shell policy.
# Match the machine-home contract without requiring installed workspace packages.
DEV_HOME="${FARMSLOT_HOME:-}"
DEV_HOME="${DEV_HOME#"${DEV_HOME%%[![:space:]]*}"}"
DEV_HOME="${DEV_HOME%"${DEV_HOME##*[![:space:]]}"}"
DEV_HOME="${DEV_HOME:-$HOME/.farmslot}"
case "$DEV_HOME" in
  '~') DEV_HOME="$HOME" ;;
  '~/'*) DEV_HOME="$HOME/${DEV_HOME#'~/'}" ;;
esac
PROVIDER_ENV_FILE="$DEV_HOME/providers.env"
NODE_TOKEN_FILE="$DEV_HOME/node.secret"
if [ -z "${FARMSLOT_SANDBOX_HOME:-}" ] && [ "$DEV_HOME" = "$HOME/.farmslot-dev" ]; then
  NODE_TOKEN_FILE="$HOME/.farmslot-automation/${MACHINE_NAME:-$(hostname -s)}-node-automation.secret"
fi
for private_file in "$PROVIDER_ENV_FILE" "$NODE_TOKEN_FILE"; do
  if [ -f "$private_file" ]; then
    private_mode="$(node -e 'process.stdout.write((require("node:fs").statSync(process.argv[1]).mode & 0o777).toString(8))' "$private_file")"
    if [ "$private_mode" != 600 ]; then
      echo "[dev] ERROR: private startup file must have mode 0600: $private_file" >&2
      exit 1
    fi
  fi
done
if [ -f "$PROVIDER_ENV_FILE" ]; then
  load_simple_env_file "$PROVIDER_ENV_FILE" '' providers-only
fi
if [ -f "$NODE_TOKEN_FILE" ]; then
  FARMSLOT_NODE_TOKEN="$(cat "$NODE_TOKEN_FILE")"
  if [[ -z "$FARMSLOT_NODE_TOKEN" || "$FARMSLOT_NODE_TOKEN" =~ [[:space:]] ]]; then
    echo "[dev] ERROR: node credential must be one nonempty token: $NODE_TOKEN_FILE" >&2
    exit 1
  fi
  export FARMSLOT_NODE_TOKEN
fi

if [[ ! "${GATEWAY_PORT:-}" =~ ^[0-9]+$ || ! "${VITE_PORT:-}" =~ ^[0-9]+$ ]]; then
  echo "[dev] ERROR: GATEWAY_PORT and VITE_PORT must come from .env.ports or explicit environment values." >&2
  exit 1
fi
export GATEWAY_PORT VITE_PORT
# The dev stack co-launches the local node agent (yarn dev runs it via
# concurrently); point it at this stack's gateway so the machine is not
# NODE DEGRADED (no device feed / file-watch / metrics). MACHINE_NAME
# defaults to the hostname inside the node service. Always derived from
# GATEWAY_PORT — an inherited GATEWAY_URL (e.g. sandbox dev.sh spawned by
# the operator gateway) must not leak the parent stack's address in.
export GATEWAY_URL="ws://127.0.0.1:$GATEWAY_PORT"

require_gateway_port_free() {
  # Fail hard if another gateway already owns the configured port (e.g. a
  # `farmslot up` prod stack): the gateway would fail to bind and the
  # co-launched node would register onto the OTHER gateway under this
  # machine's identity, flapping its node registration.
  if (exec 3<>"/dev/tcp/127.0.0.1/$GATEWAY_PORT") 2>/dev/null; then
    echo "[dev] ERROR: port $GATEWAY_PORT is already in use — another gateway (farmslot up?) owns it." >&2
    echo "[dev] Stop it, or set GATEWAY_PORT / .env.ports to a free port." >&2
    exit 1
  fi
}

require_gateway_port_free
# Refresh stale workspace library dist/ packages incrementally (atomic swap,
# no-op when dist/.build-hash matches) before probing @farmslot/credential-store
# or starting the co-launched gateway, UI, and node processes. Services
# (@farmslot/gateway, @farmslot/node) execute from source via tsx and are not
# compiled here so dev/sandbox boot stays fast and works on older refs.
if [ "${FARMSLOT_SKIP_DIST_BUILD:-0}" != "1" ]; then
  dev_dist_helper=""
  if [ -f "$FARMSLOT_ROOT/scripts/refresh-dev-dist.mjs" ]; then
    dev_dist_helper="$FARMSLOT_ROOT/scripts/refresh-dev-dist.mjs"
  elif [ -f "$DEV_FRAMEWORK_ROOT/scripts/refresh-dev-dist.mjs" ]; then
    dev_dist_helper="$DEV_FRAMEWORK_ROOT/scripts/refresh-dev-dist.mjs"
  fi
  if [ -n "$dev_dist_helper" ]; then
    node "$dev_dist_helper" "$FARMSLOT_ROOT"
  fi
fi
# A sandbox runs unreviewed code: activating its store must not put it on the LAN.
if [ -z "${GATEWAY_HOST:-}" ] && [ -n "${FARMSLOT_SANDBOX_HOME:-}" ]; then
  export GATEWAY_HOST=127.0.0.1
elif [ -z "${GATEWAY_HOST:-}" ]; then
  dev_cred_entry="@farmslot/credential-store"
  if [ -f "$FARMSLOT_ROOT/packages/credential-store/src/index.ts" ] && [ ! -f "$FARMSLOT_ROOT/packages/credential-store/dist/index.js" ]; then
    dev_cred_entry="./packages/credential-store/src/index.ts"
  fi
  dev_activated="$(cd "$FARMSLOT_ROOT" && DEV_CRED_ENTRY="$dev_cred_entry" node --import tsx --input-type=module -e 'const { CredentialStoreRuntime } = await import(process.env.DEV_CRED_ENTRY); process.stdout.write(new CredentialStoreRuntime().isActivated() ? "yes" : "no")')"
  if [ "$dev_activated" = yes ]; then
    export GATEWAY_HOST=0.0.0.0
  else
    export GATEWAY_HOST=127.0.0.1
  fi
fi
# Dev sessions keep the committed demo pool visible (the documented fastest
# path); installed gateways hide it unless the operator opts in.
export FARMSLOT_DEMO_POOL="${FARMSLOT_DEMO_POOL:-1}"
# The gateway admits FARMSLOT_UI_ALLOWED_HOSTS page origins only for this dev stack.
# farmslot up does not come through here, so an installed gateway keeps refusing them.
export FARMSLOT_DEV_UI_ORIGINS=1

echo "[dev] Gateway: http://localhost:$GATEWAY_PORT (bind: $GATEWAY_HOST)"
echo "[dev] UI:      http://localhost:$VITE_PORT"
echo "[dev] Node:    $GATEWAY_URL (machine: $(hostname -s))"
if [ "$GATEWAY_HOST" = "127.0.0.1" ] || [ "$GATEWAY_HOST" = "localhost" ]; then
  echo "[dev] WARN: gateway is loopback-only — Companion LAN QR pairing needs GATEWAY_HOST=0.0.0.0 in this checkout's .env.ports"
fi
echo "[dev] Gateway auth: credential store, solo mode only before activation on loopback"

# Recheck GATEWAY_PORT right before exec'ing the dev stack in case another
# gateway claimed the port while stale workspace packages were rebuilding.
require_gateway_port_free

cd "$FARMSLOT_ROOT/apps/command-center"
exec yarn dev
