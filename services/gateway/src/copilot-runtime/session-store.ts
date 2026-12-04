import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { CopilotDangerousConfirmation, CopilotRuntimeSession } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';

export interface PersistedPendingRollover {
  fromSessionId: string;
  successorSessionId: string;
  reason: string;
  rolledOverAt: string;
  safetyTier: 'sandboxed' | 'dangerous';
  automatic: boolean;
  runner?: string;
  model?: string;
  effort?: string;
}

export interface PersistedHandoverBinding {
  ownerPrincipalId: string;
  successorSessionId: string;
}

export interface PersistedCopilotRuntime {
  schemaVersion: 1;
  session: CopilotRuntimeSession;
  nativeOwnerPrincipalId?: string;
  pendingNativeSessionId?: string;
  stoppedNativeSessionId?: string;
  /** Set true on explicit operator `copilot.stop()`, cleared on launch so disconnects never override an intentional stop. */
  operatorStopped?: boolean;
  /** Durably persisted before closing the retiring session so a crash mid-rollover finishes cleanly on startup. */
  pendingRollover?: PersistedPendingRollover;
  /** Binds HANDOVER.md strictly to the committed rotation's authorized owner and successor session. */
  handoverBinding?: PersistedHandoverBinding;
  approvedDangerousConfirmation?: CopilotDangerousConfirmation;
  approvedDangerousDirtyPaths?: string[];
}

export interface CopilotAuditRecord {
  id: string;
  ts: string;
  action:
    | 'start'
    | 'configure'
    | 'reconnect'
    | 'send'
    | 'abort'
    | 'stop'
    | 'checkout-transition'
    | 'soul-update'
    | 'memory-update'
    | 'auto-recovery'
    | 'rollover'
    | 'compact';
  runtimeId: string;
  safetyTier: string;
  checkout: string;
  branch: string;
  head: string;
  detail?: Record<string, unknown>;
}

const SECRET_KEY = /(?:secret|token|password|credential|authorization|api[_-]?key)/i;
const SECRET_VALUE = /(?:Bearer\s+\S+|(?:sk|ghp|github_pat|fs)_[A-Za-z0-9_-]{12,})/gi;

export function redactCopilotValue(value: unknown, key = ''): unknown {
  if (SECRET_KEY.test(key)) return '[REDACTED]';
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[REDACTED]');
  if (Array.isArray(value)) return value.map((item) => redactCopilotValue(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        redactCopilotValue(child, childKey),
      ]),
    );
  }
  return value;
}

function isValidPersistedConfirmation(value: unknown): value is CopilotDangerousConfirmation {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.fingerprint === 'string' &&
    record.fingerprint.length > 0 &&
    typeof record.typedPhrase === 'string' &&
    record.typedPhrase.length > 0 &&
    record.warningAcknowledged === true
  );
}

function isValidPendingRollover(value: unknown): value is PersistedPendingRollover {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.fromSessionId === 'string' &&
    record.fromSessionId.length > 0 &&
    typeof record.successorSessionId === 'string' &&
    record.successorSessionId.length > 0 &&
    typeof record.reason === 'string' &&
    typeof record.rolledOverAt === 'string' &&
    (record.safetyTier === 'sandboxed' || record.safetyTier === 'dangerous') &&
    typeof record.automatic === 'boolean' &&
    (record.runner === undefined || typeof record.runner === 'string') &&
    (record.model === undefined || typeof record.model === 'string') &&
    (record.effort === undefined || typeof record.effort === 'string')
  );
}

