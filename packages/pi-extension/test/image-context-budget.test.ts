import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  budgetContextImages,
  createFarmslotPiExtension,
  DEFAULT_IMAGE_CONTEXT_MAX_BYTES,
  DEFAULT_IMAGE_CONTEXT_MAX_IMAGES,
  DEFAULT_IMAGE_CONTEXT_SINGLE_MAX_BYTES,
  EARLIER_IMAGE_OMITTED_TEXT,
  IMAGE_CONTEXT_BUDGET_ENABLED_ENV,
  IMAGE_CONTEXT_MAX_BYTES_ENV,
  IMAGE_CONTEXT_MAX_IMAGES_ENV,
  IMAGE_CONTEXT_SINGLE_MAX_BYTES_ENV,
  measureInlineImageBytes,
  OVERSIZED_IMAGE_OMITTED_TEXT,
  type PiAgentMessage,
  type PiContextEvent,
  type PiContextEventResult,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiSessionCompactEvent,
  resolveImageContextBudget,
  SHARED_MAX_IMAGE_BYTES_ENV,
  SHARED_MAX_IMAGES_ENV,
  TASK_ANCHOR_CUSTOM_TYPE,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeImageBlock(id: string, bytes: number) {
  return {
    type: 'image' as const,
    mimeType: 'image/png',
    data: `${id}:`.padEnd(bytes, 'A'),
  };
}

function makeToolResultTurn(id: string, bytes: number): PiAgentMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: `call-${id}`, name: 'read' }],
    },
    {
      role: 'toolResult',
      content: [
        { type: 'text', text: `Saved screenshot ${id} to /tmp/shot-${id}.png` },
        makeImageBlock(id, bytes),
      ],
      details: { toolCallId: `call-${id}` },
    },
  ];
}

function collectRemainingImageIds(messages: readonly PiAgentMessage[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      const record = block as Record<string, unknown>;
      if (record.type === 'image' && typeof record.data === 'string') {
        ids.push(record.data.split(':')[0] ?? record.data);
      }
    }
  }
  return ids;
}

describe('measureInlineImageBytes', () => {
  it('measures inline base64, source.data, Uint8Array, and data:image/* URLs while ignoring text, video, and remote URLs', () => {
    assert.equal(measureInlineImageBytes({ type: 'text', text: 'hello' }), undefined);
    assert.equal(measureInlineImageBytes(null), undefined);
    assert.equal(
      measureInlineImageBytes({ type: 'image', mimeType: 'image/png', data: 'a'.repeat(120) }),
      120,
    );
    assert.equal(
      measureInlineImageBytes({
        type: 'image',
        source: { type: 'base64', media_type: 'image/jpeg', data: 'b'.repeat(240) },
      }),
      240,
    );
    assert.equal(
      measureInlineImageBytes({
        type: 'image',
        mimeType: 'image/webp',
        data: new Uint8Array(64),
      }),
      64,
    );
    const dataUrl = `data:image/png;base64,${'c'.repeat(100)}`;
    assert.equal(
      measureInlineImageBytes({ type: 'image_url', image_url: { url: dataUrl } }),
      Buffer.byteLength(dataUrl, 'utf8'),
    );
    assert.equal(
      measureInlineImageBytes({ type: 'input_image', image_url: dataUrl }),
      Buffer.byteLength(dataUrl, 'utf8'),
    );
    assert.equal(
      measureInlineImageBytes({
        type: 'image_url',
        image_url: { url: 'https://example.com/screenshot.png' },
      }),
      undefined,
    );
    assert.equal(
      measureInlineImageBytes({
        type: 'image',
        mimeType: 'video/mp4',
        data: 'v'.repeat(100),
      }),
      undefined,
    );
  });
});

