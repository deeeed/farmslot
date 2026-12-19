import { createHash } from 'node:crypto';

import {
  type EvidenceBlobMediaType,
  type EvidenceBlobRef,
  type EvidenceReviewBundle,
} from '@farmslot/protocol';

export const blobs = new Map<string, Uint8Array>();

export function blob(body: string, mediaType: EvidenceBlobMediaType): EvidenceBlobRef {
  const bytes = new TextEncoder().encode(body);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  blobs.set(sha256, bytes);
  return { sha256, mediaType, bytes: bytes.byteLength };
}

/** Text a hostile PR could put in front of a reviewer. */
export const HOSTILE = `"><script>alert(1)</script><form action="https://evil.example"><img src=x onerror=alert(1)>`;

export function reviewBundle(): EvidenceReviewBundle {
  const before = blob('before', 'image/webp');
  const after = blob('after', 'image/webp');
  return {
    schema: 'farmslot-evidence-review-bundle-v1',
    task: { initialAsk: HOSTILE, source: { kind: 'note', ref: HOSTILE } },
    repo: {
      name: 'pebble-labs/pebblenote',
      baseSha: '1'.repeat(40),
      headSha: '2'.repeat(40),
      prNumber: 412,
    },
    run: {
      id: 'run-1',
      recipe: HOSTILE,
      endedAt: '2026-12-18T16:42:00.000Z',
      producer: HOSTILE.slice(0, 100),
    },
    criteria: [
      {
        id: 'AC-1',
        text: HOSTILE,
        registration: 'registered',
        verdict: 'failed',
        cases: [
          {
            id: 'web',
            label: HOSTILE,
            verdict: 'proven',
            expectations: [{ text: HOSTILE, ok: true, traceIndex: 0 }],
            stills: [before, after],
            clip: {
              video: blob('clip', 'video/mp4'),
              startMs: 4_500,
              endMs: 8_250,
              gifPreview: blob('gif', 'image/gif'),
            },
          },
          {
            id: 'mobile',
            label: 'mobile 375',
            verdict: 'failed',
            expectations: [],
            stills: [],
            note: HOSTILE,
          },
        ],
        counts: { proven: 1, failed: 1, missing: 0, scopeReview: 0 },
      },
    ],
    story: [
      {
        traceIndex: 0,
        nodeId: 'see',
        action: 'ui.wait_for',
        intent: HOSTILE,
        ok: true,
        proves: ['AC-1'],
        stills: [after],
        atMs: 0,
      },
    ],
    policy: { mode: 'clips', tier: 'org' },
    redaction: { scrubber: 'traces-export', version: 1 },
  };
}
