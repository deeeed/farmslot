import path from 'node:path';

import type { SlotVars } from './config.js';

const shQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/**
 * POSIX shell snippet that sets `_fs_node` to the farm's own Node binary,
 * bypassing checkout-scoped shims (such as `~/.asdf/shims/node` reading a
 * worktree's `.tool-versions`).
 *
 * Resolution priority:
 * 1. Pool-configured `machineEnv.FARMSLOT_NODE22_BIN` (binary or bin dir)
 * 2. Runtime `$FARMSLOT_NODE22_BIN` (binary or bin dir)
 * 3. Runtime `$FARMSLOT_NODE_BIN` (exported by gateway / node daemon from `process.execPath`)
 * 4. Plain `node` on PATH (fallback for minimal test harnesses)
 */
export function farmNodeResolveSnippet(vars?: Pick<SlotVars, 'machineEnv'>): string {
  const configured = vars?.machineEnv?.FARMSLOT_NODE22_BIN?.trim();
  const branches: Array<{ cond: string; value: string }> = [];
  if (configured) {
    const dirBin = shQuote(path.posix.join(configured, 'node'));
    const directBin = shQuote(configured);
    branches.push({ cond: `[ -x ${dirBin} ]`, value: dirBin });
    branches.push({ cond: `[ -f ${directBin} ] && [ -x ${directBin} ]`, value: directBin });
  }
  branches.push({
    cond: '[ -n "${FARMSLOT_NODE22_BIN:-}" ] && [ -x "${FARMSLOT_NODE22_BIN}/node" ]',
    value: '"${FARMSLOT_NODE22_BIN}/node"',
  });
  branches.push({
    cond: '[ -n "${FARMSLOT_NODE22_BIN:-}" ] && [ -f "${FARMSLOT_NODE22_BIN}" ] && [ -x "${FARMSLOT_NODE22_BIN}" ]',
    value: '"${FARMSLOT_NODE22_BIN}"',
  });
  branches.push({
    cond: '[ -n "${FARMSLOT_NODE_BIN:-}" ] && [ -f "${FARMSLOT_NODE_BIN}" ] && [ -x "${FARMSLOT_NODE_BIN}" ]',
    value: '"${FARMSLOT_NODE_BIN}"',
  });
  const [first, ...rest] = branches;
  const parts = [
    `if ${first!.cond}; then _fs_node=${first!.value}`,
    ...rest.map((branch) => `elif ${branch.cond}; then _fs_node=${branch.value}`),
    'else _fs_node=node; fi',
  ];
  return parts.join('; ');
}

/**
 * Run a farm-owned Node invocation (`-e ...`, script path, etc.) with the farm
 * Node binary rather than a slot checkout's asdf/nvm shim.
 */
export function farmNodeCommand(args: string, vars?: Pick<SlotVars, 'machineEnv'>): string {
  return `{ ${farmNodeResolveSnippet(vars)}; "$_fs_node" ${args}; }`;
}