describe('resolveImageContextBudget', () => {
  it('returns 2 images / 750 KiB / 1.5 MiB defaults when unset', () => {
    assert.deepEqual(resolveImageContextBudget({}), {
      enabled: true,
      maxImages: DEFAULT_IMAGE_CONTEXT_MAX_IMAGES,
      maxBytes: DEFAULT_IMAGE_CONTEXT_MAX_BYTES,
      singleImageMaxBytes: DEFAULT_IMAGE_CONTEXT_SINGLE_MAX_BYTES,
    });
    assert.equal(DEFAULT_IMAGE_CONTEXT_MAX_IMAGES, 2);
    assert.equal(DEFAULT_IMAGE_CONTEXT_MAX_BYTES, 750 * 1024);
    assert.equal(DEFAULT_IMAGE_CONTEXT_SINGLE_MAX_BYTES, 1500 * 1024);
  });

  it('supports env overrides, shared runner env fallbacks, explicit options, and disable flags', () => {
    // Explicit disable via master toggle or options=false.
    assert.equal(
      resolveImageContextBudget({ [IMAGE_CONTEXT_BUDGET_ENABLED_ENV]: '0' }).enabled,
      false,
    );
    assert.equal(
      resolveImageContextBudget({ [IMAGE_CONTEXT_BUDGET_ENABLED_ENV]: 'false' }).enabled,
      false,
    );
    assert.equal(
      resolveImageContextBudget({ [IMAGE_CONTEXT_BUDGET_ENABLED_ENV]: 'off' }).enabled,
      false,
    );
    assert.equal(resolveImageContextBudget({}, false).enabled, false);

    // Zeroing both limits disables budgeting cleanly.
    assert.deepEqual(
      resolveImageContextBudget({
        [IMAGE_CONTEXT_MAX_IMAGES_ENV]: '0',
        [IMAGE_CONTEXT_MAX_BYTES_ENV]: '0',
      }),
      { enabled: false, maxImages: 0, maxBytes: 0, singleImageMaxBytes: 0 },
    );

    // Shared env vars act as fallback when context-specific env vars are unset.
    assert.deepEqual(
      resolveImageContextBudget({
        [SHARED_MAX_IMAGES_ENV]: '4',
        [SHARED_MAX_IMAGE_BYTES_ENV]: '500000',
      }),
      {
        enabled: true,
        maxImages: 4,
        maxBytes: 500_000,
        singleImageMaxBytes: 1_000_000,
      },
    );

    // Context-specific env vars take precedence over shared env vars.
    assert.deepEqual(
      resolveImageContextBudget({
        [SHARED_MAX_IMAGES_ENV]: '10',
        [SHARED_MAX_IMAGE_BYTES_ENV]: '5000000',
        [IMAGE_CONTEXT_MAX_IMAGES_ENV]: '3',
        [IMAGE_CONTEXT_MAX_BYTES_ENV]: '400000',
        [IMAGE_CONTEXT_SINGLE_MAX_BYTES_ENV]: '900000',
      }),
      {
        enabled: true,
        maxImages: 3,
        maxBytes: 400_000,
        singleImageMaxBytes: 900_000,
      },
    );

    // Explicit options win over env vars, and malformed env strings fall back to defaults.
    assert.deepEqual(
      resolveImageContextBudget(
        {
          [IMAGE_CONTEXT_MAX_IMAGES_ENV]: 'invalid',
          [IMAGE_CONTEXT_MAX_BYTES_ENV]: '-50',
        },
        { maxImages: 5 },
      ),
      {
        enabled: true,
        maxImages: 5,
        maxBytes: DEFAULT_IMAGE_CONTEXT_MAX_BYTES,
        singleImageMaxBytes: DEFAULT_IMAGE_CONTEXT_SINGLE_MAX_BYTES,
      },
    );
  });
});

