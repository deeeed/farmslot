#!/usr/bin/env bash
# Validate pool and project JSON configs against their schemas.
#
# Usage:
#   bash scripts/validate-config.sh                    # validate all configs
#   bash scripts/validate-config.sh pool/example.json  # validate one file
#   bash scripts/validate-config.sh --quiet            # suppress success messages
#
# Requires: node and workspace dependencies (yarn install, provides ajv)

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is required to validate configs." >&2
  exit 1
fi

if ! node --input-type=module -e '
import { createRequire } from "node:module";
import path from "node:path";
const req = createRequire(path.join(process.argv[1], "package.json"));
req.resolve("ajv/dist/2020");
' "$ROOT_DIR" >/dev/null 2>&1; then
  echo "ERROR: ajv package not found in node_modules. Run: yarn install" >&2
  exit 1
fi

QUIET=false
TARGETS=()

for arg in "$@"; do
  case "$arg" in
    --quiet|-q) QUIET=true ;;
    *) TARGETS+=("$arg") ;;
  esac
done

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
NC='\033[0m'

ERRORS=0
VALIDATED=0

validate_one() {
  local config_file="$1" schema_file="$2"
  node --input-type=module -e '
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [rootDir, configPath, schemaPath] = process.argv.slice(1);
const req = createRequire(path.join(rootDir, "package.json"));
const ajvMod = req("ajv/dist/2020");
const Ajv2020 = ajvMod.default ?? ajvMod;

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf8"));
} catch (error) {
  console.error(`  (json): ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

let schema;
try {
  schema = JSON.parse(readFileSync(schemaPath, "utf8"));
} catch (error) {
  console.error(`  Schema error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

let validate;
try {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  validate = ajv.compile(schema);
} catch (error) {
  console.error(`  Schema error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

if (!validate(config)) {
  for (const err of validate.errors ?? []) {
    const loc = err.instancePath ? err.instancePath.replace(/^\//, "").replaceAll("/", ".") : "(root)";
    const detail =
      err.keyword === "additionalProperties" && err.params?.additionalProperty
        ? `${err.message} (${err.params.additionalProperty})`
        : err.keyword === "enum" && Array.isArray(err.params?.allowedValues)
          ? `${err.message} (${err.params.allowedValues.join(", ")})`
          : err.message ?? "validation failed";
    console.error(`  ${loc}: ${detail}`);
  }
  process.exit(1);
}
' "$ROOT_DIR" "$config_file" "$schema_file"
}

validate_file() {
  local config_file="$1"
  local rel_path="${config_file#"$ROOT_DIR"/}"

  # Determine schema
  local schema_file=""
  case "$rel_path" in
    pool/*.json|*/pool/*.json)
      schema_file="$ROOT_DIR/schemas/pool.schema.json"
      ;;
    projects/*/project.json|*/projects/*/project.json)
      schema_file="$ROOT_DIR/schemas/project.schema.json"
      ;;
    *)
      echo -e "${YELLOW}SKIP${NC} $rel_path (no matching schema)"
      return 0
      ;;
  esac

  local output
  if output=$(validate_one "$config_file" "$schema_file" 2>&1); then
    $QUIET || echo -e "${GREEN}PASS${NC} $rel_path"
    VALIDATED=$((VALIDATED + 1))
  else
    echo -e "${RED}FAIL${NC} $rel_path"
    echo "$output"
    ERRORS=$((ERRORS + 1))
  fi
}

# --- Main ---

if [ ${#TARGETS[@]} -gt 0 ]; then
  for target in "${TARGETS[@]}"; do
    if [[ "$target" != /* ]]; then
      target="$ROOT_DIR/$target"
    fi
    if [ ! -f "$target" ]; then
      echo -e "${RED}ERROR${NC} File not found: $target"
      ERRORS=$((ERRORS + 1))
      continue
    fi
    validate_file "$target"
  done
else
  for f in "$ROOT_DIR"/pool/*.json; do
    [ -f "$f" ] && validate_file "$f"
  done
  for f in "$ROOT_DIR"/projects/*/project.json; do
    [ -f "$f" ] && validate_file "$f"
  done
fi

echo ""
if [ $ERRORS -gt 0 ]; then
  echo -e "${RED}$ERRORS failed${NC}, $VALIDATED passed"
  exit 1
else
  echo -e "${GREEN}All $VALIDATED configs valid${NC}"
fi
