/**
 * Execute provider-account operations on the slot's host (local or remote).
 * Paths and ledger always expand against the execution machine's FARMSLOT_HOME.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isNativeProfileScope,
  nativeProfileScopeToPrivacyTier,
  type PrivacyTier,
  privacyTierAllows,
} from '@farmslot/protocol';
import { reportedFarmPaths } from '@farmslot/slot-config';

import type { loadSlotVars } from '../core/config.js';
import { execOnSlot, isLocal } from '../core/exec.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { shellQuote } from '../core/tmux.js';
import { farmslotDirForSlot } from '../fleet/farm-paths.js';
import { getNode } from '../fleet/machine-registry.js';
import { nodeExecArgv } from '../fleet/node-rpc.js';

import { selectEligibleProviderAccount } from './provider-account-select.js';
import {
  AMBIENT_ACCOUNT_LABEL,
  type ConfiguredProviderSeat,
  configuredProviderSeats,
  loadActiveProviderProfiles,
  loadProviderAccountsConfig,
  providerFailoverCandidates,
  type ResolvedProviderAccount,
  resolveProviderAccountForSlot,
} from './provider-accounts.js';
import { getSeatIdentitiesByLabel } from './seat-identity-cache.js';
import {
  earliestExhaustionExpiry,
  filterEligibleLabels,
  findActiveExhaustion,
  isAccountExhausted,
  loadExhaustionLedger,
  markAccountExhausted,
  recordAccountSuccess,
} from './usage-exhaustion-ledger.js';
import {
  createNoEligibleProviderAccountError,
  noEligibleErrorFromHostCli,
} from './usage-limit-error.js';

const CLI_REL = 'scripts/provider-account-cli.mjs';
const GATEWAY_CHECKOUT_CLI = fileURLToPath(
  new URL('../../../../scripts/provider-account-cli.mjs', import.meta.url),
);

function cliPathForSlot(vars: Awaited<ReturnType<typeof loadSlotVars>>): string {
  const cli = path.posix.join(farmslotDirForSlot(vars), CLI_REL);
  if (
    useInProcessLocal(vars) &&
    !process.env.FARMSLOT_ROOT?.trim() &&
    !existsSync(cli) &&
    existsSync(GATEWAY_CHECKOUT_CLI)
  ) {
    return GATEWAY_CHECKOUT_CLI;
  }
  return cli;
}

interface DiscoveredRemoteCli {
  cli: string;
  root: string;
}

/**
 * Probe an unreported connected node before executing: prefer the configured
 * candidate first and fall back to the node daemon's cwd only when missing.
 */
async function discoverConnectedNodeCli(
  machine: string,
  configuredCli: string,
): Promise<DiscoveredRemoteCli | null> {
  if (!getNode(machine)) return null;
  try {
    const probe = await nodeExecArgv(
      machine,
      [
        'node',
        '-e',
        [
          'const fs = require("node:fs"), os = require("node:os"), p = require("node:path");',
          'const expand = (v) => (v === "~" ? os.homedir() : v.startsWith("~/") ? p.join(os.homedir(), v.slice(2)) : v);',
          'if (fs.existsSync(expand(process.argv[1]))) { process.stdout.write("configured"); process.exit(0); }',
          'const root = process.cwd();',
          'const candidate = p.join(root, process.argv[2]);',
          'if (fs.existsSync(candidate)) process.stdout.write(JSON.stringify({ cli: candidate, root }));',
        ].join(' '),
        configuredCli,
        CLI_REL,
      ],
      undefined,
      { timeout: 10_000, maxBuffer: 16 * 1024 },
    );
    const resolved = probe.stdout.trim();
    if (probe.exitCode !== 0 || !resolved || resolved === 'configured') return null;
    const parsed = JSON.parse(resolved) as { cli?: unknown; root?: unknown };
    if (
      typeof parsed.cli !== 'string' ||
      typeof parsed.root !== 'string' ||
      !path.posix.isAbsolute(parsed.cli) ||
      !path.posix.isAbsolute(parsed.root)
    ) {
      return null;
    }
    return { cli: parsed.cli, root: parsed.root };
  } catch {
    return null;
  }
}

