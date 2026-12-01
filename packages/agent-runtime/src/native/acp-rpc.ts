import type { NativeProcessExitEvidence } from '@farmslot/protocol';

import { JsonLineProcess } from './process.js';
import type { NativeAdapterOptions } from './types.js';

export type AcpObject = Record<string, unknown>;
/** A JSON object from a native protocol record (ACP, and Pi's RPC). */
export function acpObject(value: unknown): AcpObject {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a native protocol object');
  return value as AcpObject;
}
export function acpString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected an ACP string');
  return value;
}

export type AcpRequest = (method: string, params: AcpObject) => Promise<unknown>;

/** JSON-RPC error returned by an ACP server, retaining its structured protocol code and data. */
export class AcpRpcError extends Error {
  constructor(
    readonly code: unknown,
    message: string,
    readonly data?: unknown,
  ) {
    super(`ACP request failed (${String(code)}): ${message}`);
    this.name = 'AcpRpcError';
  }
}

/** A runner's headless sign-in: one fixed ACP auth method, or a pick among those it advertises. */
export type AcpAuthMethod = string | ((methods: AcpObject[]) => string | undefined);

/** The advertised auth method to authenticate with, or undefined when none is acceptable. */
export function selectAcpAuthMethod(
  advertised: unknown,
  wanted: AcpAuthMethod,
): string | undefined {
  if (!Array.isArray(advertised)) return undefined;
  const methods = advertised.map(acpObject);
  if (typeof wanted === 'function') return wanted(methods);
  return methods.some((method) => method.id === wanted) ? wanted : undefined;
}

/** Structured options are optional on older agents, but malformed declarations are errors. */
export function acpSessionConfigOptions(session: AcpObject): AcpObject[] {
  if (session.configOptions === undefined) return [];
  if (!Array.isArray(session.configOptions)) throw new Error('Invalid ACP session configuration');
  return session.configOptions.map(acpObject);
}

/** The values a session config option offers, or undefined when the runner has no such option. */
export function acpConfigChoices(session: AcpObject, id: string): string[] | undefined {
  const options = acpSessionConfigOptions(session).find((option) => option.id === id)?.options;
  return Array.isArray(options)
    ? options.map((option) => acpString(acpObject(option).value))
    : undefined;
}

/** Sets one session config option and returns the options the runner reports afterwards. */
export async function setAcpConfigOption(
  request: AcpRequest,
  sessionId: string,
  id: string,
  value: string,
  runner: string,
): Promise<AcpObject[]> {
  const result = acpObject(
    await request('session/set_config_option', { sessionId, configId: id, value }),
  );
  if (!Array.isArray(result.configOptions))
    throw new Error(`${runner} did not confirm model settings`);
  return result.configOptions.map(acpObject);
}

/** ACP uses JSON-RPC 2.0; a prompt response may take the entire agent turn. */
export class AcpRpc {
  private process: JsonLineProcess;
  private nextId = 0;
  private pending = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer?: NodeJS.Timeout;
    }
  >();

  constructor(
    options: NativeAdapterOptions,
    args: string[],
    onMessage: (message: AcpObject) => void,
    onExit: (
      error: Error | undefined,
      stopped: boolean,
      evidence: NativeProcessExitEvidence,
    ) => void,
  ) {
    this.process = new JsonLineProcess(
      options.executable,
      args,
      options,
      (message) => {
        if (message.jsonrpc !== '2.0') throw new Error('Expected ACP JSON-RPC 2.0');
        const pending =
          typeof message.id === 'string' && !message.method
            ? this.pending.get(message.id)
            : undefined;
        if (!pending) {
          onMessage(message);
          return;
        }
        const error = message.error === undefined ? undefined : acpObject(message.error);
        const failure = error
          ? new AcpRpcError(error.code, acpString(error.message), error.data)
          : undefined;
        this.pending.delete(message.id as string);
        clearTimeout(pending.timer);
        if (failure) pending.reject(failure);
        else pending.resolve(message.result);
      },
      (error, stopped, evidence) => {
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error ?? new Error('ACP process closed'));
        }
        this.pending.clear();
        onExit(error, stopped, evidence);
      },
    );
  }

  request(method: string, params: unknown, timeoutMs: number | null = 30_000): Promise<unknown> {
    const id = `farmslot-acp-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`ACP request timed out: ${method}; acceptance is unknown`));
            }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  write(message: AcpObject): void {
    this.process.write({ jsonrpc: '2.0', ...message });
  }
  close(): Promise<void> {
    return this.process.close();
  }
}