describe('budgetContextImages', () => {
  it('returns undefined when there are no images or when 1-2 images fit within budget', () => {
    const budget = resolveImageContextBudget({});

    const textOnly: PiAgentMessage[] = [
      { role: 'user', content: 'Inspect the layout' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking now.' }] },
    ];
    assert.equal(budgetContextImages(textOnly, budget), undefined);

    const oneShot: PiAgentMessage[] = [
      { role: 'user', content: 'Take screenshot' },
      ...makeToolResultTurn('s1', 250_000),
    ];
    assert.equal(budgetContextImages(oneShot, budget), undefined);

    const twoShots: PiAgentMessage[] = [
      { role: 'user', content: 'Compare screenshots' },
      ...makeToolResultTurn('s1', 350_000),
      ...makeToolResultTurn('s2', 350_000),
    ];
    assert.equal(budgetContextImages(twoShots, budget), undefined);
  });

  it('prunes oldest images first across 4+ turns while preserving recent images and original input immutability', () => {
    const budget = resolveImageContextBudget({});
    const messages: PiAgentMessage[] = [
      { role: 'user', content: 'Run multi-step verification' },
      ...makeToolResultTurn('s1', 200_000),
      ...makeToolResultTurn('s2', 200_000),
      ...makeToolResultTurn('s3', 200_000),
      ...makeToolResultTurn('s4', 200_000),
    ];
    const snapshotBefore = structuredClone(messages);

    const result = budgetContextImages(messages, budget);
    assert.ok(result);
    assert.equal(result.totalImages, 4);
    assert.equal(result.keptImages, 2);
    assert.equal(result.prunedImages, 2);
    assert.equal(result.oversizedPrunedImages, 0);
    assert.equal(result.keptBytes, 400_000);
    assert.equal(result.prunedBytes, 400_000);
    assert.deepEqual(collectRemainingImageIds(result.messages), ['s3', 's4']);

    // Mixed text + image tool results preserve sibling text blocks and replace only the image block.
    assert.deepEqual(result.messages[2]?.content, [
      { type: 'text', text: 'Saved screenshot s1 to /tmp/shot-s1.png' },
      { type: 'text', text: EARLIER_IMAGE_OMITTED_TEXT },
    ]);
    assert.deepEqual(result.messages[4]?.content, [
      { type: 'text', text: 'Saved screenshot s2 to /tmp/shot-s2.png' },
      { type: 'text', text: EARLIER_IMAGE_OMITTED_TEXT },
    ]);
    // Untouched recent messages retain exact object references.
    assert.equal(result.messages[0], messages[0]);
    assert.equal(result.messages[6], messages[6]);
    assert.equal(result.messages[8], messages[8]);
    // Input messages are never mutated (persisted transcript stays intact).
    assert.deepEqual(messages, snapshotBefore);
  });

  it('prunes older images when cumulative bytes exceed maxBytes even with only 2 images', () => {
    const budget = resolveImageContextBudget({});
    const messages: PiAgentMessage[] = [
      ...makeToolResultTurn('s1', 500_000),
      ...makeToolResultTurn('s2', 500_000),
    ];

    const result = budgetContextImages(messages, budget);
    assert.ok(result);
    assert.equal(result.keptImages, 1);
    assert.equal(result.prunedImages, 1);
    assert.equal(result.keptBytes, 500_000);
    assert.deepEqual(collectRemainingImageIds(result.messages), ['s2']);
  });

  it('prunes strictly oldest-first and never skips a newer image to keep an older smaller one', () => {
    const budget = resolveImageContextBudget({}, { maxImages: 2, maxBytes: 750_000 });
    const messages: PiAgentMessage[] = [
      ...makeToolResultTurn('old-small', 200_000),
      ...makeToolResultTurn('mid-large', 600_000),
      ...makeToolResultTurn('new-mid', 300_000),
    ];

    const result = budgetContextImages(messages, budget);
    assert.ok(result);
    assert.deepEqual(collectRemainingImageIds(result.messages), ['new-mid']);
    assert.equal(result.prunedImages, 2);
  });

  it('handles multiple images within a single turn and across user vs toolResult messages', () => {
    const budget = resolveImageContextBudget({});
    const singleTurn: PiAgentMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Three captures in one turn:' },
          makeImageBlock('u1', 200_000),
          makeImageBlock('u2', 200_000),
          makeImageBlock('u3', 200_000),
        ],
      },
    ];
    const singleResult = budgetContextImages(singleTurn, budget);
    assert.ok(singleResult);
    assert.deepEqual(collectRemainingImageIds(singleResult.messages), ['u2', 'u3']);
    assert.deepEqual((singleResult.messages[0]?.content as unknown[])[0], {
      type: 'text',
      text: 'Three captures in one turn:',
    });
    assert.deepEqual((singleResult.messages[0]?.content as unknown[])[1], {
      type: 'text',
      text: EARLIER_IMAGE_OMITTED_TEXT,
    });

    const mixedRoles: PiAgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Ref' }, makeImageBlock('user-img', 200_000)],
      },
      ...makeToolResultTurn('tool-1', 200_000),
      {
        role: 'user',
        content: [{ type: 'text', text: 'Followup' }, makeImageBlock('user-img-2', 200_000)],
      },
    ];
    const mixedResult = budgetContextImages(mixedRoles, budget);
    assert.ok(mixedResult);
    assert.deepEqual(collectRemainingImageIds(mixedResult.messages), ['tool-1', 'user-img-2']);
    assert.deepEqual((mixedResult.messages[0]?.content as unknown[])[1], {
      type: 'text',
      text: EARLIER_IMAGE_OMITTED_TEXT,
    });
  });

  it('preserves a sole latest image between maxBytes and singleImageMaxBytes, then prunes it once superseded', () => {
    const budget = resolveImageContextBudget({});
    // 1.1 MiB > 750 KiB default budget, but <= 1.5 MiB single-image ceiling.
    const soleLarge = [...makeToolResultTurn('large-1', 1_100_000)];
    assert.equal(budgetContextImages(soleLarge, budget), undefined);

    // With an older screenshot before it, the older screenshot is pruned while the sole latest stays.
    const withOlder: PiAgentMessage[] = [
      ...makeToolResultTurn('older-small', 100_000),
      ...makeToolResultTurn('large-1', 1_100_000),
    ];
    const keptLatest = budgetContextImages(withOlder, budget);
    assert.ok(keptLatest);
    assert.deepEqual(collectRemainingImageIds(keptLatest.messages), ['large-1']);
    assert.equal(keptLatest.oversizedPrunedImages, 0);

    // Once a newer screenshot arrives, the superseded 1.1 MiB screenshot is pruned immediately.
    const superseded: PiAgentMessage[] = [
      ...withOlder,
      ...makeToolResultTurn('newer-small', 200_000),
    ];
    const prunedSuperseded = budgetContextImages(superseded, budget);
    assert.ok(prunedSuperseded);
    assert.deepEqual(collectRemainingImageIds(prunedSuperseded.messages), ['newer-small']);
    assert.equal(prunedSuperseded.prunedImages, 2);
  });

  it('prunes a single image exceeding singleImageMaxBytes even as the sole latest image without evicting fitting earlier images', () => {
    const budget = resolveImageContextBudget({});
    // 2 MiB exceeds 1.5 MiB single-image hard ceiling.
    const onlyGiant = [...makeToolResultTurn('giant', 2_000_000)];
    const giantOnlyResult = budgetContextImages(onlyGiant, budget);
    assert.ok(giantOnlyResult);
    assert.equal(giantOnlyResult.keptImages, 0);
    assert.equal(giantOnlyResult.prunedImages, 1);
    assert.equal(giantOnlyResult.oversizedPrunedImages, 1);
    assert.deepEqual(giantOnlyResult.messages[1]?.content, [
      { type: 'text', text: 'Saved screenshot giant to /tmp/shot-giant.png' },
      { type: 'text', text: OVERSIZED_IMAGE_OMITTED_TEXT },
    ]);

    // Older fitting screenshot remains available when the newest image is individually unsendable.
    const earlierFits: PiAgentMessage[] = [
      ...makeToolResultTurn('fit-1', 200_000),
      ...makeToolResultTurn('giant', 2_000_000),
    ];
    const mixedResult = budgetContextImages(earlierFits, budget);
    assert.ok(mixedResult);
    assert.deepEqual(collectRemainingImageIds(mixedResult.messages), ['fit-1']);
    assert.equal(mixedResult.oversizedPrunedImages, 1);
  });

  it('prunes source.data, Uint8Array, and data:image/* blocks while preserving external image URLs and count-only / byte-only modes', () => {
    const dataUrl = `data:image/png;base64,${'d'.repeat(120)}`;
    const messages: PiAgentMessage[] = [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(120) },
          },
          { type: 'image_url', image_url: { url: 'https://example.com/static-ref.png' } },
        ],
      },
      {
        role: 'toolResult',
        content: [{ type: 'image', mimeType: 'image/png', data: new Uint8Array(120) }],
      },
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: dataUrl } }],
      },
    ];

    // Count-only mode (maxBytes=0, maxImages=1): keeps only the newest inline data URL, leaves external URL intact.
    const countOnly = budgetContextImages(
      messages,
      resolveImageContextBudget({
        [IMAGE_CONTEXT_MAX_IMAGES_ENV]: '1',
        [IMAGE_CONTEXT_MAX_BYTES_ENV]: '0',
      }),
    );
    assert.ok(countOnly);
    assert.equal(countOnly.totalImages, 3);
    assert.equal(countOnly.keptImages, 1);
    assert.equal(countOnly.prunedImages, 2);
    assert.deepEqual(countOnly.messages[0]?.content, [
      { type: 'text', text: EARLIER_IMAGE_OMITTED_TEXT },
      { type: 'image_url', image_url: { url: 'https://example.com/static-ref.png' } },
    ]);
    assert.deepEqual(countOnly.messages[1]?.content, [
      { type: 'text', text: EARLIER_IMAGE_OMITTED_TEXT },
    ]);
    assert.equal(countOnly.messages[2], messages[2]);

    // Byte-only mode (maxImages=0, maxBytes=270): keeps the newest 2 inline blocks (~142 + 120 = 262 <= 270).
    const byteOnly = budgetContextImages(
      messages,
      resolveImageContextBudget({
        [IMAGE_CONTEXT_MAX_IMAGES_ENV]: '0',
        [IMAGE_CONTEXT_MAX_BYTES_ENV]: '270',
      }),
    );
    assert.ok(byteOnly);
    assert.equal(byteOnly.keptImages, 2);
    assert.equal(byteOnly.prunedImages, 1);
    assert.equal(byteOnly.messages[1], messages[1]);
    assert.equal(byteOnly.messages[2], messages[2]);
  });
});

