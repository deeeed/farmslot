import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_ROADMAP_REFINEMENT_MODEL,
  DEFAULT_ROADMAP_REFINEMENT_RUNNER,
  isConcreteRoadmapProject,
  isUnscopedGlobalRoadmapItem,
  Methods,
  parsePromotionDraftsFromRoadmapBody,
  promotionDraftAttachment,
  ROADMAP_GLOBAL_PROJECT,
  ROADMAP_ITEM_STAGES,
  ROADMAP_SOURCE_KINDS,
  ROADMAP_UNASSIGNED_PROJECT,
  RoadmapMethods,
} from '../../src/index.js';

test('roadmap protocol exports method constants and stages', () => {
  assert.equal(Methods.ROADMAP_LIST, 'roadmap.list');
  assert.equal(Methods.ROADMAP_GET, 'roadmap.get');
  assert.equal(Methods.ROADMAP_SAVE, 'roadmap.save');
  assert.equal(Methods.ROADMAP_DELETE, 'roadmap.delete');
  assert.equal(Methods.ROADMAP_REFINE, 'roadmap.refine');
  assert.equal(Methods.ROADMAP_REFINEMENT_SESSION_GET, 'roadmap.refinementSession.get');
  assert.equal(Methods.ROADMAP_PROMPT_GET, 'roadmap.prompt.get');
  assert.equal(Methods.ROADMAP_PROMOTION_DRAFT_LIST, 'roadmap.promotionDraft.list');
  assert.equal(Methods.ROADMAP_PROMOTION_DRAFT_GET, 'roadmap.promotionDraft.get');
  assert.equal(Methods.ROADMAP_PROMOTION_DRAFT_SAVE, 'roadmap.promotionDraft.save');
  assert.equal(Methods.ROADMAP_PROMOTE, 'roadmap.promote');
  assert.equal(DEFAULT_ROADMAP_REFINEMENT_RUNNER, 'codex');
  assert.equal(DEFAULT_ROADMAP_REFINEMENT_MODEL, 'gpt-6.2-sol');
  assert.equal(RoadmapMethods.list, 'roadmap.list');
  assert.equal(RoadmapMethods.delete, 'roadmap.delete');
  assert.equal(RoadmapMethods.refine, 'roadmap.refine');
  assert.equal(RoadmapMethods.refinementSessionGet, 'roadmap.refinementSession.get');
  assert.equal(RoadmapMethods.promptGet, 'roadmap.prompt.get');
  assert.equal(RoadmapMethods.promotionDraftList, 'roadmap.promotionDraft.list');
  assert.equal(RoadmapMethods.promotionDraftGet, 'roadmap.promotionDraft.get');
  assert.equal(RoadmapMethods.promotionDraftSave, 'roadmap.promotionDraft.save');
  assert.equal(RoadmapMethods.promote, 'roadmap.promote');
  assert.deepEqual(ROADMAP_ITEM_STAGES, [
    'rough',
    'refining',
    'refined',
    'promoted',
    'parked',
    'archived',
  ]);
  assert.deepEqual(ROADMAP_SOURCE_KINDS, ['manual', 'import', 'agent', 'external']);
  assert.equal(ROADMAP_GLOBAL_PROJECT, 'global');
  assert.equal(ROADMAP_UNASSIGNED_PROJECT, 'unassigned');
  assert.equal(isConcreteRoadmapProject('farmslot-farm'), true);
  assert.equal(isConcreteRoadmapProject('global'), false);
  assert.equal(isConcreteRoadmapProject('unassigned'), false);
  assert.equal(isConcreteRoadmapProject('  '), false);
  assert.equal(isUnscopedGlobalRoadmapItem({ project: 'global', targetProjects: [] }), true);
  assert.equal(
    isUnscopedGlobalRoadmapItem({
      project: 'global',
      targetProjects: ['farmslot-farm'],
    }),
    false,
  );
});

test('roadmap promotion draft helpers produce attachment-shaped specs', () => {
  const drafts = parsePromotionDraftsFromRoadmapBody(
    [
      '## Backlog Drafts',
      '',
      '### Backlog Draft: Mobile follow-up',
      '',
      'Project: `metamask-mobile-farm`',
      '',
      '## Acceptance Criteria',
      '',
      '- Mobile is updated.',
    ].join('\n'),
  );
  assert.equal(drafts.length, 1);

  const attachment = promotionDraftAttachment(
    { id: 'ri_123', title: 'Parent roadmap', tags: ['perps'] },
    drafts[0]!,
    0,
  );
  assert.equal(
    attachment.virtualPath,
    '.roadmap/promotion-drafts/ri_123/01-metamask-mobile-farm-mobile-follow-up.md',
  );
  assert.match(attachment.content, /kind: "backlog-spec"/);
  assert.match(attachment.content, /roadmapItemId: "ri_123"/);
  assert.match(attachment.content, /# Mobile follow-up/);
});
