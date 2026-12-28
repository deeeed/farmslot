import type {
  NativeApprovalMode,
  NativeAttachmentKind,
  NativeAttachmentMime,
  NativeContextCompactionEvidence,
  NativeResultSchema,
  NativeSessionAdvertisedCommand,
  NativeSessionCapabilities,
  NativeSessionEvent,
  NativeSessionQuotaReading,
  NativeSessionResponse,
  SafetyTier,
} from '@farmslot/protocol';

import type { NativeProcessSpawned } from './process.js';

export interface NativeAdapterAttachment {
  attachmentId: string;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  storedPath: string;
  sha256: string;
}

import type { ProcessIdentity } from './process-tree.js';
import type { NativeProcessSandbox } from './review-sandbox.js';
import type { NativeWorkerFilesystemPolicy } from './worker-launch.js';

export type NativeEventInput = Omit<
  NativeSessionEvent,
  'sequence' | 'at' | 'sessionId' | 'generation' | 'response'
>;
export interface NativeAdapterOptions {
  skillInstructions?: string;
  cwd: string;
  onSpawn?: NativeProcessSpawned;
  onProcessSnapshot?: (snapshot: ProcessIdentity[]) => void;
  onCommands?: (commands: NativeSessionAdvertisedCommand[]) => void;
  signal?: AbortSignal;
  executable: string;
  model?: string;
  mode?: 'default' | 'plan';
  resultSchema?: NativeResultSchema;
  resumeSessionId?: string;
  /** Authorized by an explicit `native.session.switchProfile` transition; passes `--allow-account-switch` to Claude. */
  allowAccountSwitch?: boolean;
  env?: NodeJS.ProcessEnv;
  effort?: string;
  safetyTier?: SafetyTier;
  approvalPolicy?: 'never';
  /** Mutable standalone tool policy; worker launch policy remains independent. */
  approvalMode?: NativeApprovalMode;
  /** Removes the model's own question tool (modelQuestionsOffByRunner). */
  modelQuestions?: 'off';
  /** Optional built-in harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string;
  /** Optional explicit override path for `@farmslot/pi-extension` entry file. */
  piExtensionPath?: string;
  filesystemPolicy?: NativeWorkerFilesystemPolicy;
  /** Non-secret env variable names that read-only Codex tool shells must inherit. */
  shellEnvironmentNames?: string[];
  /** Host-trusted directories readable without interactive prompts in sandboxed ask mode. */
  safeReadRoots?: readonly string[];
  processSandbox?: NativeProcessSandbox;
}
export interface NativeAdapterSession {
  nativeSessionId: string;
  /** Effective model ID confirmed by the native protocol, when reported. */
  model?: string;
  capabilities?: NativeSessionCapabilities;
  /** Slash commands and skills advertised by the native runner during startup or live updates. */
  availableCommands?: NativeSessionAdvertisedCommand[];
  send(text: string, commandId: string, attachments?: NativeAdapterAttachment[]): Promise<void>;
  /** No ordinary turn, task signal or source inspection is permitted during maintenance. */
  compact?(focus: string): Promise<NativeContextCompactionEvidence>;
  /** Quota read live under this session's own login; absent when the runner has no such read. */
  readQuota?(): Promise<Pick<NativeSessionQuotaReading, 'windows' | 'ordinaryUsageAllowed'>>;
  /** Changes only the next idle standalone turn. Never grants worker authority. */
  setApprovalMode?(mode: NativeApprovalMode): Promise<void>;
  /** Adds input to the running turn (`capabilities.steer`); rejects when the runner refuses it. */
  steer?(text: string, commandId: string, attachments?: NativeAdapterAttachment[]): Promise<void>;
  /** Whether `steer` can take a message right now. When false, the message waits in the queue. */
  canSteer?(): boolean;
  /**
   * When a steered message's `command.accepted` arrives. `reply` (default): when the runner
   * answers the steer request. `consumption`: when the runner takes the message in, which can be
   * after the turn it was sent to has ended, as the next turn.
   */
  steerAcceptance?: 'reply' | 'consumption';
  /** Async subagents are still running; interrupting the turn would cancel them. */
  hasRunningSubagents?(): boolean;
  respond(requestId: string, response: NativeSessionResponse): Promise<void>;
  /** Whether the runner still waits on this request after its turn ended (an async subagent's). */
  holdsRequest?(nativeId: string): boolean;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  /** Recheck the process owner's final tree after exit without sending signals. */
  verifyStoppedProcessTree?(): Promise<boolean>;
}
export interface NativeAdapterSkillDiscovery {
  roots: ReadonlyArray<'.agents/skills' | '.claude/skills'>;
  commandPrefix?: string;
}

export interface NativeAdapter {
  capabilities: NativeSessionCapabilities;
  /** Local skill directories this runner can invoke as slash commands (omitted when runner-only). */
  skillDiscovery?: NativeAdapterSkillDiscovery;
  /** A missing capability is unsupported, never a request for advisory prompt restrictions. */
  filesystemPolicyUnavailableReason?: (version: string) => string | undefined;
  /** Compatibility policy based on the native executable's version metadata. */
  workspaceResumeUnavailableReason?: (version: string) => string | undefined;
  resumeUnavailableReason?: (version: string) => string | undefined;
  start(
    options: NativeAdapterOptions,
    emit: (event: NativeEventInput) => void,
  ): Promise<NativeAdapterSession>;
}