function isValidHandoverBinding(value: unknown): value is PersistedHandoverBinding {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.ownerPrincipalId === 'string' &&
    record.ownerPrincipalId.length > 0 &&
    typeof record.successorSessionId === 'string' &&
    record.successorSessionId.length > 0
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

export class CopilotRuntimeStore {
  readonly dir: string;
  readonly sessionPath: string;
  readonly auditPath: string;
  readonly rawTranscriptPath: string;
  readonly bootstrapPath: string;
  readonly soulPath: string;
  readonly memoryPath: string;
  readonly memoryConfigPath: string;
  readonly handoverPath: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(home?: string) {
    this.dir =
      home !== undefined
        ? path.join(home, 'copilot-runtime')
        : !process.env.FARMSLOT_HOME && isGatewayTestProcess(process.env, process.argv)
          ? isolatedTestPath('farmslot-test-copilot-runtime')
          : currentFarmPaths('gateway').state.copilotRuntime;
    this.sessionPath = path.join(this.dir, 'session.json');
    this.auditPath = path.join(this.dir, 'audit.jsonl');
    this.rawTranscriptPath = path.join(this.dir, 'tmux-transcript.log');
    this.bootstrapPath = path.join(this.dir, 'bootstrap.md');
    this.soulPath = path.join(this.dir, 'SOUL.md');
    this.memoryPath = path.join(this.dir, 'MEMORY.md');
    this.memoryConfigPath = path.join(this.dir, 'memory-config.json');
    this.handoverPath = path.join(this.dir, 'HANDOVER.md');
  }

  async ensure(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
  }

  async load(): Promise<PersistedCopilotRuntime | null> {
    try {
      const parsed = JSON.parse(
        await readFile(this.sessionPath, 'utf8'),
      ) as PersistedCopilotRuntime;
      if (parsed.schemaVersion !== 1 || !parsed.session?.runtimeId) {
        throw new Error(`Unsupported Co-Pilot runtime store at ${this.sessionPath}`);
      }
      // Old immutable transcripts remain on disk. They are never rebound as a native identity.
      for (const field of ['tmuxTarget', 'terminalWorker', 'transcriptId'])
        Reflect.deleteProperty(parsed.session, field);
      return {
        schemaVersion: 1,
        session: parsed.session,
        ...(parsed.nativeOwnerPrincipalId
          ? { nativeOwnerPrincipalId: parsed.nativeOwnerPrincipalId }
          : {}),
        ...(parsed.stoppedNativeSessionId
          ? { stoppedNativeSessionId: parsed.stoppedNativeSessionId }
          : {}),
        ...(parsed.pendingNativeSessionId
          ? { pendingNativeSessionId: parsed.pendingNativeSessionId }
          : {}),
        ...(parsed.operatorStopped === true ? { operatorStopped: true } : {}),
        ...(isValidPendingRollover(parsed.pendingRollover)
          ? { pendingRollover: { ...parsed.pendingRollover } }
          : {}),
        ...(isValidHandoverBinding(parsed.handoverBinding)
          ? { handoverBinding: { ...parsed.handoverBinding } }
          : {}),
        ...(isValidPersistedConfirmation(parsed.approvedDangerousConfirmation)
          ? {
              approvedDangerousConfirmation: {
                fingerprint: parsed.approvedDangerousConfirmation.fingerprint,
                typedPhrase: parsed.approvedDangerousConfirmation.typedPhrase,
                warningAcknowledged: true,
              },
            }
          : {}),
        ...(isStringArray(parsed.approvedDangerousDirtyPaths)
          ? { approvedDangerousDirtyPaths: [...parsed.approvedDangerousDirtyPaths] }
          : {}),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  save(record: PersistedCopilotRuntime): Promise<void> {
    const snapshot = redactCopilotValue(record);
    const write = async () => {
      await this.ensure();
      const temporaryPath = `${this.sessionPath}.tmp.${process.pid}.${randomUUID()}`;
      const file = await open(temporaryPath, 'w', 0o600);
      try {
        await file.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporaryPath, this.sessionPath);
      const directory = await open(this.dir, 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    };
    // A new explicit write may recover from a previous failed write; that caller still
    // received its error. Successful writes cannot overtake one another.
    this.writing = this.writing.then(write, write);
    return this.writing;
  }

  async writeBootstrap(content: string): Promise<void> {
    await this.ensure();
    const temporaryPath = `${this.bootstrapPath}.tmp.${process.pid}.${randomUUID()}`;
    await writeFile(temporaryPath, String(redactCopilotValue(content)), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(temporaryPath, this.bootstrapPath);
    await chmod(this.bootstrapPath, 0o600);
  }

  async appendAudit(record: CopilotAuditRecord): Promise<void> {
    await this.ensure();
    const redacted = redactCopilotValue(record);
    await appendFile(this.auditPath, `${JSON.stringify(redacted)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(this.auditPath, 0o600);
  }
}