describe('farmslotPiExtension context hook integration', () => {
  it('applies non-destructive image budgeting alongside post-compaction task anchor refresh and honors disable env', async () => {
    const repoDir = makeTempDir('pi-ext-img-budget-');
    const taskDir = path.join(repoDir, '.task');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Verify multi-screenshot flow\n');
    fs.writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [ ] 1. Capture evidence\n');

    const runContext = async (env: Record<string, string | undefined>, compactFirst = false) => {
      const handlers = new Map<
        string,
        Array<(event: unknown, ctx: PiExtensionContext) => unknown>
      >();
      const api: PiExtensionAPI = {
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler as (event: unknown, ctx: PiExtensionContext) => unknown);
          handlers.set(event, list);
        },
        registerTool() {},
      };
      createFarmslotPiExtension({ env })(api);
      const ctx: PiExtensionContext = { cwd: repoDir, isProjectTrusted: () => true };

      if (compactFirst) {
        const compactEvent: PiSessionCompactEvent = {
          type: 'session_compact',
          fromExtension: false,
          reason: 'threshold',
          willRetry: false,
        };
        for (const h of handlers.get('session_compact') ?? []) await h(compactEvent, ctx);
      }

      const inputMessages: PiAgentMessage[] = [
        ...makeToolResultTurn('t1', 200_000),
        ...makeToolResultTurn('t2', 200_000),
        ...makeToolResultTurn('t3', 200_000),
      ];
      const originalSnapshot = structuredClone(inputMessages);
      const contextEvent: PiContextEvent = { type: 'context', messages: inputMessages };
      let res: PiContextEventResult | undefined;
      for (const h of handlers.get('context') ?? []) {
        res = (await h(contextEvent, ctx)) as PiContextEventResult | undefined;
      }
      assert.deepEqual(inputMessages, originalSnapshot, 'never mutates input messages');
      return res;
    };

    // Default budget prunes oldest image AND injects post-compaction anchor in the same context pass.
    const combined = await runContext({}, true);
    assert.ok(combined?.messages);
    assert.deepEqual(collectRemainingImageIds(combined.messages), ['t2', 't3']);
    assert.equal(combined.messages.at(-1)?.customType, TASK_ANCHOR_CUSTOM_TYPE);

    // Disabling via env leaves all 3 images untouched when no post-reset anchor is pending.
    const disabled = await runContext({ [IMAGE_CONTEXT_BUDGET_ENABLED_ENV]: '0' }, false);
    assert.equal(disabled, undefined);
  });
});
