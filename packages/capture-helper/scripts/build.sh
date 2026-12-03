#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

swift build -c release --arch arm64 --arch x86_64

bin_dir="$(swift build --show-bin-path -c release --arch arm64 --arch x86_64 2>/dev/null || true)"
release_bin=""
for candidate in \
  "${bin_dir:+$bin_dir/capture-helper}" \
  .build/release/capture-helper \
  .build/apple/Products/Release/capture-helper; do
  if [ -n "$candidate" ] && [ -f "$candidate" ]; then
    release_bin="$candidate"
    break
  fi
done

if [ -z "$release_bin" ]; then
  echo "release binary not found after swift build" >&2
  exit 1
fi

mkdir -p native
cp "$release_bin" native/capture-helper
chmod +x native/capture-helper
bash scripts/sign-macos-binary.sh native/capture-helper
shasum -a 256 native/capture-helper | awk '{print $1}' > native/capture-helper.sha256
echo "Built: $(pwd)/native/capture-helper ($(lipo -info native/capture-helper))"