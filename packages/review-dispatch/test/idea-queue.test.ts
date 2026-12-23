import assert from 'node:assert/strict';
import test from 'node:test';

import type { RoadmapItem } from '@farmslot/protocol';

import { ideaDraft, ideasByStage, ideasInProjects, promotionSpecs } from '../src/index.js';

const CRITERIA = '## Acceptance Criteria\n- it works\n';

function idea(id: string, extra: Partial<RoadmapItem> = {}): RoadmapItem {
  return {
    id,
    kind: 'roadmap-item',
    project: 'wallet',
    title: id,
    stage: 'rough',
    source: { kind: 'manual' },
    body: 'words',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    filePath: `.roadmap/${id}.md`,
    fileHash: 'hash',
    ...extra,
  };
}

test('ideas fall into four stages, the latest change first; parked ones leave the queue', () => {
  const stages = ideasByStage([
    idea('old'),
    idea('new', { updatedAt: '2026-12-02T00:00:00Z' }),
    idea('chat', { stage: 'refining' }),
    idea('spec', { stage: 'refined' }),
    idea('sent', { stage: 'promoted' }),
    idea('later', { stage: 'parked' }),
  ]);
  const ids = Object.fromEntries(
    Object.entries(stages).map(([stage, items]) => [stage, items.map((item) => item.id)]),
  );
  assert.deepEqual(ids, {
    captured: ['new', 'old'],
    refining: ['chat'],
    ready: ['spec'],
    dispatched: ['sent'],
  });
});

test('the first line names an idea and every typed word is kept', () => {
  assert.deepEqual(ideaDraft('  Dark mode\nfor charts '), {
    title: 'Dark mode',
    body: 'Dark mode\nfor charts\n',
  });
  assert.equal(ideaDraft(' \n '), undefined);
  assert.equal(ideaDraft('x'.repeat(500))?.title.length, 120);
});

test('promotion prefers the refined drafts and names what is missing', () => {
  const draft = { project: 'site', title: 'Spec', body: CRITERIA };
  assert.deepEqual(promotionSpecs(idea('a', { body: CRITERIA }), [draft]).specs, [draft]);
  assert.deepEqual(
    promotionSpecs(idea('a', { body: CRITERIA, targetProjects: ['one', 'two'] }), []).specs?.map(
      (spec) => spec.project,
    ),
    ['one', 'two'],
  );
  assert.match(promotionSpecs(idea('a'), []).problem ?? '', /acceptance criteria/);
  assert.match(
    promotionSpecs(idea('a', { project: 'unassigned', body: CRITERIA }), []).problem ?? '',
    /no project/,
  );
});

test('a project choice keeps its own ideas, those that target it and those no project owns', () => {
  const items = [
    idea('own'),
    idea('target', { project: 'site', targetProjects: ['wallet'] }),
    idea('other', { project: 'site' }),
    idea('free', { project: 'unassigned' }),
  ];
  assert.deepEqual(
    ideasInProjects(items, ['wallet']).map((item) => item.id),
    ['own', 'target', 'free'],
  );
  assert.equal(ideasInProjects(items, []).length, 4);
});
