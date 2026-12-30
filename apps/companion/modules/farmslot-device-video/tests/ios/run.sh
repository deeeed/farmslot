#!/usr/bin/env bash
# Runs the player core's tests on a simulator: real encoder, decoder and display layer.
# Usage: tests/ios/run.sh <simulator UDID> [xcodebuild arguments]
set -euo pipefail

SIMULATOR="${1:?simulator UDID}"
shift
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
DERIVED="$(mktemp -d)"
trap 'rm -rf "${DERIVED}"' EXIT
xcodebuild test -scheme FarmslotDeviceVideoCore -destination "id=${SIMULATOR}" \
  -derivedDataPath "${DERIVED}" -jobs 4 "$@"
