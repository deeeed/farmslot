import type {
  NativeSessionRestoreFilesResult,
  NativeSessionWorkReadResult,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol/rpc';

import type { NativeSessionClient } from './client.js';
import { withCwdGit } from './cwd-git.js';
import { eventSequence } from './ipc-decoders.js';
import { nativeParamString } from './method-error.js';
import { sessionWork } from './session-work.js';
import { nativeSubagentRead } from './subagent-read.js';

/** Names who a followed worktree is followed for. */
export const workScope = (client: NativeSessionClient, principal: string): string =>
  JSON.stringify([client.root, principal]);

/** `native.session.work.read`: the caller's own session first, then its unit. */
async function nativeWorkRead(
  client: NativeSessionClient,
  principal: string,
  params: Record<string, unknown>,
): Promise<NativeSessionWorkReadResult> {
  const sessionId = nativeParamString(params, 'sessionId');
  const { session } = await client.read(principal, sessionId, undefined, 1);
  const optional = (key: string) =>
    params[key] === undefined ? undefined : nativeParamString(params, key);
  return sessionWork.detail(session, workScope(client, principal), {
    revision: optional('revision'),
    artifact: optional('artifact'),
    unitId: optional('unitId'),
  });
}

/** `native.session.restoreFiles`: the changed session as its list row shows it. */
async function nativeRestoreFiles(
  client: NativeSessionClient,
  principal: string,
  params: Record<string, unknown>,
): Promise<NativeSessionRestoreFilesResult> {
  const { session, changes } = await client.restoreFiles(
    principal,
    nativeParamString(params, 'sessionId'),
    eventSequence(params),
  );
  const [row] = await withCwdGit([session]);
  return { session: row!, changes };
}

/** Methods on one part of a session, each with its own module. */
export const NATIVE_DETAIL_METHODS = new Map<
  string,
  typeof nativeSubagentRead | typeof nativeWorkRead | typeof nativeRestoreFiles
>([
  [Methods.NATIVE_SESSION_RESTORE_FILES, nativeRestoreFiles],
  [Methods.NATIVE_SESSION_SUBAGENT_READ, nativeSubagentRead],
  [Methods.NATIVE_SESSION_WORK_READ, nativeWorkRead],
]);
