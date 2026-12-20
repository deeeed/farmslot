import {
  DROP_ARTIFACT_MAX_BYTES,
  type DropPushParams,
  type DropPushResult,
  EVIDENCE_SINK_TIERS,
  type EvidencePublication,
  type EvidencePublisher,
  Methods,
} from '@farmslot/protocol';

import { dropCliLinks, resolveDropAttribution } from './commands/clip.js';
import type { resolveContext } from './context.js';
import { withNativeSessionClaim } from './native-session-attribution.js';

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: 'EVIDENCE_DROP_UNSUPPORTED' });
}

/**
 * Farmslot Drops holds one sandboxed file, so the page carries its stills as data URLs. Its
 * content policy plays no video, and a drop is at most 5 MiB; both refuse instead of degrading.
 */
export function dropEvidencePublisher(
  { client, target }: Pick<ReturnType<typeof resolveContext>, 'client' | 'target'>,
  review: { repo: string; pr?: string },
): EvidencePublisher {
  const blobs = new Map<string, string>();
  let published: EvidencePublication | undefined;
  return {
    kind: 'local-drop',
    tiers: EVIDENCE_SINK_TIERS['local-drop'].filter((tier) => tier !== 'public'),
    has: async (sha256) => blobs.has(sha256),
    async putBlob(ref, bytes) {
      if (ref.mediaType.startsWith('video/'))
        refuse(
          'Farmslot Drops does not play video. Use --evidence stills, or a sink.dir or http sink for clips.',
        );
      blobs.set(
        ref.sha256,
        `data:${ref.mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
      );
    },
    hasPage: async (bundleId) => published?.bundleId === bundleId,
    async putPage(bundleId, files) {
      const page = new TextDecoder()
        .decode(files.get('index.html'))
        .replace(
          /"\.\.\/\.\.\/blobs\/sha256\/([0-9a-f]{64})"/gu,
          (link, sha256: string) => `"${blobs.get(sha256) ?? link.slice(1, -1)}"`,
        );
      const bytes = Buffer.from(page, 'utf8');
      if (bytes.byteLength > DROP_ARTIFACT_MAX_BYTES)
        refuse(
          `The review page is ${bytes.byteLength} bytes with its stills; Farmslot Drops takes ${DROP_ARTIFACT_MAX_BYTES}. Use a sink.dir or http sink.`,
        );
      const label = `Evidence review: ${review.repo}${review.pr ? ` #${review.pr}` : ''}`;
      const { drop } = await client.call<DropPushResult>(
        Methods.DROP_PUSH,
        withNativeSessionClaim<DropPushParams>({
          kind: 'artifact',
          text: label,
          label,
          slug: `evidence-${bundleId.slice('sha256:'.length, 'sha256:'.length + 16)}`,
          tags: ['evidence'],
          artifact: {
            contentBase64: bytes.toString('base64'),
            contentType: 'text/html',
            fileName: 'evidence-review.html',
          },
          ...resolveDropAttribution({}),
        }),
      );
      published = {
        sink: 'local-drop',
        bundleId,
        // The browser viewer: a reviewer may not have the app a farmslot:// link opens.
        reviewUrl: dropCliLinks(target.url, drop).url,
      };
    },
    resolve: async (bundleId) =>
      published?.bundleId === bundleId
        ? published
        : refuse(`This command has not dropped ${bundleId}.`),
  };
}
