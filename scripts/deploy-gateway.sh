#!/usr/bin/env bash
# Deploy this checkout's gateway, node and Command Center UI: `farmslot gateway deploy` from the
# checkout's own CLI. Takes the same options (--instance, --drain, --force, --restart, --skip-ui).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$REPO_ROOT/packages/cli/bin/farmslot.mjs" gateway deploy "$@"
