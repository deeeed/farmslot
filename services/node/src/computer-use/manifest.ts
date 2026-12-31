import type { ComputerUseTool } from '@farmslot/protocol';

/** Tools the node itself calls on every lease, beside the project's own list. */
const NODE_TOOLS = ['start_session', 'end_session', 'check_permissions'] as const;

export interface CapabilityManifestInput {
  bundleIds: string[];
  executables: string[];
  tools: readonly ComputerUseTool[];
  expiresAfterMs: number;
  idleTimeoutMs: number;
}

const quoted = (value: string) => JSON.stringify(value);

/**
 * The driver's v3 capability manifest. `resources` sits beside `allow` (nested, the driver
 * refuses to start) and each app entry carries exactly one key. `kill_app` stays out: the
 * driver refuses it for apps it launched itself, so the node ends those.
 */
export function renderCapabilityManifest(input: CapabilityManifestInput): string {
  const tools = [...NODE_TOOLS, ...input.tools.filter((tool) => tool !== 'kill_app')];
  const app = (key: string, value: string) => [
    `    - ${key}: ${quoted(value)}`,
    '      launch: true',
    '      windows: all',
  ];
  return [
    'version: 3',
    `expires_after: ${quoted(`${Math.ceil(input.expiresAfterMs / 1000)}s`)}`,
    `idle_timeout: ${quoted(`${Math.ceil(input.idleTimeoutMs / 1000)}s`)}`,
    'allow:',
    `  tools: [${tools.map(quoted).join(', ')}]`,
    'resources:',
    '  apps:',
    ...input.bundleIds.flatMap((id) => app('bundle_id', id)),
    ...input.executables.flatMap((file) => app('executable', file)),
    '  desktop:',
    '    display: false',
    '',
  ].join('\n');
}
