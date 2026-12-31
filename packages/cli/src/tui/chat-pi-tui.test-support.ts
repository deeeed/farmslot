// Terminal, session and snapshot stand-ins shared by the chat TUI tests.
import assert from 'node:assert/strict';

import { stripTerminalSequences, type Terminal } from '@earendil-works/pi-tui';

import type {
  CopilotRuntimeSession,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionSubscribeResult,
} from '@farmslot/protocol';

import { type ChatPiTuiHandle, type ChatPiTuiOptions, startChatPiTui } from './chat-pi-tui.js';

export class VirtualTerminal implements Terminal {
  columns: number;
  rows: number;
  started = false;
  stopped = false;
  cursorVisible = true;
  writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 100, rows = 32) {
    this.columns = columns;
    this.rows = rows;
  }

  get kittyProtocolActive(): boolean {
    return false;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.started = true;
    this.stopped = false;
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.stopped = true;
    this.onInput = undefined;
    this.onResize = undefined;
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data);
  }

  moveBy(_lines: number): void {}

  hideCursor(): void {
    this.cursorVisible = false;
  }

  showCursor(): void {
    this.cursorVisible = true;
  }

  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(): void {}

  send(data: string): void {
    this.onInput?.(data);
  }

  type(text: string): void {
    for (const ch of text) {
      this.send(ch);
    }
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }
}

export function startTrackedChatPiTui(
  t: { after: (fn: () => void) => void },
  options: ChatPiTuiOptions,
): ChatPiTuiHandle {
  const handle = startChatPiTui(options);
  t.after(() => {
    handle.detach();
  });
  return handle;
}

export function screenText(handle: ChatPiTuiHandle): string {
  return stripTerminalSequences(handle.tui.getScreenLines().join('\n'));
}

export async function waitForScreen(
  handle: ChatPiTuiHandle,
  pattern: RegExp,
  attempts = 60,
): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const text = screenText(handle);
    if (pattern.test(text)) return text;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const finalText = screenText(handle);
  assert.match(finalText, pattern);
  return finalText;
}

export function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'arthur',
    executionNodeId: 'local',
    accountContextId: 'native-local:arthur',
    cwd: '/dev/farmslot',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-sonnet-4-6',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      approvalModes: ['ask', 'bypass'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
    },
    ...overrides,
  };
}

export function makeCopilotRuntime(
  overrides: Partial<CopilotRuntimeSession> = {},
): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status: 'stopped',
    nativeSession: {
      sessionId: 'cccccccc-0000-4000-8000-000000000001',
      executionNodeId: 'local',
    },
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    autostart: false,
    safetyTier: 'sandboxed',
    checkout: {
      path: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      dirtyPaths: [],
    },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 0,
        total: 0,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: {
      id: 'del-1',
      state: 'idle',
      requestedAt: '2026-12-03T00:00:00Z',
    },
    updatedAt: '2026-12-03T00:00:00Z',
    dangerousLaunch: {
      fingerprint: 'fp-1',
      typedPhrase: 'RUN DANGEROUS COPILOT',
      warning: 'Dangerous mode grants unrestricted tool execution.',
      checkout: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      safetyTier: 'dangerous',
    },
    ...overrides,
  };
}

export function makeSubscribeResult(
  session: NativeSessionInfo,
  events: NativeSessionEvent[] = [],
  pendingRequests: NativeSessionEvent[] = [],
): NativeSessionSubscribeResult {
  const cursor = events.length > 0 ? events[events.length - 1]!.sequence : 0;
  return {
    subscriptionId: `sub-${session.id}`,
    kind: 'reset',
    cursor: {
      executionNodeId: session.executionNodeId,
      hostGeneration: 'h1',
      sessionId: session.id,
      generation: session.generation,
      sequence: cursor,
    },
    snapshot: {
      session,
      events,
      cursor,
      hasMore: false,
      commands: [],
      pendingRequests,
      historyBefore: 0,
      truncated: false,
    },
  };
}
