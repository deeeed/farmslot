import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { deriveAuthHealth, type NativeSeatQuota } from '@farmslot/protocol';

import {
  accountJsonCommand,
  accountObject,
  accountString,
  observeNativeAccount,
  signedOutAccount,
  unavailableAccount,
} from './account-common.js';
import { claudeGetUsageWindows, claudeSeatDirectory, readSeatQuota } from './account-quota.js';
import type { NativeAccountProbeOptions, NativeAccountState } from './account-types.js';
import { claudeHeadlessEnvironment } from './claude-headless.js';
import { JsonLineProcess } from './process.js';

const CLAUDE_USAGE_PROBE_TIMEOUT_MS = 8_000;
const CLAUDE_STREAM_ARGS = [
  '--print',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
];

export function claudeProfileEnvironment(
  directory: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const defaultDirectory = join(base.HOME || homedir(), '.claude');
  const canonicalDefault = existsSync(defaultDirectory)
    ? realpathSync(defaultDirectory)
    : resolve(defaultDirectory);
  // Either override selects a different native credential store, even for ~/.claude.
  if (directory === canonicalDefault) return {};
  return { CLAUDE_CONFIG_DIR: directory, CLAUDE_SECURESTORAGE_CONFIG_DIR: directory };
}

function parseLoginExpiresAt(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

export function claudeAccountState(value: unknown, nowMs = Date.now()): NativeAccountState {
  const status = accountObject(value);
  if (status.loggedIn === false) return { ...signedOutAccount(), authHealth: 'signed_out' };
  if (status.loggedIn !== true) return { ...unavailableAccount(), reason: 'malformed-status' };
  const email = accountString(status.email);
  const organizationId = accountString(status.orgId);
  const loginExpiresAt = parseLoginExpiresAt(status.loginExpiresAt);
  const authHealth = deriveAuthHealth({ login: 'authenticated', loginExpiresAt }, nowMs);
  const mode =
    status.authMethod === 'claude.ai'
      ? 'subscription'
      : status.authMethod === 'api_key'
        ? 'api'
        : ['bedrock', 'vertex', 'foundry'].includes(String(status.apiProvider))
          ? 'other'
          : 'unknown';
  return {
    login: 'authenticated',
    ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}),
    ...(authHealth ? { authHealth } : {}),
    mode,
    ...(email || organizationId
      ? { identity: { ...(email ? { email } : {}), ...(organizationId ? { organizationId } : {}) } }
      : {}),
    identityQuality: email ? 'display-only' : 'unavailable',
  };
}

/**
 * Bounded zero-token `get_usage` control probe over stream-json.
 * Never sends a user prompt; fails open to `undefined` on timeout, exit, or unsupported CLI.
 */
async function probeClaudeUsage(
  context: { cwd: string; executable: string; env: NodeJS.ProcessEnv },
  timeoutMs = CLAUDE_USAGE_PROBE_TIMEOUT_MS,
): Promise<NativeSeatQuota | undefined> {
  let resolveProbe!: (quota: NativeSeatQuota | undefined) => void;
  const done = new Promise<NativeSeatQuota | undefined>((resolve) => {
    resolveProbe = resolve;
  });
  let settled = false;
  const settle = (quota: NativeSeatQuota | undefined) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveProbe(quota);
  };
  let child: JsonLineProcess | undefined;
  const timer = setTimeout(() => settle(undefined), timeoutMs);
  try {
    child = new JsonLineProcess(
      context.executable,
      CLAUDE_STREAM_ARGS,
      { cwd: context.cwd, env: claudeHeadlessEnvironment(context.env) },
      (message) => {
        if (settled || message.type !== 'control_response') return;
        const response =
          message.response && typeof message.response === 'object'
            ? (message.response as Record<string, unknown>)
            : undefined;
        if (!response) return;
        if (response.request_id === 'farmslot-account-init') {
          if (response.subtype !== 'success') return settle(undefined);
          try {
            child?.write({
              type: 'control_request',
              request_id: 'farmslot-account-usage',
              request: { subtype: 'get_usage', skip_behaviors: true },
            });
          } catch {
            // Child closed before usage request could be written; fail open to cached seat quota.
            settle(undefined);
          }
          return;
        }
        if (response.request_id === 'farmslot-account-usage') {
          if (response.subtype !== 'success') return settle(undefined);
          const windows = claudeGetUsageWindows(response.response);
          settle(
            windows.length
              ? { windows, source: 'native-rpc', observedAt: new Date().toISOString() }
              : undefined,
          );
        }
      },
      () => settle(undefined),
    );
    child.write({
      type: 'control_request',
      request_id: 'farmslot-account-init',
      request: { subtype: 'initialize', hooks: null },
    });
    return await done;
  } catch {
    // Quota read is advisory and fails open to cached `rate_limit_event` seat quota.
    return undefined;
  } finally {
    clearTimeout(timer);
    if (child) {
      await child.close().catch((error: unknown) => {
        // Best-effort cleanup of the short-lived quota probe process.
        console.warn(
          `[native-account] claude usage probe cleanup warning: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }
}

export function observeClaudeAccount(options: NativeAccountProbeOptions) {
  return observeNativeAccount('claude', 'claude', options, async (context) => {
    const state = claudeAccountState(
      await accountJsonCommand(context.executable, ['auth', 'status', '--json'], context),
    );
    if (!options.quota || state.login !== 'authenticated') return state;
    const live = state.mode !== 'api' ? await probeClaudeUsage(context) : undefined;
    const quota = live ?? readSeatQuota('claude', claudeSeatDirectory(context.env));
    return quota ? { ...state, quota } : state;
  });
}