async function resolveExecutableCliPath(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<{ cli: string; extraFarmRoots?: string[] }> {
  const cli = cliPathForSlot(vars);
  if (useInProcessLocal(vars)) {
    return {
      cli: !existsSync(cli) && existsSync(GATEWAY_CHECKOUT_CLI) ? GATEWAY_CHECKOUT_CLI : cli,
    };
  }
  if (!reportedFarmPaths(vars.machine)) {
    const discovered = await discoverConnectedNodeCli(vars.machine, cli);
    if (discovered) {
      return { cli: discovered.cli, extraFarmRoots: [discovered.root] };
    }
  }
  return { cli };
}

/** Identity-only operator command, using the same host helper as the probe. */
export function hostIdentityInspectionCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  provider: 'codex' | 'grok',
): string {
  return `node ${shellExpressionForRemotePath(cliPathForSlot(vars))} probe-identity --provider ${provider}`;
}

function parseJsonLine(stdout: string): Record<string, unknown> {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) throw new Error('provider-account-cli produced no JSON output');
  return JSON.parse(line) as Record<string, unknown>;
}

function buildCliCommand(cli: string, argvTail: string[]): string {
  return [
    'node',
    shellExpressionForRemotePath(cli),
    ...argvTail.map((part) => shellQuote(part)),
  ].join(' ');
}

async function runHostCli(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  argvTail: string[],
): Promise<Record<string, unknown>> {
  const { cli, extraFarmRoots } = await resolveExecutableCliPath(vars);
  const result = await execOnSlot(vars, buildCliCommand(cli, argvTail), {
    timeout: 15_000,
    selectNodeSupport: false,
    ...(extraFarmRoots ? { extraFarmRoots } : {}),
  });
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonLine(result.stdout || result.stderr || '');
  } catch (err) {
    throw new Error(
      `provider-account-cli failed on ${vars.machine}/${vars.slotId}: ${(err as Error).message}; stdout=${result.stdout}; stderr=${result.stderr}; exit=${result.exitCode}`,
    );
  }
  if (result.exitCode !== 0 || parsed.ok === false) {
    const noEligible = noEligibleErrorFromHostCli(parsed, argvTail);
    if (noEligible) throw noEligible;
    throw new Error(
      String(parsed.error || result.stderr || result.stdout || `exit ${result.exitCode}`),
    );
  }
  return parsed;
}

function useInProcessLocal(vars: Awaited<ReturnType<typeof loadSlotVars>>): boolean {
  return isLocal(vars.host, vars.machine);
}
export async function hostResolveProviderAccount(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  slotId: string;
  provider?: string;
  forcedLabel?: string | null;
}): Promise<ResolvedProviderAccount & { source?: string }> {
  const provider = options.provider ?? 'codex';
  if (useInProcessLocal(options.vars)) {
    return resolveProviderAccountForSlot({
      slotId: options.slotId,
      provider,
      forcedLabel: options.forcedLabel,
    });
  }
  const args = ['resolve', '--slot-id', options.slotId, '--provider', provider];
  if (options.forcedLabel?.trim()) {
    args.push('--label', options.forcedLabel.trim());
  }
  const parsed = await runHostCli(options.vars, args);
  return {
    label: String(parsed.label || AMBIENT_ACCOUNT_LABEL),
    provider: String(parsed.provider || provider),
    authPath: String(parsed.authPath || ''),
    ambient: Boolean(parsed.ambient),
    source: typeof parsed.source === 'string' ? parsed.source : undefined,
  };
}

/**
 * Select eligible account on the execution host (ledger + optional quota guard).
 * Prefer this for dispatch primary/rebind instead of raw resolve.
 */
