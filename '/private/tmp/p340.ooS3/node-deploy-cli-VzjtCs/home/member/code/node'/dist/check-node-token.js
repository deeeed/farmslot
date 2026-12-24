// services/node/src/check-node-token.ts
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync as readFileSync2 } from "node:fs";

// services/node/src/gateway-credential.ts
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
function findNodeTokenEnvFile(env = process.env, cwd = process.cwd()) {
  for (const path of findGatewayEnvFiles(env, cwd)) {
    const token = nonEmpty(readEnvFile(path).FARMSLOT_NODE_TOKEN);
    if (token) return { path, token };
  }
  return null;
}
function findGatewayEnvFiles(env, cwd) {
  const roots = /* @__PURE__ */ new Set();
  if (env.FARMSLOT_ROOT) roots.add(resolve(env.FARMSLOT_ROOT));
  let candidate = resolve(cwd);
  while (true) {
    roots.add(candidate);
    const parent = dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  const sourceDir = dirname(fileURLToPath(import.meta.url));
  roots.add(resolve(sourceDir, "../../.."));
  const files = [];
  for (const root of roots) {
    for (const name of [".env"]) {
      const file2 = resolve(root, name);
      if (existsSync(file2) && !files.includes(file2)) files.push(file2);
    }
  }
  return files;
}
function readEnvFile(path) {
  const result = {};
  for (const rawLine of readFileSync(path, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = normalized.slice(0, eqIdx).trim();
    let value = normalized.slice(eqIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}
function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : void 0;
}

// services/node/src/check-node-token.ts
var digest = (token) => createHash("sha256").update(token).digest();
var deployed = readFileSync2(0, "utf8").trim();
var file = findNodeTokenEnvFile();
if (file && !timingSafeEqual(digest(file.token), digest(deployed))) {
  console.error(
    `[deploy] ERROR: ${file.path} sets FARMSLOT_NODE_TOKEN, which the node reads instead of the deployed token`
  );
  console.error("  fix: remove that line (or move the file aside), then redeploy");
  process.exit(1);
}
