/**
 * Fail-open Claude Code identity probe via `claude auth status --json`.
 * Complements CodexBar (which is often rate-limited / incomplete for Claude).
 * Never tokens or credential paths — email + plan only.
 */

import { spawn } from 'node:child_process';

import { deriveAuthHealth, type NativeAccountAuthHealth } from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';
import { execOnSlot, isLocal } from '../core/exec.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  email: string | null;
  /** e.g. max, pro, team — maps to loginMethod in the UI. */
  subscriptionType: string | null;
  authMethod: string | null;
  orgId?: string | null;
  orgName: string | null;
  loginExpiresAt?: string | null;
  authHealth?: NativeAccountAuthHealth;
  error?: string;
}

const EMPTY: ClaudeAuthStatus = {
  loggedIn: false,
  email: null,
  subscriptionType: null,
  authMethod: null,
  orgId: null,
  orgName: null,
  loginExpiresAt: null,
};

function parseLoginExpiresAt(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function trimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseTrailingJsonObject(
  trimmed: string,
): { row: Record<string, unknown> } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    const start = trimmed.lastIndexOf('{');
    if (start < 0) return { error: 'unparseable' };
    try {
      data = JSON.parse(trimmed.slice(start));
    } catch {
      return { error: 'unparseable' };
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { error: 'empty-row' };
  }
  return { row: data as Record<string, unknown> };
}

/** Parse `claude auth status --json` stdout (tokens never present). */
export function parseClaudeAuthStatusJson(stdout: string, nowMs = Date.now()): ClaudeAuthStatus {
  const trimmed = stdout.trim();
  if (!trimmed) return { ...EMPTY, error: 'empty-output' };
  const parsed = parseTrailingJsonObject(trimmed);
  if ('error' in parsed) return { ...EMPTY, error: parsed.error };
  const { row } = parsed;
  const loggedIn = row.loggedIn === true;
  const loginExpiresAt = loggedIn ? parseLoginExpiresAt(row.loginExpiresAt) : null;
  const authHealth = deriveAuthHealth(
    { login: loggedIn ? 'authenticated' : 'signed-out', loginExpiresAt },
    nowMs,
  );
  if (!loggedIn) {
    return { ...EMPTY, ...(authHealth ? { authHealth } : {}) };
  }
  return {
    loggedIn: true,
    email: trimmedString(row.email),
    subscriptionType: trimmedString(row.subscriptionType),
    authMethod: trimmedString(row.authMethod),
    orgId: trimmedString(row.orgId),
    orgName: trimmedString(row.orgName),
    loginExpiresAt,
    ...(authHealth ? { authHealth } : {}),
  };
}

/** Human plan line for Setup UI — e.g. "max · claude.ai". */
export function formatClaudeAuthLoginMethod(status: ClaudeAuthStatus): string | null {
  const parts: string[] = [];
  if (status.subscriptionType) parts.push(status.subscriptionType);
  if (status.authMethod) parts.push(status.authMethod);
  return parts.length ? parts.join(' · ') : null;
}

export function claudeSubscriptionSource(
  auth: ClaudeAuthStatus,
  usage: {
    accountEmail: string | null;
    usedPercent: number | null;
    remainingPercent: number | null;
    error?: string;
  },
): 'claude-auth' | 'codexbar' | 'error' | 'unsupported' {
  if (auth.email || auth.loggedIn) return 'claude-auth';
  if (usage.accountEmail || usage.usedPercent != null || usage.remainingPercent != null) {
    return 'codexbar';
  }
  return auth.error || usage.error ? 'error' : 'unsupported';
}

export function claudeSubscriptionError(
  accountEmail: string | null,
  authError: string | undefined,
  usageError: string | undefined,
): string | undefined {
  if (!accountEmail && (authError || usageError)) {
    return [authError, usageError].filter(Boolean).join('; ');
  }
  return accountEmail ? undefined : usageError;
}

function spawnClaudeAuthLocal(
  claudeBin: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    // stdin ignore: `claude auth status` can block reading a non-TTY stdin.
    const child = spawn(claudeBin, ['auth', 'status', '--json'], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (exitCode: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: stderr || errMsg || '',
        exitCode,
      });
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(null, 'timeout');
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish(null, code === 'ENOENT' ? 'claude not found' : err.message);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * Probe Claude auth on the slot host. Fail-open — never throws for missing CLI / not logged in.
 */
export async function probeClaudeAuthStatus(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  timeoutMs?: number;
}): Promise<ClaudeAuthStatus> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const claudeBin = options.vars.claudePath?.trim() || 'claude';

  try {
    if (isLocal(options.vars.host, options.vars.machine)) {
      const result = await spawnClaudeAuthLocal(claudeBin, timeoutMs);
      if (!result.stdout.trim()) {
        return {
          ...EMPTY,
          error: result.stderr || (result.exitCode === null ? 'spawn-failed' : 'empty-output'),
        };
      }
      return parseClaudeAuthStatusJson(result.stdout);
    }

    const binExpr = claudeBin === 'claude' ? 'claude' : shellExpressionForRemotePath(claudeBin);
    // stdin from /dev/null so remote claude doesn't hang.
    const cmd = `${binExpr} auth status --json </dev/null`;
    const result = await execOnSlot(options.vars, cmd, { timeout: timeoutMs });
    if (!result.stdout.trim()) {
      return {
        ...EMPTY,
        error:
          result.stderr?.trim() ||
          (result.exitCode !== 0 ? `exit ${result.exitCode}` : 'empty-output'),
      };
    }
    return parseClaudeAuthStatusJson(result.stdout);
  } catch (err) {
    return {
      ...EMPTY,
      error: (err as Error).message || 'probe-failed',
    };
  }
}