export async function hostSelectProviderAccount(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  slotId: string;
  provider?: string;
  preferredLabel?: string | null;
  exclude?: string[];
  privacyTier?: PrivacyTier;
}): Promise<ResolvedProviderAccount & { source?: string }> {
  const provider = options.provider ?? 'codex';
  const identitiesByLabel = getSeatIdentitiesByLabel(options.vars.machine, provider);
  if (useInProcessLocal(options.vars)) {
    return selectEligibleProviderAccount({
      slotId: options.slotId,
      provider,
      preferredLabel: options.preferredLabel,
      exclude: options.exclude,
      privacyTier: options.privacyTier,
      identitiesByLabel,
    });
  }
  const extraExclude = new Set(options.exclude ?? []);
  const ledger = loadExhaustionLedger();
  for (const [label, keys] of identitiesByLabel) {
    if (findActiveExhaustion(keys, { provider, ledger })) {
      extraExclude.add(label);
    }
  }
  if (options.privacyTier !== undefined) {
    const seats = await hostListProviderSeats({ vars: options.vars, provider });
    for (const seat of seats) {
      if (!privacyTierAllows(options.privacyTier, nativeProfileScopeToPrivacyTier(seat.scope))) {
        extraExclude.add(seat.label);
      }
    }
    if (!privacyTierAllows(options.privacyTier, 'personal')) {
      extraExclude.add(AMBIENT_ACCOUNT_LABEL);
    }
  }
  const excludeList = [...extraExclude];
  const preferred =
    options.preferredLabel?.trim() && !extraExclude.has(options.preferredLabel.trim())
      ? options.preferredLabel.trim()
      : null;
  const args = ['select', '--slot-id', options.slotId, '--provider', provider];
  if (preferred) args.push('--preferred', preferred);
  if (excludeList.length) args.push('--exclude', excludeList.join(','));
  const parsed = await runHostCli(options.vars, args);
  const label = String(parsed.label || AMBIENT_ACCOUNT_LABEL);
  if (extraExclude.has(label)) {
    throw createNoEligibleProviderAccountError({
      triedLabels: excludeList.length ? excludeList : [label],
      earliestExpiry: null,
      provider,
    });
  }
  return {
    label,
    provider: String(parsed.provider || provider),
    authPath: String(parsed.authPath || ''),
    ambient: Boolean(parsed.ambient),
    source: typeof parsed.source === 'string' ? parsed.source : 'select',
  };
}

interface HostProbeIdentity {
  loggedIn: boolean;
  email: string | null;
  planType: string | null;
  authMode: string | null;
  displayName: string | null;
  error?: string;
}

/** Redacted identity probe on the execution host — never returns tokens. */
export async function hostProbeIdentity(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  provider: 'codex' | 'grok';
}): Promise<HostProbeIdentity> {
  const args = ['probe-identity', '--provider', options.provider];
  const parsed: Record<string, unknown> = useInProcessLocal(options.vars)
    ? await runHostCli(options.vars, args).catch((err: Error) => ({
        ok: false,
        error: err.message,
      }))
    : await runHostCli(options.vars, args);
  return {
    loggedIn: Boolean(parsed.loggedIn || parsed.email),
    email: typeof parsed.email === 'string' ? parsed.email : null,
    planType: typeof parsed.planType === 'string' ? parsed.planType : null,
    authMode: typeof parsed.authMode === 'string' ? parsed.authMode : null,
    displayName: typeof parsed.displayName === 'string' ? parsed.displayName : null,
    ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
  };
}

export async function hostListEligibleLabels(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  provider?: string;
  exclude?: string[];
  privacyTier?: PrivacyTier;
}): Promise<{ eligible: string[]; all: string[]; earliestExpiry: string | null }> {
  const provider = options.provider ?? 'codex';
  const exclude = options.exclude ?? [];
  const identitiesByLabel = getSeatIdentitiesByLabel(options.vars.machine, provider);
  if (useInProcessLocal(options.vars)) {
    const all = providerFailoverCandidates({
      provider,
      exclude: [],
      privacyTier: options.privacyTier,
    });
    const eligible = filterEligibleLabels(
      providerFailoverCandidates({ provider, exclude, privacyTier: options.privacyTier }),
      { provider, identitiesByLabel },
    );
    return {
      eligible,
      all,
      earliestExpiry: earliestExhaustionExpiry(all),
    };
  }
  const args = ['list-eligible', '--provider', provider];
  if (exclude.length) args.push('--exclude', exclude.join(','));
  const parsed = await runHostCli(options.vars, args);
  let eligible = Array.isArray(parsed.eligible) ? (parsed.eligible as string[]) : [];
  let all = Array.isArray(parsed.all) ? (parsed.all as string[]) : [];
  if (options.privacyTier !== undefined) {
    const seats = await hostListProviderSeats({ vars: options.vars, provider });
    const scopeByLabel = new Map(seats.map((seat) => [seat.label, seat.scope]));
    const allowed = (label: string) =>
      privacyTierAllows(
        options.privacyTier!,
        nativeProfileScopeToPrivacyTier(scopeByLabel.get(label)),
      );
    eligible = eligible.filter(allowed);
    all = all.filter(allowed);
  }
  if (identitiesByLabel.size > 0) {
    const ledger = loadExhaustionLedger();
    eligible = eligible.filter((label) => {
      const keys = identitiesByLabel.get(label);
      return !keys?.length || !findActiveExhaustion(keys, { provider, ledger });
    });
  }
  return {
    eligible,
    all,
    earliestExpiry: typeof parsed.earliestExpiry === 'string' ? parsed.earliestExpiry : null,
  };
}

