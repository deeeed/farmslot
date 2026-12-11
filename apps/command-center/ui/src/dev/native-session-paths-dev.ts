import { Methods, type NativeSessionInfo, type NativeSessionReadResult } from '@farmslot/protocol';

import type { NativeSessionFixture } from '../components/chat/native-session-view.js';
import type {
  NativeSessionApi,
  NativeSessionCommand,
} from '../components/chat/native-workspace.js';

/** Files the preview node holds; any other path is not found there. */
const NODE_FILES = new Set([
  '/workspace/project/notes/in-cwd.md',
  '/workspace/other/02-org-adoption/CONTEXT.md',
]);

/**
 * `#dev/native-session?replay=paths`: an idle conversation, without approvals or errors, whose
 * answer names files relative to the workspace, relative to a directory the user named, and one
 * that exists nowhere. The view resolves them through its real request; this node answers from
 * `NODE_FILES` the way a session host checks its disk.
 */
export function createNativePathsFixture(
  base: NativeSessionInfo,
): NativeSessionApi & NativeSessionFixture {
  const session = { ...base, id: 'fixture-paths', state: 'idle' as const };
  localStorage.setItem('farmslot-native:fixture:selected', session.id);
  const event = { sessionId: session.id, generation: session.generation, commandId: 'paths' };
  const page: NativeSessionReadResult = {
    session,
    cursor: 3,
    hasMore: false,
    commands: [],
    pendingRequests: [],
    events: [
      {
        ...event,
        sequence: 1,
        at: '2026-12-11T08:00:00Z',
        type: 'command.submitted',
        text: 'The adoption notes live in /workspace/other. Which files should I read first?',
      },
      {
        ...event,
        sequence: 2,
        at: '2026-12-11T08:00:01Z',
        type: 'text.delta',
        text: [
          'Start with `notes/in-cwd.md` here, then `02-org-adoption/CONTEXT.md`.',
          'The old `missing/nowhere.md` was removed; `/workspace/other/README.md` has the index.',
        ].join('\n\n'),
      },
      {
        ...event,
        sequence: 3,
        at: '2026-12-11T08:00:02Z',
        type: 'turn.completed',
        status: 'completed',
      },
    ],
  };
  return {
    async catalog() {
      return {
        runners: [{ runner: session.runner, models: [], defaultModel: '', modes: ['default'] }],
        contexts: [{ cwd: session.cwd, label: 'Paths fixture' }],
      };
    },
    async list() {
      return { sessions: [session] };
    },
    async read({ after = 0 }) {
      return { ...page, events: page.events.filter((entry) => entry.sequence > after) };
    },
    async request<T>(method: NativeSessionCommand, params?: unknown): Promise<T> {
      if (method !== Methods.NATIVE_SESSION_WORKSPACE_RESOLVE)
        throw new Error('This preview is read-only. Use a real session to send or answer.');
      const { paths = [], baseDirs = [] } = (params ?? {}) as {
        paths?: string[];
        baseDirs?: string[];
      };
      const roots = [session.cwd, ...baseDirs];
      const resolved = paths.map(
        (path) =>
          roots.map((root) => `${root}/${path}`).find((file) => NODE_FILES.has(file)) ?? null,
      );
      return { resolved } as T;
    },
  };
}
