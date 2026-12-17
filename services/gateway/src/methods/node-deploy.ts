// methods/node-deploy.ts: validated deploy-node.sh arguments for nodes.deploy.
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import { GatewayMethodError } from '../core/method-error.js';

const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const INSTANCES: ReadonlySet<string> = new Set(['dev', 'prod']);

function invalid(message: string): GatewayMethodError {
  return new GatewayMethodError('INVALID_PARAMS', message);
}

/**
 * The deploy-node.sh argv for validated nodes.deploy params. The token file is passed by
 * path: the script reads it, so the token never enters the gateway, its argv or its logs.
 */
export async function nodeDeployArgs(params: unknown): Promise<string[]> {
  const { machine, instance, nodeTokenFile } = (params ?? {}) as Record<string, unknown>;
  if (typeof machine !== 'string' || !MACHINE_NAME.test(machine))
    throw invalid('machine must be a node name');
  const args = [machine];
  if (instance !== undefined) {
    if (typeof instance !== 'string' || !INSTANCES.has(instance))
      throw invalid("instance must be 'dev' or 'prod'");
    args.push('--instance', instance);
  }
  if (nodeTokenFile !== undefined) {
    if (typeof nodeTokenFile !== 'string' || !path.isAbsolute(nodeTokenFile))
      throw invalid('nodeTokenFile must be an absolute path on the gateway host');
    const stats = await lstat(nodeTokenFile).catch((error: NodeJS.ErrnoException) => {
      // A missing file is a caller mistake to report, not a gateway failure.
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stats?.isFile()) throw invalid('nodeTokenFile must be an existing regular file');
    if ((stats.mode & 0o077) !== 0)
      throw invalid('nodeTokenFile must be readable by its owner only (chmod 600)');
    args.push('--node-token-file', nodeTokenFile);
  }
  return args;
}
