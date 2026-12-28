// The `native.session.send` route, and the quota reads behind a guarded automatic send.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  NATIVE_ATTACHMENT_MAX_COUNT,
  NATIVE_SESSION_QUOTA_STATES,
  type NativeChatAttachmentInput,
  type NativeSessionQuotaReading,
  type NativeSessionQuotaState,
} from '@farmslot/protocol';

import { type NativeSessionClient, observeExistingNativeHost } from './client.js';
import { nativeParamString as string, NativeSessionMethodError } from './method-error.js';

/** A send's `delivery`: `steer`, or none for an ordinary send. */
export function nativeSendDelivery(params: Record<string, unknown>): 'steer' | undefined {
  if (params.delivery === undefined || params.delivery === 'steer') return params.delivery;
  throw new NativeSessionMethodError('INVALID_PARAMS', "delivery must be 'steer'");
}

function parseAttachmentInputs(
  params: Record<string, unknown>,
): NativeChatAttachmentInput[] | undefined {
  if (params.attachments === undefined) return undefined;
  if (!Array.isArray(params.attachments))
    throw new NativeSessionMethodError('INVALID_PARAMS', 'attachments must be an array');
  if (params.attachments.length > NATIVE_ATTACHMENT_MAX_COUNT)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      `At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message`,
    );
  if (params.attachments.length === 0) return undefined;
  return params.attachments.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new NativeSessionMethodError('INVALID_PARAMS', 'Each attachment must be an object');
    const attachmentId = (item as Record<string, unknown>).attachmentId;
    if (typeof attachmentId !== 'string' || !attachmentId.trim())
      throw new NativeSessionMethodError(
        'INVALID_PARAMS',
        'attachmentId must be a nonempty string',
      );
    return { attachmentId: attachmentId.trim() };
  });
}

export async function routeSessionSend(
  client: NativeSessionClient,
  principal: string,
  p: Record<string, unknown>,
) {
  const commandId = string(p, 'commandId');
  const attachments = parseAttachmentInputs(p);
  if (typeof p.text !== 'string' || !(p.text.trim() || attachments?.length))
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'text must be a nonempty string unless attachments are included',
    );
  const sessionId = string(p, 'sessionId');
  const expected =
    p.expectedLastCommandId === undefined ? undefined : string(p, 'expectedLastCommandId');
  if (nativeSendDelivery(p) !== 'steer')
    return await client.send(principal, sessionId, commandId, p.text, attachments, expected);
  if (expected !== undefined)
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'expectedLastCommandId does not apply to a steered message',
    );
  return await client.steer(principal, sessionId, commandId, p.text, attachments);
}

export async function routeSessionQuota(
  client: NativeSessionClient,
  owner: string,
  method: string,
  p: Record<string, unknown>,
) {
  if (method !== NATIVE_SESSION_QUOTA_STATES)
    return await client.quota<NativeSessionQuotaReading>({
      method: 'quotaRead',
      owner,
      id: string(p, 'sessionId'),
    });
  // Passive: a host that is not running has no chat to resume, and this must not start one.
  if (!existsSync(join(client.root, 'host.json'))) return [];
  const ids = Array.isArray(p.ids) ? p.ids : [];
  return await observeExistingNativeHost(() =>
    client.quota<NativeSessionQuotaState[]>({ method: 'quotaStates', owner, ids }),
  );
}
