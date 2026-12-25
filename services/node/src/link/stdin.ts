import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  NODE_LINK_LIMITS,
  NodeLinkFailure,
  type NodeLinkOutputDigest,
  type TypedNodeLinkCommand,
} from '@farmslot/protocol';

function invalid(message: string): never {
  throw new NodeLinkFailure('INVALID_PARAMS', message);
}

/** The digest a process command declares for the private stdin delivered beside it. */
export function parseStdinDigest(value: unknown): NodeLinkOutputDigest {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 2 ||
    !('bytes' in value) ||
    typeof value.bytes !== 'number' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 0 ||
    value.bytes > NODE_LINK_LIMITS.frameBytes ||
    !('sha256' in value) ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.sha256)
  )
    invalid('Invalid process stdin digest.');
  return { bytes: value.bytes, sha256: value.sha256 };
}

/** Accepts delivered stdin only when it is exactly what the command declares. */
export function parseDeliveredStdin(
  stdin: unknown,
  command: TypedNodeLinkCommand,
): string | undefined {
  const input = command.operation === 'process.run' ? command.input : undefined;
  if (stdin === undefined && input?.stdin === undefined) return undefined;
  if (typeof stdin !== 'string' || !input || input.terminal)
    invalid('Only a process without a terminal takes stdin text.');
  const digest = {
    bytes: Buffer.byteLength(stdin),
    sha256: createHash('sha256').update(stdin).digest('hex'),
  };
  if (!isDeepStrictEqual(input.stdin, digest))
    invalid('Delivered stdin differs from the command that declares it.');
  return stdin;
}
