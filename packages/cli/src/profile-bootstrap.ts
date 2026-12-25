import {
  type FleetStatus,
  Methods,
  type NativeAccountObservation,
  type NativeProfileInfo,
  type NativeProfileListResult,
  type NativeProfileScope,
  type NativeProfileStatusResult,
  type NativeSessionCatalogResult,
} from '@farmslot/protocol';

export interface ProfileBootstrapOptions {
  allNodes?: boolean;
  machine?: string;
  runners: string[];
  label: string;
  scope?: NativeProfileScope;
  failoverPriority?: number;
}

export interface ProfileBootstrapRow {
  executionNodeId: string;
  runner: string;
  profileId: string;
  outcome: 'created' | 'existing' | 'failed';
  directory?: string;
  scope?: NativeProfileScope;
  failoverPriority?: number;
  login?: NativeAccountObservation['login'];
  /** The node's official sign-in command. Never contains a token. */
  loginCommand?: string;
  /** One terminal run with a stored key injected as environment; the key is not saved. */
  ephemeralCommand?: string;
  error?: string;
}

export interface ProfileBootstrapReport {
  rows: ProfileBootstrapRow[];
}

type GatewayCall = <T>(method: string, params?: unknown) => Promise<T>;

/** Per runner: its directory variable, the key variable it reads, and a one-off command. */
const EPHEMERAL_RUNS: Readonly<
  Record<string, { directory: string; key: string; command: string }>
> = {
  claude: {
    directory: 'CLAUDE_CONFIG_DIR',
    key: 'CLAUDE_CODE_OAUTH_TOKEN',
    command: "claude -p '<prompt>'",
  },
  codex: { directory: 'CODEX_HOME', key: 'CODEX_API_KEY', command: "codex exec '<prompt>'" },
};

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function ephemeralCommand(profile: NativeProfileInfo): string | undefined {
  const run = Object.hasOwn(EPHEMERAL_RUNS, profile.runner)
    ? EPHEMERAL_RUNS[profile.runner]
    : undefined;
  if (!run) return undefined;
  return `keys-run ${run.key}=<stored-key-name> -- env ${run.directory}=${quote(profile.directory)} ${run.command}`;
}

function usageError(message: string, userAction: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_PARAMS', userAction });
}

async function targetNodes(call: GatewayCall, options: ProfileBootstrapOptions): Promise<string[]> {
  if (Boolean(options.allNodes) === Boolean(options.machine))
    throw usageError(
      'Choose either --all-nodes or --machine <id>',
      'Pass --all-nodes for every connected node, or --machine <id> for one.',
    );
  const catalog = await call<NativeSessionCatalogResult>(Methods.NATIVE_SESSION_CATALOG, {});
  const nodes = (catalog.executionNodes ?? [])
    .filter((node) => !node.unavailableReason)
    .map((node) => node.executionNodeId);
  if (!options.machine) {
    if (nodes.length) return nodes;
    throw usageError(
      'No connected node can hold native profiles for this login',
      'Check `farmslot node status`, and use the native owner’s credential.',
    );
  }
  if (nodes.includes(options.machine)) return [options.machine];
  // The gateway's own host is the node `local`; its slots carry the machine name.
  if (nodes.includes('local')) {
    const fleet = await call<FleetStatus>(Methods.FLEET_STATUS, {});
    const slots = new Set(
      fleet.slots.filter((slot) => slot.machine === options.machine).map((slot) => slot.slot),
    );
    if (
      catalog.contexts.some(
        ({ executionNodeId, slotId }) =>
          executionNodeId === 'local' && slotId !== undefined && slots.has(slotId),
      )
    )
      return ['local'];
  }
  throw usageError(
    `Machine "${options.machine}" is not a connected node this login owns`,
    `Connected nodes: ${nodes.join(', ') || 'none'}. Check \`farmslot node status\`.`,
  );
}

