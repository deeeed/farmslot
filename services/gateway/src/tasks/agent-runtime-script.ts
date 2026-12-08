import path from 'node:path';

import { currentFarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { reportedFarmPaths } from '@farmslot/slot-config';

import { type ProjectVars, type SlotVars } from '../core/config.js';
import { execOnSlot, isLocal } from '../core/exec.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { expandTemplateWithReservedLast } from '../core/hooks.js';
import { shellQuote } from '../core/tmux.js';
import { farmslotDirForSlot } from '../fleet/farm-paths.js';
import { nodeExecArgv } from '../fleet/node-rpc.js';

/** Resolve remote helpers from the connected node, which may be a dev deployment. */
export async function agentRuntimeScriptForSlot(
  vars: Pick<SlotVars, 'host' | 'machine'>,
  filename: string,
): Promise<string> {
  const report = reportedFarmPaths(vars.machine);
  if (report?.layout === 2) return path.posix.join(report.code.agentRuntimeScripts, filename);
  if (isLocal(vars.host, vars.machine))
    return path.posix.join(
      currentFarmPaths('gateway').code.checkout,
      'packages/agent-runtime/scripts',
      filename,
    );

  // Omit cwd deliberately: the node's exec handler defaults to its installation
  // directory. Resolving in the product checkout or a guessed home directory
  // can select a different deployment's runtime.
  const result = await nodeExecArgv(
    vars.machine,
    [
      'node',
      '-e',
      'process.stdout.write(require.resolve(process.argv[1]))',
      `@farmslot/agent-runtime/scripts/${filename}`,
    ],
    undefined,
    { timeout: 10_000, maxBuffer: 16 * 1024 },
  );
  const script = result.stdout.trim();
  if (result.exitCode !== 0 || !path.posix.isAbsolute(script))
    throw new Error(
      `The connected node ${vars.machine} cannot resolve its agent-runtime helper ${filename}. ` +
        `Repair that node's runtime installation; no other deployment will be used.`,
    );
  return path.posix.join(
    legacyRemoteFarmPaths({}, undefined, path.posix.dirname(script)).code.agentRuntimeScripts,
    path.posix.basename(script),
  );
}

/** Framework-relative pack commands use the connected node's installation, too. */
export async function farmslotDirectoryForSlot(
  vars: Pick<SlotVars, 'host' | 'machine' | 'machineEnv'>,
): Promise<string> {
  const directory = farmslotDirForSlot(vars);
  if (reportedFarmPaths(vars.machine)?.layout === 2 || path.posix.isAbsolute(directory))
    return directory;
  const result = await nodeExecArgv(vars.machine, ['node', '-p', 'process.cwd()'], undefined, {
    timeout: 10_000,
    maxBuffer: 16 * 1024,
  });
  const installed = result.stdout.trim();
  if (result.exitCode !== 0 || !path.posix.isAbsolute(installed))
    throw new Error(
      `The connected node ${vars.machine} cannot resolve its Farmslot installation directory.`,
    );
  return legacyRemoteFarmPaths({}, installed).code.node;
}

export async function renderRoleTemplate(
  template: string,
  vars: SlotVars,
  projectVars: ProjectVars | undefined,
  replacements: Record<string, string>,
): Promise<string> {
  const farmslotDir = await farmslotDirectoryForSlot(vars);
  return expandTemplateWithReservedLast(template, vars, projectVars, replacements, {
    farmslot_dir: farmslotDir,
  });
}

export async function assertAcceptanceContractVersion1(vars: SlotVars): Promise<void> {
  const checker = await agentRuntimeScriptForSlot(vars, 'acceptance-contract.cjs');
  const capability = await execOnSlot(
    vars,
    farmNodeCommand(
      `-e ${shellQuote('process.exit(require(process.argv[1]).ACCEPTANCE_CONTRACT_VERSION === 1 ? 0 : 1)')} ${shellQuote(checker)}`,
      vars,
    ),
    { timeout: 10_000 },
  );
  if (capability.exitCode !== 0)
    throw new Error(
      'PR-completion acceptance requires runtime contract version 1; update the node before dispatch.',
    );
}
