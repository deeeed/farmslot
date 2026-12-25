/**
 * Per-runner runtime status + subscription surface (ADR-023 / ADR-032).
 *
 * Callers that need runtime facts about a worker (context %, active subscription,
 * account bind for rotation) use this interface instead of branching on runner id.
 *
 * - Static launch capabilities stay on {@link RunnerDefinition} in registry.ts
 * - Tmux remains the TUI I/O channel; this provider is host/runtime facts + bind
 * - Fail-open for optional tools (CodexBar, missing statusline)
 */

import { observeAntigravityAccount } from '@farmslot/agent-runtime/native/antigravity';
import {
  canonicalAccountIdentity,
  type NativeAccountAuthHealth,
  type NativeAccountObservation,
  type ProviderUsageWindow,
  providerUsageWindows,
  type RunnerAccountInspection,
  type RunnerAccountInventory,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { SSH_INTERACTIVE_CONNECT_SHELL_OPTIONS } from '../core/ssh-options.js';
import { shellQuote } from '../core/tmux.js';
import { type ConnectedNode, getNode } from '../fleet/machine-registry.js';

import { probeOpenCodeAccounts, probePiAccounts } from './account-inventory.js';
import {
  claudeSubscriptionError,
  claudeSubscriptionSource,
  formatClaudeAuthLoginMethod,
  probeClaudeAuthStatus,
} from './claude-auth-status.js';
import { claudeHookObservability } from './claude-observability.js';
import { formatCodexAuthLoginMethod, probeCodexAuthStatus } from './codex-auth-status.js';
import { probeCodexBarUsageForRunner, RUNNER_TO_CODEXBAR_PROVIDER } from './codexbar-usage.js';
import { formatCursorAuthLoginMethod, probeCursorAuthStatus } from './cursor-auth-status.js';
import { formatGrokAuthLoginMethod, probeGrokAuthStatus } from './grok-auth-status.js';
import {
  hostGetActiveProfile,
  hostIdentityInspectionCommand,
  hostListEligibleLabels,
  hostResolveProviderAccount,
  hostSelectProviderAccount,
} from './provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL, type ResolvedProviderAccount } from './provider-accounts.js';
import { normalizeRunner } from './registry.js';
import { observeRemoteRunnerAccount } from './remote-runner-account.js';

export type { ResolvedProviderAccount };

export type RunnerSubscriptionSource =
  | 'farmslot-bind'
  | 'active-profile'
  | 'ambient'
  | 'codexbar'
  | 'claude-auth'
  | 'grok-auth'
  | 'codex-auth'
  | 'cursor-auth'
  | 'antigravity-auth'
  | 'runner-inventory'
  | 'unsupported'
  | 'error';

/**
 * Source outcome of one retained subscription component. A fulfilled probe that
 * reports an error is `failed`; a missing runner or empty login is `absent`.
 */
export type RunnerComponentOutcome = 'observed' | 'absent' | 'failed';

// Fixed leaf tokens for an uninstalled CLI/CodexBar or a definitively empty account store.
const ABSENT_PROBE_ERRORS = new Set([
  'no-codexbar-provider',
  'codexbar not found',
  'claude not found',
  'codex not found',
  'cursor-agent not found',
  'agy not found',
  'auth-file-missing',
  'not-logged-in',
  'not-installed',
  'Runner executable unavailable',
]);

function probeOutcome(error: string | undefined): RunnerComponentOutcome {
  if (!error) return 'observed';
  return ABSENT_PROBE_ERRORS.has(error) || /command not found|^exit[ -]127$/.test(error)
    ? 'absent'
    : 'failed';
}

/** Active subscription for one runner on one execution host. */
export interface RunnerActiveSubscription {
  runner: string;
  inventory?: RunnerAccountInventory;
  /** Farmslot operator label when bind is supported; null otherwise. */
  accountLabel: string | null;
  /** Absolute auth path when bind is supported and resolved. */
  authPath?: string | null;
  /** Email / identity from CodexBar (or null when unknown). */
  accountEmail: string | null;
  /** Canonical account identity (`<runner>:<orgId|email>`) when reported. */
  accountIdentity?: string | null;
  /** ISO timestamp when the active login expires, when reported. */
  loginExpiresAt?: string | null;
  /** Auth health derived from login state and `loginExpiresAt`. */
  authHealth?: NativeAccountAuthHealth;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
  /** Primary/secondary windows from the CodexBar fallback; native seats override. */
  windows?: ProviderUsageWindow[];
  loginMethod: string | null;
  source: RunnerSubscriptionSource;
  supportsAccountBinding: boolean;
  codexBarProviderId: string | null;
  error?: string;
  /** Identity: label/email/login method/inventory. Quota: usage percentages and reset. */
  outcome: { identity: RunnerComponentOutcome; quota: RunnerComponentOutcome };
}

export interface ResolveAccountForSlotOptions {
  slotId: string;
  /** Forced label (failover rebind). */
  forcedLabel?: string | null;
  machineId?: string;
}

export interface AccountBindSpec {
  /** Farmslot label to stamp on the run / pass to install. */
  accountLabel: string;
  /** Absolute credential path for installers that need it (tests / overrides). */
  authPath: string | null;
  /** Launch-command option key currently used for codex home install. */
  launchAccountLabel: string | null;
}

/**
 * Generic runtime surface for a runner. Lives next to RunnerDefinition so any
 * code that needs runtime info calls a typed interface instead of switching on id.
 *
 * Adding a field: extend this interface, implement on every provider (null/false
 * defaults OK), and let callers null-check.
 */
export interface RunnerStatusProvider {
  readonly runnerId: string;
  readonly providerId?: string;
  accountInspection?(
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    inventory: RunnerAccountInventory,
  ): RunnerAccountInspection | undefined;
  /** Multiple provider credentials in the runner's default host configuration. */
  getAccountInventory?(
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
  ): Promise<RunnerAccountInventory>;

  /** Can farmslot rebind credentials for this runner (rotation)? */
  readonly supportsAccountBinding: boolean;

  /** CodexBar provider id for usage/identity mirror, or null. */
  readonly codexBarProviderId: string | null;

  /** Current context-window utilization percentage (0-100). Null when unknown. */
  getContextPct(
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    target: string,
  ): Promise<number | null>;

  /**
   * Active subscription on the host that owns `vars`.
   * Fail-open — never throws for missing CodexBar / unknown identity.
   */
  getActiveSubscription(
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    options?: { machineId?: string },
  ): Promise<RunnerActiveSubscription>;

  /**
   * Resolve which account a slot should launch under.
   * Throws when binding is unsupported or label is unknown (loud failure).
   */
  resolveAccountForSlot?(
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    options: ResolveAccountForSlotOptions,
  ): Promise<ResolvedProviderAccount>;

  /**
   * Build launch/install bind parameters for a resolved account.
   * Used by dispatch so launch-command stays runner-agnostic for bind opts.
   */
  buildAccountBindSpec?(account: ResolvedProviderAccount): AccountBindSpec;

  /**
   * Ordered failover candidate labels for this runner on the host.
   * Empty when supportsAccountBinding is false.
   */
  listFailoverCandidates?(
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    options?: { exclude?: string[] },
  ): Promise<string[]>;
}

// ─── Shared CodexBar helper ───

async function codexBarFields(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  useLoginArgv?: boolean,
): Promise<{
  accountEmail: string | null;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
  windows?: ProviderUsageWindow[];
  loginMethod: string | null;
  error?: string;
}> {
  const probe = await probeCodexBarUsageForRunner({ vars, runner, useLoginArgv });
  return {
    accountEmail: probe.accountEmail,
    remainingPercent: probe.remainingPercent,
    usedPercent: probe.usedPercent,
    resetsAt: probe.resetsAt,
    ...(probe.windows?.length ? { windows: probe.windows } : {}),
    loginMethod: probe.loginMethod,
    ...(probe.error ? { error: probe.error } : {}),
  };
}

function quotaFields(usage: Awaited<ReturnType<typeof codexBarFields>>) {
  const { remainingPercent, usedPercent, resetsAt, windows } = usage;
  return { remainingPercent, usedPercent, resetsAt, ...(windows ? { windows } : {}) };
}

// ─── Claude (ctx% + claude auth status identity + CodexBar quota; no bind) ───

const claudeStatusProvider: RunnerStatusProvider = {
  runnerId: 'claude',
  providerId: 'anthropic',
  accountInspection: (vars) => ({
    command: `${shellExpressionForRemotePath(vars.claudePath || 'claude')} auth status --json`,
    description: 'Claude account identity and login method',
  }),
  supportsAccountBinding: false,
  codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.claude ?? null,

  async getContextPct(vars, _target) {
    try {
      const reading = await claudeHookObservability.getContextPct(vars, _target);
      if (reading) return reading.value;
    } catch (error) {
      console.warn(
        `[runner-observability] statusline ctxPct read failed for ${vars.slotId}: ${(error as Error).message}`,
      );
    }
    return null;
  },

  async getActiveSubscription(vars) {
    // Prefer `claude auth status` for email/plan (reliable). CodexBar may add quota
    // when healthy; rate-limit / OAuth probe failures must not blank the seat.
    const [auth, usage] = await Promise.all([
      probeClaudeAuthStatus({ vars }),
      codexBarFields(vars, 'claude'),
    ]);
    if (auth.authHealth === 'signed_out') {
      return {
        runner: 'claude',
        accountLabel: null,
        accountEmail: null,
        loginExpiresAt: null,
        authHealth: 'signed_out',
        remainingPercent: null,
        usedPercent: null,
        resetsAt: null,
        loginMethod: null,
        source: 'claude-auth',
        supportsAccountBinding: false,
        codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.claude ?? null,
        outcome: { identity: 'observed', quota: 'absent' },
      };
    }
    const accountEmail = auth.email ?? usage.accountEmail;
    const accountIdentity = canonicalAccountIdentity('claude', {
      organizationId: auth.orgId,
      email: accountEmail,
    });
    const hasIdentity = Boolean(
      accountEmail || auth.loggedIn || usage.usedPercent != null || usage.remainingPercent != null,
    );
    const error = claudeSubscriptionError(accountEmail, auth.error, usage.error);
    return {
      runner: 'claude',
      accountLabel: hasIdentity ? AMBIENT_ACCOUNT_LABEL : null,
      accountEmail,
      ...(accountIdentity ? { accountIdentity } : {}),
      ...(auth.loginExpiresAt !== undefined ? { loginExpiresAt: auth.loginExpiresAt } : {}),
      ...(auth.authHealth ? { authHealth: auth.authHealth } : {}),
      ...quotaFields(usage),
      loginMethod: formatClaudeAuthLoginMethod(auth) ?? usage.loginMethod,
      source: claudeSubscriptionSource(auth, usage),
      supportsAccountBinding: false,
      codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.claude ?? null,
      ...(error ? { error } : {}),
      outcome: {
        identity: auth.loggedIn || accountEmail ? 'observed' : probeOutcome(auth.error),
        quota: probeOutcome(usage.error),
      },
    };
  },
};

// ─── Codex (bind + rotation + CodexBar) ───

const codexStatusProvider: RunnerStatusProvider = {
  runnerId: 'codex',
  providerId: 'openai',
  accountInspection: (vars) => ({
    command: hostIdentityInspectionCommand(vars, 'codex'),
    description: 'Saved Codex account identity; no tokens',
  }),
  supportsAccountBinding: true,
  codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.codex ?? null,

  async getContextPct() {
    return null;
  },

  async getActiveSubscription(vars, options) {
    const machineId = options?.machineId ?? vars.machine;
    let accountLabel: string | null = null;
    let authPath: string | null = null;
    let source: RunnerSubscriptionSource = 'ambient';
    let bindError: string | undefined;
    try {
      const active = await hostGetActiveProfile({ vars, provider: 'codex' });
      const resolved = await hostResolveProviderAccount({
        vars,
        slotId: `__machine__${machineId}`,
        provider: 'codex',
        forcedLabel: active,
      });
      accountLabel = resolved.label;
      authPath = resolved.authPath;
      source = active ? 'active-profile' : resolved.ambient ? 'ambient' : 'farmslot-bind';
    } catch (err) {
      bindError = (err as Error).message;
      source = 'error';
    }
    // CodexBar for quota/email when healthy; native auth.json / login status as identity fallback.
    const [usage, native] = await Promise.all([
      codexBarFields(vars, 'codex'),
      probeCodexAuthStatus({ vars }),
    ]);
    const accountEmail = usage.accountEmail ?? native.email;
    const loginMethod = usage.loginMethod ?? formatCodexAuthLoginMethod(native);
    // Bind source stays authoritative when we have a label; mark codex-auth only if
    // identity came solely from native probe and bind path stayed ambient.
    if (source === 'ambient' && !usage.accountEmail && (native.email || native.loggedIn)) {
      source = 'codex-auth';
    }
    const error =
      bindError ??
      (!accountEmail && usage.error && !native.email
        ? [usage.error, native.error].filter(Boolean).join('; ') || usage.error
        : usage.error && accountEmail
          ? undefined
          : !accountEmail
            ? native.error
            : undefined);
    return {
      runner: 'codex',
      accountLabel,
      authPath,
      accountEmail,
      ...quotaFields(usage),
      loginMethod,
      source,
      supportsAccountBinding: true,
      codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.codex ?? null,
      ...(error ? { error } : {}),
      outcome: {
        identity: bindError
          ? 'failed'
          : native.loggedIn || accountEmail
            ? 'observed'
            : probeOutcome(native.error),
        quota: probeOutcome(usage.error),
      },
    };
  },

  async resolveAccountForSlot(vars, options) {
    return hostResolveProviderAccount({
      vars,
      slotId: options.slotId,
      provider: 'codex',
      forcedLabel: options.forcedLabel,
    });
  },

  buildAccountBindSpec(account) {
    return {
      accountLabel: account.label,
      authPath: account.authPath,
      launchAccountLabel: account.label,
    };
  },

  async listFailoverCandidates(vars, options) {
    const listed = await hostListEligibleLabels({
      vars,
      provider: 'codex',
      exclude: options?.exclude ?? [],
    });
    return listed.eligible;
  },
};

// ─── Grok (auth.json identity + CodexBar quota; no bind) ───

const grokStatusProvider: RunnerStatusProvider = {
  runnerId: 'grok',
  providerId: 'xai',
  accountInspection: (vars) => ({
    command: hostIdentityInspectionCommand(vars, 'grok'),
    description: 'Saved Grok account identity; no tokens',
  }),
  supportsAccountBinding: false,
  codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.grok ?? null,

  async getContextPct() {
    return null;
  },

  async getActiveSubscription(vars) {
    // Prefer ~/.grok/auth.json email (CLI has no auth-status JSON). CodexBar for quota.
    const [auth, usage] = await Promise.all([
      probeGrokAuthStatus({ vars }),
      codexBarFields(vars, 'grok'),
    ]);
    const accountEmail = auth.email ?? usage.accountEmail;
    const loginMethod = formatGrokAuthLoginMethod(auth) ?? usage.loginMethod;
    const hasIdentity = Boolean(
      accountEmail || auth.loggedIn || usage.usedPercent != null || usage.remainingPercent != null,
    );
    let source: RunnerSubscriptionSource = 'unsupported';
    if (auth.email || auth.loggedIn) source = 'grok-auth';
    else if (usage.accountEmail || usage.usedPercent != null || usage.remainingPercent != null) {
      source = 'codexbar';
    } else if (auth.error || usage.error) {
      source = 'error';
    }
    const error =
      !accountEmail && (auth.error || usage.error)
        ? [auth.error, usage.error].filter(Boolean).join('; ')
        : usage.error && accountEmail
          ? undefined
          : usage.error;
    return {
      runner: 'grok',
      accountLabel: hasIdentity ? AMBIENT_ACCOUNT_LABEL : null,
      accountEmail,
      ...quotaFields(usage),
      loginMethod,
      source,
      supportsAccountBinding: false,
      codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.grok ?? null,
      ...(error ? { error } : {}),
      outcome: {
        identity: auth.loggedIn || accountEmail ? 'observed' : probeOutcome(auth.error),
        quota: probeOutcome(usage.error),
      },
    };
  },
};

// ─── Cursor (cursor-agent status + CodexBar quota) ───

const cursorStatusProvider: RunnerStatusProvider = {
  runnerId: 'cursor',
  providerId: 'cursor',
  accountInspection: (vars) => ({
    command: `${shellExpressionForRemotePath(vars.cursorPath || 'cursor-agent')} status --format json`,
    description: 'Cursor login status and account identity',
  }),
  supportsAccountBinding: false,
  codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.cursor ?? null,

  async getContextPct() {
    return null;
  },

  async getActiveSubscription(vars) {
    const connected = isLocal(vars.host, vars.machine) ? undefined : getNode(vars.machine);
    const node = connected?.observationCapabilities?.runnerAccounts === 1 ? connected : undefined;
    const [auth, usage] = await Promise.all([
      node ? observeCursorHostAccount(node, vars.cursorPath) : probeCursorAuthStatus({ vars }),
      codexBarFields(vars, 'cursor', node !== undefined),
    ]);
    const accountEmail = auth.email ?? usage.accountEmail;
    const loginMethod = usage.loginMethod ?? formatCursorAuthLoginMethod(auth);
    const hasIdentity = Boolean(
      accountEmail || auth.loggedIn || usage.usedPercent != null || usage.remainingPercent != null,
    );
    let source: RunnerSubscriptionSource = 'unsupported';
    if (auth.email || auth.loggedIn) source = 'cursor-auth';
    else if (usage.accountEmail || usage.usedPercent != null || usage.remainingPercent != null) {
      source = 'codexbar';
    } else if (auth.error || usage.error) {
      source = 'error';
    }
    const error =
      !accountEmail && (auth.error || usage.error)
        ? [auth.error, usage.error].filter(Boolean).join('; ')
        : usage.error && accountEmail
          ? undefined
          : usage.error;
    return {
      runner: 'cursor',
      accountLabel: hasIdentity ? AMBIENT_ACCOUNT_LABEL : null,
      accountEmail,
      ...quotaFields(usage),
      loginMethod,
      source,
      supportsAccountBinding: false,
      codexBarProviderId: RUNNER_TO_CODEXBAR_PROVIDER.cursor ?? null,
      ...(error ? { error } : {}),
      outcome: {
        identity: auth.loggedIn || accountEmail ? 'observed' : probeOutcome(auth.error),
        quota: probeOutcome(usage.error),
      },
    };
  },
};

/**
 * Per-runner status provider registry. Runners without an entry expose no
 * runtime status surface; {@link getRunnerStatusProvider} returns null.
 */
function inventoryStatusProvider(
  runnerId: string,
  getAccountInventory: NonNullable<RunnerStatusProvider['getAccountInventory']>,
  accountInspection: NonNullable<RunnerStatusProvider['accountInspection']>,
): RunnerStatusProvider {
  return {
    runnerId,
    supportsAccountBinding: false,
    codexBarProviderId: null,
    getAccountInventory,
    accountInspection,
    async getContextPct() {
      return null;
    },
    async getActiveSubscription() {
      // A multi-provider runner has no single host-wide active subscription.
      return {
        runner: runnerId,
        accountLabel: null,
        accountEmail: null,
        remainingPercent: null,
        usedPercent: null,
        resetsAt: null,
        loginMethod: null,
        source: 'unsupported',
        supportsAccountBinding: false,
        codexBarProviderId: null,
        // getHostRunnerSubscriptions derives identity from the inventory probe.
        outcome: { identity: 'absent', quota: 'absent' },
      };
    },
  };
}

export function mapAntigravityObservationToSubscription(
  obs: NativeAccountObservation,
): RunnerActiveSubscription {
  if (obs.login === 'authenticated') {
    // Node-reported windows cross a trust boundary: re-project them.
    const windows = providerUsageWindows(obs.quota?.windows);
    const tightest = [...windows]
      .filter((window) => window.remainingPercent !== null)
      .sort((a, b) => (a.remainingPercent ?? 0) - (b.remainingPercent ?? 0))[0];
    return {
      runner: 'antigravity',
      accountLabel: AMBIENT_ACCOUNT_LABEL,
      accountEmail: obs.identity?.email ?? null,
      // Legacy single-value fields describe the window the operator runs out of first.
      remainingPercent: tightest?.remainingPercent ?? null,
      usedPercent: tightest?.usedPercent ?? null,
      resetsAt: tightest?.resetsAt ?? null,
      ...(windows.length ? { windows } : {}),
      loginMethod: obs.version ? `agy ${obs.version}` : 'agy',
      source: 'antigravity-auth',
      supportsAccountBinding: false,
      codexBarProviderId: null,
      // A failed read keeps the last sample (stale); agy without `usage` has no quota at all.
      outcome: {
        identity: 'observed',
        quota: windows.length ? 'observed' : obs.quotaError === 'read-failed' ? 'failed' : 'absent',
      },
    };
  }
  if (!obs.installed || obs.reason === 'not-installed') {
    return {
      runner: 'antigravity',
      accountLabel: null,
      accountEmail: null,
      remainingPercent: null,
      usedPercent: null,
      resetsAt: null,
      loginMethod: null,
      source: 'error',
      supportsAccountBinding: false,
      codexBarProviderId: null,
      error: 'agy not found',
      outcome: { identity: 'absent', quota: 'absent' },
    };
  }
  if (obs.login === 'signed-out') {
    return {
      runner: 'antigravity',
      accountLabel: null,
      accountEmail: null,
      remainingPercent: null,
      usedPercent: null,
      resetsAt: null,
      loginMethod: null,
      source: 'error',
      supportsAccountBinding: false,
      codexBarProviderId: null,
      error: 'not-logged-in',
      outcome: { identity: 'absent', quota: 'absent' },
    };
  }
  // Launcher/runtime failures, timeouts, malformed responses, and unconfirmed cleanup
  // never infer signed-out or missing binary: classify as failed so last observed login is retained.
  return {
    runner: 'antigravity',
    accountLabel: null,
    accountEmail: null,
    remainingPercent: null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: 'error',
    supportsAccountBinding: false,
    codexBarProviderId: null,
    error: obs.reason ?? 'status-unavailable',
    outcome: { identity: 'failed', quota: 'absent' },
  };
}

async function observeCursorHostAccount(node: ConnectedNode, executable?: string) {
  const result = await observeRemoteRunnerAccount(node, 'cursor', executable);
  const observation = result.observation;
  return {
    loggedIn: observation?.login === 'authenticated',
    email: observation?.identity?.email ?? null,
    displayName: null,
    error:
      observation?.login === 'authenticated'
        ? undefined
        : observation?.login === 'signed-out'
          ? 'not-logged-in'
          : (result.error ?? observation?.reason ?? 'status-unavailable'),
  };
}

function antigravityFailedSubscription(error: string): RunnerActiveSubscription {
  return {
    runner: 'antigravity',
    accountLabel: null,
    accountEmail: null,
    remainingPercent: null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: 'error',
    supportsAccountBinding: false,
    codexBarProviderId: null,
    error,
    outcome: { identity: 'failed', quota: 'absent' },
  };
}

const antigravityStatusProvider: RunnerStatusProvider = {
  runnerId: 'antigravity',
  providerId: 'google',
  accountInspection: (vars) => ({
    command: `${shellExpressionForRemotePath(vars.antigravityPath || 'agy')} models`,
    description: 'Antigravity models available to this host login; requires authentication',
  }),
  supportsAccountBinding: false,
  codexBarProviderId: null,

  async getContextPct() {
    return null;
  },

  async getActiveSubscription(vars) {
    if (isLocal(vars.host, vars.machine)) {
      const obs = await observeAntigravityAccount({
        cwd: '/',
        ...(vars.antigravityPath ? { executable: vars.antigravityPath } : {}),
        env: { ...process.env, ...vars.machineEnv },
        quota: true,
      });
      return mapAntigravityObservationToSubscription(obs);
    }
    const node = getNode(vars.machine);
    if (!node) {
      return antigravityFailedSubscription('node-not-connected');
    }
    const result = await observeRemoteRunnerAccount(
      node,
      'antigravity',
      vars.antigravityPath,
      vars.machineEnv,
      undefined,
      true,
    );
    return result.observation
      ? mapAntigravityObservationToSubscription(result.observation)
      : antigravityFailedSubscription(result.error);
  },
};

export const KNOWN_RUNNER_STATUS_PROVIDERS: Record<string, RunnerStatusProvider> = {
  codex: codexStatusProvider,
  claude: claudeStatusProvider,
  grok: grokStatusProvider,
  cursor: cursorStatusProvider,
  pi: inventoryStatusProvider('pi', probePiAccounts, (vars, inventory) =>
    inventory.accounts.length
      ? {
          command: inventory.accounts
            .map(
              (a) =>
                `${shellExpressionForRemotePath(vars.piPath || 'pi')} auth check --provider ${shellQuote(a.provider)} --json --no-refresh`,
            )
            .join('\n'),
          description:
            'Check each saved Pi provider without refreshing credentials; Pi does not report an email',
        }
      : undefined,
  ),
  opencode: inventoryStatusProvider('opencode', probeOpenCodeAccounts, (vars) => ({
    command: `${shellExpressionForRemotePath(vars.opencodePath || 'opencode')} auth list`,
    description:
      'List saved OpenCode providers; credential presence does not verify account identity',
  })),
  antigravity: antigravityStatusProvider,
};

/** Runners shown on the machine Accounts panel (ordered). */
export const FLEET_SUBSCRIPTION_RUNNERS = Object.keys(KNOWN_RUNNER_STATUS_PROVIDERS);

export function accountInspectionForHost(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  inspection: RunnerAccountInspection,
): RunnerAccountInspection {
  // Only configuration directories are safe to copy. Never embed pool API keys
  // or tokens, even when launch uses those environment variables.
  const names = [
    'PI_CODING_AGENT_DIR',
    'XDG_DATA_HOME',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CODEX_HOME',
  ];
  const env = names
    .filter((name) => vars.machineEnv?.[name])
    .map((name) => `export ${name}=${shellQuote(vars.machineEnv![name])}`)
    .join('\n');
  const command = ['cd "$HOME"', env, inspection.command].filter(Boolean).join('\n');
  return {
    ...inspection,
    command: isLocal(vars.host, vars.machine)
      ? command
      : `ssh ${SSH_INTERACTIVE_CONNECT_SHELL_OPTIONS} ${shellQuote(vars.sshTarget)} ${shellQuote(command)}`,
  };
}

export function subscriptionInventory(
  sub: RunnerActiveSubscription,
  provider: string,
): RunnerAccountInventory {
  const known = Boolean(sub.accountEmail || sub.accountLabel);
  return {
    scope: 'host-default',
    status: known ? 'available' : sub.source === 'error' ? 'unavailable' : 'unsupported',
    accounts: known
      ? [
          {
            id: sub.accountLabel ?? 'ambient',
            provider,
            ...(sub.accountLabel ? { label: sub.accountLabel } : {}),
            ...(sub.accountEmail ? { email: sub.accountEmail } : {}),
            // A cached identity/binding alone cannot prove current authentication.
            status: 'configured',
            authType: 'unknown',
            source: 'native-status',
          },
        ]
      : [],
  };
}

export function getRunnerStatusProvider(runnerId?: string | null): RunnerStatusProvider | null {
  if (!runnerId) return null;
  const norm = normalizeRunner(runnerId);
  return KNOWN_RUNNER_STATUS_PROVIDERS[norm] ?? null;
}

/**
 * Resolve active subscriptions for the standard fleet runner set on one host.
 * Parallel, fail-open per runner — uses {@link getRunnerStatusProvider} only.
 */
export async function getHostRunnerSubscriptions(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  options?: { machineId?: string; runners?: readonly string[] },
): Promise<RunnerActiveSubscription[]> {
  const runners = options?.runners ?? FLEET_SUBSCRIPTION_RUNNERS;
  return Promise.all(
    runners.map(async (runnerId) => {
      const provider = getRunnerStatusProvider(runnerId);
      if (!provider) {
        return {
          runner: runnerId,
          accountLabel: null,
          accountEmail: null,
          remainingPercent: null,
          usedPercent: null,
          resetsAt: null,
          loginMethod: null,
          source: 'unsupported' as const,
          supportsAccountBinding: false,
          codexBarProviderId: null,
          outcome: { identity: 'absent' as const, quota: 'absent' as const },
        };
      }
      const [sub, inventory] = await Promise.all([
        provider.getActiveSubscription(vars, { machineId: options?.machineId }),
        provider.getAccountInventory?.(vars),
      ]);
      const resolvedInventory =
        inventory ?? subscriptionInventory(sub, provider.providerId ?? runnerId);
      const inspection = provider.accountInspection?.(vars, resolvedInventory);
      if (inspection) resolvedInventory.inspection = accountInspectionForHost(vars, inspection);
      return {
        ...sub,
        ...(inventory && sub.source === 'unsupported'
          ? { source: 'runner-inventory' as const }
          : {}),
        inventory: resolvedInventory,
        ...(inventory
          ? {
              outcome: {
                ...sub.outcome,
                identity:
                  inventory.status === 'available'
                    ? ('observed' as const)
                    : inventory.status === 'unsupported'
                      ? ('absent' as const)
                      : probeOutcome(inventory.error ?? 'Account inventory unavailable'),
              },
            }
          : {}),
      };
    }),
  );
}

/**
 * Resolve account for dispatch when the runner supports binding.
 * Returns null when the runner cannot bind (caller skips rotation path).
 */
export async function resolveRunnerAccountForDispatch(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  runnerId: string;
  slotId: string;
  forcedLabel?: string | null;
  /** Labels already tried this run (failover). */
  exclude?: string[];
}): Promise<{ account: ResolvedProviderAccount; bind: AccountBindSpec } | null> {
  const provider = getRunnerStatusProvider(options.runnerId);
  if (!provider?.supportsAccountBinding) {
    return null;
  }
  // Host-local select applies exhaustion ledger + optional quota guard (not bare resolve).
  const account = await hostSelectProviderAccount({
    vars: options.vars,
    slotId: options.slotId,
    provider: 'codex',
    preferredLabel: options.forcedLabel,
    exclude: options.exclude,
  });
  const bind = provider.buildAccountBindSpec?.(account) ?? {
    accountLabel: account.label,
    authPath: account.authPath,
    launchAccountLabel: account.label,
  };
  return { account, bind };
}

/**
 * Next failover label via the runner's status provider, or null if none / unsupported.
 */
export async function listRunnerFailoverCandidates(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  runnerId: string;
  exclude?: string[];
}): Promise<string[]> {
  const provider = getRunnerStatusProvider(options.runnerId);
  if (!provider?.supportsAccountBinding || !provider.listFailoverCandidates) {
    return [];
  }
  return provider.listFailoverCandidates(options.vars, { exclude: options.exclude });
}

// ─── Debug helpers (ADR-032) ───

/**
 * ADR-032 Phase 3: debug-only helper — no production caller. Claude's context-% is sourced solely
 * from the Farmslot statusline JSON via {@link claudeHookObservability}; this pane regex is retained
 * for local diagnostics only.
 */
export function parseClaudeCtxPctFromPane(pane: string): number | null {
  if (!pane) return null;
  const matches = [...pane.matchAll(/\bctx:(\d{1,3})%/gi)];
  const last = matches[matches.length - 1];
  if (last) {
    const n = parseInt(last[1], 10);
    if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
  }
  return null;
}