export async function hostMarkAccountExhausted(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  label: string;
  provider?: string;
  /** Exact provider reset of the exhausted window; fixed cooling applies when absent. */
  resetsAt?: string | null;
  /** Canonical account identities to fence immediately across alias labels and hosts. */
  accountIdentities?: readonly string[];
  /** The one spent pool, and all pools, of an account that meters model groups apart. */
  group?: string;
  pools?: readonly string[];
}): Promise<void> {
  const { group, pools } = options;
  const provider = options.provider ?? 'codex';
  const resetsAt = options.resetsAt ?? null;
  const identities = options.accountIdentities?.length
    ? [...options.accountIdentities]
    : [...(getSeatIdentitiesByLabel(options.vars.machine, provider).get(options.label) ?? [])];
  if (useInProcessLocal(options.vars)) {
    markAccountExhausted({
      label: options.label,
      provider,
      resetsAt,
      ...(group ? { group, pools } : {}),
      ...(identities.length ? { accountIdentities: identities } : {}),
    });
    return;
  }
  if (identities.length) {
    markAccountExhausted({
      label: identities[0]!,
      provider,
      accountIdentities: identities,
      resetsAt,
      ...(group ? { group, pools } : {}),
    });
  }
  // The host's own ledger knows whole accounts only, and would cool the other pools too.
  if (group) return;
  await runHostCli(options.vars, [
    'mark-exhausted',
    '--label',
    options.label,
    '--provider',
    provider,
    ...(resetsAt ? ['--resets-at', resetsAt] : []),
  ]);
}

/** Configured seats for a runner on the execution host (ambient is implicit). */
export async function hostListProviderSeats(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  provider: string;
}): Promise<ConfiguredProviderSeat[]> {
  if (useInProcessLocal(options.vars)) return configuredProviderSeats(options.provider);
  const parsed = await runHostCli(options.vars, ['list-seats', '--provider', options.provider]);
  return (Array.isArray(parsed.seats) ? parsed.seats : []).flatMap((seat: unknown) => {
    const { label, directory, kind, scope, failoverPriority } = (seat ?? {}) as {
      label?: unknown;
      directory?: unknown;
      kind?: unknown;
      scope?: unknown;
      failoverPriority?: unknown;
    };
    if (typeof label !== 'string') return [];
    const home = typeof directory === 'string' && path.isAbsolute(directory) ? directory : null;
    const validKind = kind === 'account' || kind === 'native-profile' ? kind : undefined;
    const validScope = isNativeProfileScope(scope) ? scope : undefined;
    const validPriority =
      typeof failoverPriority === 'number' && Number.isFinite(failoverPriority)
        ? failoverPriority
        : undefined;
    return [
      {
        label,
        directory: home,
        ...(validKind ? { kind: validKind } : {}),
        ...(validScope ? { scope: validScope } : {}),
        ...(validPriority !== undefined ? { failoverPriority: validPriority } : {}),
      },
    ];
  });
}

export async function hostRecordAccountSuccess(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  label: string;
}): Promise<void> {
  if (useInProcessLocal(options.vars)) {
    recordAccountSuccess({ label: options.label });
    return;
  }
  await runHostCli(options.vars, ['record-success', '--label', options.label]);
}

export async function hostGetActiveProfile(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  provider?: string;
}): Promise<string | null> {
  const provider = options.provider ?? 'codex';
  if (useInProcessLocal(options.vars)) {
    return loadActiveProviderProfiles()[provider] ?? null;
  }
  const parsed = await runHostCli(options.vars, ['get-active', '--provider', provider]);
  return typeof parsed.label === 'string' ? parsed.label : null;
}

/** Prefer label-only install args so the execution host expands credential paths. */
export function buildProviderAccountInstallArgs(label: string | null | undefined): {
  accountLabel?: string;
  authSource?: null;
} {
  if (!label?.trim()) return {};
  return { accountLabel: label.trim(), authSource: null };
}

export function hostHasProviderAccountsConfig(): boolean {
  return loadProviderAccountsConfig() !== null;
}

export function hostIsAccountExhaustedLocal(label: string): boolean {
  return isAccountExhausted(label, { ledger: loadExhaustionLedger() });
}
