import assert from 'node:assert/strict';
import test from 'node:test';

import { HUMAN_GATE_DECISION_TYPE, type ReadyGatePayload } from '@farmslot/protocol';

import { adoptionFormProblem, adoptionOutcome, publishedPrAdoption } from './gate-review-adoption';

type AdoptionRun = NonNullable<Parameters<typeof publishedPrAdoption>[0]>;
type AdoptionGate = Parameters<typeof publishedPrAdoption>[1];

const HEAD = 'b'.repeat(40);
const run = (fields: Partial<AdoptionRun> = {}): AdoptionRun => ({
  flowType: 'dev',
  branch: 'feat/x',
  ...fields,
});
const gate = (
  payload: Partial<ReadyGatePayload> = {},
  fields: Partial<AdoptionGate> = {},
): AdoptionGate => ({
  type: HUMAN_GATE_DECISION_TYPE,
  payload: {
    kind: 'ready',
    repo: 'acme/app',
    prNumber: null,
    headSha: HEAD,
    branch: 'feat/x',
    workerReport: '',
    diffStat: { files: 1, additions: 1, deletions: 0 },
    ...payload,
  },
  ...fields,
});

test('a withheld gate offers adoption prefilled from its payload', () => {
  assert.deepEqual(publishedPrAdoption(run(), gate(), true), {
    prUrl: 'https://github.com/acme/app/pull/',
    headSha: HEAD,
    reason: '',
  });
  assert.equal(publishedPrAdoption(run(), gate({ repo: null }), true)?.prUrl, '');
  assert.equal(publishedPrAdoption(run(), gate(), false), null, 'publish still works');
});

test('a PR the run already links is offered and prefilled even when publish is available', () => {
  const url = 'https://github.com/acme/app/pull/7';
  assert.equal(publishedPrAdoption(run(), gate({ prNumber: 7 }), false)?.prUrl, url);
  assert.equal(
    publishedPrAdoption(run({ links: [{ label: 'PR', url }] }), gate(), false)?.prUrl,
    url,
  );
});

test('gates the gateway would refuse do not offer adoption', () => {
  assert.equal(publishedPrAdoption(null, gate(), true), null);
  assert.equal(publishedPrAdoption(run(), gate({}, { resolvedAt: '2026-01-01' }), true), null);
  assert.equal(publishedPrAdoption(run(), gate({}, { type: 'blocked_alert' }), true), null);
  const refused: Partial<AdoptionRun>[] = [
    { readOnly: true },
    { flowType: 'review-pr' },
    { completionPolicy: 'artifact-only' },
    { branch: undefined },
    { engineState: { publishGate: { publicationStatus: 'pending_publish' } } },
  ];
  for (const fields of refused) assert.equal(publishedPrAdoption(run(fields), gate(), true), null);
});

test('the form names the first thing it still needs', () => {
  const form = { prUrl: 'https://github.com/acme/app/pull/7', headSha: HEAD, reason: 'Reviewed' };
  assert.equal(adoptionFormProblem(form), null);
  assert.match(adoptionFormProblem({ ...form, prUrl: 'acme/app' }) ?? '', /pull request URL/);
  assert.match(adoptionFormProblem({ ...form, headSha: 'b'.repeat(7) }) ?? '', /head SHA/);
  assert.match(adoptionFormProblem({ ...form, reason: ' ' }) ?? '', /why/);
});

test('every refusal is shown, whether or not the run continued', () => {
  const outcome = (continuation: 'refused' | 'resumed', messages: string[]) =>
    adoptionOutcome({
      target: { repository: 'acme/app', prNumber: 7 },
      continuation,
      refusals: messages.map((message) => ({ code: 'x', prerequisite: 'lifecycle', message })),
    });
  assert.deepEqual(outcome('refused', ['CI is red']), {
    adopted: 'Adopted PR #7',
    incomplete: true,
    message: 'The run has not continued. CI is red',
  });
  assert.deepEqual(outcome('resumed', ['slot-release: node offline']), {
    adopted: 'Adopted PR #7',
    incomplete: true,
    message: 'The run is continuing. slot-release: node offline',
  });
  assert.equal(outcome('resumed', []).incomplete, false);
});
