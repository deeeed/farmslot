#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <path-to-binary>" >&2
  exit 2
fi

bin="$1"
if [ ! -f "$bin" ]; then
  echo "binary not found: $bin" >&2
  exit 1
fi

identity="${CAPTURE_HELPER_CODESIGN_IDENTITY:--}"
args=(--force --options runtime)
if [ "$identity" = "-" ]; then
  # An ad-hoc signature cannot carry a secure timestamp.
  args+=(--timestamp=none)
else
  # Notarization needs a secure timestamp, and a fixed identifier keeps privacy grants across builds.
  args+=(--timestamp --identifier "${CAPTURE_HELPER_CODESIGN_IDENTIFIER:-io.farmslot.capture-helper}")
fi
if [ -n "${CAPTURE_HELPER_CODESIGN_KEYCHAIN:-}" ]; then
  args+=(--keychain "$CAPTURE_HELPER_CODESIGN_KEYCHAIN")
fi
codesign "${args[@]}" -s "$identity" "$bin"
codesign -dv --verbose=2 "$bin" >&2
