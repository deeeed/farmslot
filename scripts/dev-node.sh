#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${FARMSLOT_NODE_NATIVE_OWNER_PRINCIPAL_ID+x}" ]]; then
  export FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="$FARMSLOT_NODE_NATIVE_OWNER_PRINCIPAL_ID"
fi
if [[ "${FARMSLOT_DEV_WATCH:-1}" == "0" ]]; then
  exec yarn workspace @farmslot/node start
fi
exec yarn workspace @farmslot/node dev
