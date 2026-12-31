import type {
  NativeSessionAttachmentReadResult,
  NativeSessionRestoreFilesResult,
  NativeSessionWorkReadResult,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol/rpc';

import type { NativeAttachmentPiece } from './attachment-read.js';
import { type NativeSessionClient, observeExistingNativeHost } from './client.js';
import { withCwdGit } from './cwd-git.js';
import { eventSequence } from './ipc-decoders.js';
import { nativeParamString, NativeSessionMethodError } from './method-error.js';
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

/** `native.session.attachment.read`: one piece of a file staged for the caller's session. */
async function nativeAttachmentRead(
  client: NativeSessionClient,
  principal: string,
  params: Record<string, unknown>,
): Promise<NativeSessionAttachmentReadResult> {
  if (typeof params.chunkIndex !== 'number')
    throw new NativeSessionMethodError('INVALID_PARAMS', 'Attachment read requires chunkIndex');
  const sessionId = nativeParamString(params, 'sessionId');
  const piece: NativeAttachmentPiece = {
    attachmentId: nativeParamString(params, 'attachmentId'),
    chunkIndex: params.chunkIndex,
  };
  // The gateway resolves these from the run's recorded binding; the host refuses another lease.
  if (params.worker !== undefined)
    piece.worker = {
      leaseId: nativeParamString(params, 'leaseId'),
      generation: nativeParamString(params, 'generation'),
    };
  return observeExistingNativeHost(() => client.readAttachment(principal, sessionId, piece));
}

/** Methods on one part of a session, each with its own module. */
export const NATIVE_DETAIL_METHODS = new Map<
  string,
  | typeof nativeSubagentRead
  | typeof nativeWorkRead
  | typeof nativeRestoreFiles
  | typeof nativeAttachmentRead
>([
  [Methods.NATIVE_SESSION_ATTACHMENT_READ, nativeAttachmentRead],
  [Methods.NATIVE_SESSION_RESTORE_FILES, nativeRestoreFiles],
  [Methods.NATIVE_SESSION_SUBAGENT_READ, nativeSubagentRead],
  [Methods.NATIVE_SESSION_WORK_READ, nativeWorkRead],
]);
