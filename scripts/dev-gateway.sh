#!/usr/bin/env bash
set -euo pipefail

gateway_script=start
# Isolated stacks watch source unless the caller turns watchers off (FARMSLOT_DEV_WATCH=0).
if [[ "${FARMSLOT_DISABLE_ORCHESTRATION:-}" == "1" && "${FARMSLOT_DEV_WATCH:-1}" != "0" ]]; then
  gateway_script=dev
fi
# Isolated source-watch stacks already have tsx's own restart owner.
if [[ "$gateway_script" == dev ]]; then
  exec yarn workspace @farmslot/gateway dev
fi
exec node "$(dirname "$0")/gateway-supervisor.mjs" yarn workspace @farmslot/gateway start