function assertSameRegistration(
  existing: NativeProfileInfo,
  runner: string,
  options: ProfileBootstrapOptions,
): void {
  const differs = [
    ...(existing.runner !== runner ? ['runner'] : []),
    ...(existing.state !== 'active' ? ['state'] : []),
    ...(options.scope !== undefined && (existing.scope ?? 'personal') !== options.scope
      ? ['scope']
      : []),
    ...(options.failoverPriority !== undefined &&
    existing.failoverPriority !== options.failoverPriority
      ? ['failover priority']
      : []),
  ];
  if (differs.length)
    throw new Error(
      `Profile "${existing.id}" is already registered with a different ${differs.join(' and ')}; remove it first or choose another --label`,
    );
}

async function bootstrapOne(
  call: GatewayCall,
  executionNodeId: string,
  runner: string,
  options: ProfileBootstrapOptions,
): Promise<ProfileBootstrapRow> {
  const profileId = `${runner}-${options.label}`;
  const row: ProfileBootstrapRow = { executionNodeId, runner, profileId, outcome: 'failed' };
  try {
    const { profiles } = await call<NativeProfileListResult>(Methods.NATIVE_PROFILE_LIST, {
      executionNodeId,
    });
    const existing = profiles.find((profile) => profile.id === profileId);
    if (existing) assertSameRegistration(existing, runner, options);
    // Re-adding an unchanged profile is a no-op that restores the directory's private modes.
    const { profile } = await call<{ profile: NativeProfileInfo }>(Methods.NATIVE_PROFILE_ADD, {
      executionNodeId,
      profileId,
      runner,
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.failoverPriority !== undefined
        ? { failoverPriority: options.failoverPriority }
        : {}),
      ...(runner === 'codex' ? { authOverlay: true } : {}),
    });
    row.outcome = existing ? 'existing' : 'created';
    row.directory = profile.directory;
    row.scope = profile.scope ?? 'personal';
    if (profile.failoverPriority !== undefined) row.failoverPriority = profile.failoverPriority;
    row.ephemeralCommand = ephemeralCommand(profile);
    const status = await call<NativeProfileStatusResult>(Methods.NATIVE_PROFILE_STATUS, {
      executionNodeId,
      profileId,
    });
    // The account identity stays on the node: this output is often pasted into chats and logs.
    row.login = status.account.login;
    if (status.account.login !== 'authenticated') row.loginCommand = status.loginCommand;
  } catch (error) {
    // One node's failure is reported in its row; the remaining nodes still bootstrap.
    row.error = error instanceof Error ? error.message : String(error);
  }
  return row;
}

/** Registers one isolated profile per runner on each node. It never accepts or reads a secret. */
export async function bootstrapProfiles(
  call: GatewayCall,
  options: ProfileBootstrapOptions,
): Promise<ProfileBootstrapReport> {
  const nodes = await targetNodes(call, options);
  const rows = await Promise.all(
    nodes.map(async (node) => {
      const nodeRows: ProfileBootstrapRow[] = [];
      // One node writes one profile file, so its runners go in order.
      for (const runner of new Set(options.runners))
        nodeRows.push(await bootstrapOne(call, node, runner, options));
      return nodeRows;
    }),
  );
  return { rows: rows.flat() };
}

/** Node-reported text is untrusted: control characters could forge lines or move the cursor. */
function line(text: string): string {
  return `${text.replace(/\p{Cc}+/gu, ' ')}\n`;
}

export function formatProfileBootstrap(report: ProfileBootstrapReport): string {
  let text = '';
  for (const row of report.rows) {
    text += line(`${row.executionNodeId}  ${row.profileId}  ${row.outcome}`);
    if (row.directory) {
      const priority = row.failoverPriority ?? 'none';
      text += line(`  directory  ${row.directory}`);
      text += line(`  scope ${row.scope}, failover priority ${priority}`);
    }
    if (row.error) text += line(`  error  ${row.error}`);
    if (row.login === 'authenticated') text += line('  signed in');
    if (row.loginCommand) {
      text += line(`  sign in on ${row.executionNodeId}:`);
      text += line(`    ${row.loginCommand}`);
    }
    if (row.login !== 'authenticated' && row.ephemeralCommand) {
      text += line('  or one terminal run with a stored key (native sessions need the sign-in):');
      text += line(`    ${row.ephemeralCommand}`);
    }
  }
  return text;
}
