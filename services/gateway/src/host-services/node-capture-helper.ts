import { resolveNativeCaptureHelperPath } from '@farmslot/protocol/node/capture-helper-path';

import type {
  NodeCaptureHelperFact,
  NodeParityRequest,
} from '../../../../scripts/lib/node-parity-probe.mjs';
import type { SlotVars } from '../core/config.js';
import { runsInGatewayProcess } from '../core/exec.js';
import { getNode } from '../fleet/machine-registry.js';

import { loadNodeProgram, runNodeProgram } from './node-program.js';

const nodeParityProbe = loadNodeProgram(
  new URL('../../../../scripts/lib/node-parity-probe.mjs', import.meta.url),
);

/**
 * The capture-helper file the slot's workers should run: the node service's own (its launchd
 * CAPTURE_HELPER_PATH, then its install's resolver), read inside that service because a tmux
 * pane's environment may not carry it. A gateway-local slot with no node service connected
 * launches from the gateway, so the gateway's environment decides. Absent when none runs.
 */
export async function nodeCaptureHelper(vars: SlotVars): Promise<{ captureHelper?: string }> {
  const node = getNode(vars.machine);
  if (!node && runsInGatewayProcess(vars)) {
    const local = resolveNativeCaptureHelperPath();
    return local ? { captureHelper: local } : {};
  }
  const request: NodeParityRequest = {
    nodeBins: {},
    nodeRoot: node?.farmPaths?.code.node,
    captureHelperOnly: true,
  };
  const { captureHelperPath } = await runNodeProgram<NodeCaptureHelperFact>(
    vars,
    nodeParityProbe,
    request,
    { timeout: 30_000, inNodeService: true },
  );
  return captureHelperPath ? { captureHelper: captureHelperPath } : {};
}
