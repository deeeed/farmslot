import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalRunProvenanceView } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderEvalProvenance } from './run-eval-provenance-view.js';

const view: EvalRunProvenanceView = {
  hasTrial: true,
  reference: {
    kind: 'merged-pr',
    kindLabel: 'Merged PR',
    label: 'acme/app#42',
    title: 'Keep totals',
    link: { kind: 'url', url: 'https://github.com/acme/app/pull/42' },
  },
  tickets: [{ ref: 'TEAM-9', url: 'https://jira.example/browse/TEAM-9' }],
  facts: [
    { id: 'base', label: 'Base', value: 'a1b2c3d', detail: 'a1b2c3d4', warn: false },
    { id: 'skills', label: 'Skills', value: 'loop @ 1234567', detail: '1234567a', warn: false },
  ],
  eligibility: { status: 'contaminated', tone: 'warn', reason: 'Saw the merged answer' },
};

test('the strip shows the linked reference, tickets, facts and eligibility', () => {
  const text = litText(renderEvalProvenance(view));
  assert.match(text, /href=https:\/\/github\.com\/acme\/app\/pull\/42/);
  assert.match(text, /Keep totals/);
  assert.match(text, /href=https:\/\/jira\.example\/browse\/TEAM-9/);
  assert.match(text, /eval-fact-base[\s\S]*a1b2c3d[\s\S]*eval-fact-skills[\s\S]*loop @ 1234567/);
  assert.match(text, /data-testid="eval-eligibility"[\s\S]*contaminated/);
  assert.match(text, /Saw the merged answer/);
});

test('a prior run links inside Command Center', () => {
  const text = litText(
    renderEvalProvenance({
      ...view,
      reference: {
        kind: 'prior-run',
        kindLabel: 'Prior run',
        label: '#run/89abcdef',
        title: null,
        link: { kind: 'run', runId: '89abcdef-0000' },
      },
    }),
  );
  assert.match(text, /href=#run\/89abcdef-0000/);
});

test('an unread reference says it is loading, and a failed read says why', () => {
  const unread = { ...view, reference: null, eligibility: null };
  assert.match(litText(renderEvalProvenance(unread)), /Loading reference/);
  const failed = litText(renderEvalProvenance(unread, 'not allowed'));
  assert.doesNotMatch(failed, /Loading reference/);
  assert.match(failed, /Eval result unavailable: not allowed/);
  const saved = litText(renderEvalProvenance(view, 'not allowed', true));
  assert.match(saved, /contaminated/);
  assert.match(saved, /Eval result may be out of date: not allowed/);
});
