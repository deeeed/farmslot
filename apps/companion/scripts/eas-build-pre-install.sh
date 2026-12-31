#!/usr/bin/env bash
set -euo pipefail

echo "=== Farmslot Companion EAS pre-install: enabling Corepack ==="

corepack enable
corepack prepare yarn@4.5.3 --activate

echo "Using Yarn $(yarn --version)"

# Fetch early so a bad download fails before the long steps. Pods and Gradle check it again.
node "$(dirname "${BASH_SOURCE[0]}")/install-ghostty-prebuilts.mjs" ${EAS_BUILD_PLATFORM:+"${EAS_BUILD_PLATFORM}"}

echo "=== Farmslot Companion EAS pre-install: done ==="
