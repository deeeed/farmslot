import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run, RunDecision } from '@farmslot/protocol';

import { adoptionFormProblem, adoptionOutcome, publishedPrAdoption } from './gate-review-adoption';

const HEAD = 'b'.repeat(40);
const run = (fields: Partial<Run> = {}) =>
  ({ id: 'run-1', flowType: 'dev', branch: 'feat/x', decisions: [], ...fields }) as unknown as Run;
const gate = (payload: Record<string, unknown> = {}, fields: Partial<RunDecision> = {}) =>
  ({
    id: 'gate-1',
    type: 'engine_human_gate',
    payload: { kind: 'ready', repo: 'acme/app', prNumber: null, headSha: HEAD, ...payload },
    ...fields,
  }) as unknown as RunDecision;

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
    publishedPrAdoption(run({ links: [{ label: 'PR', url }] as Run['links'] }), gate(), false)
      ?.prUrl,
    url,
  );
});

test('gates the gateway would refuse do not offer adoption', () => {
  assert.equal(publishedPrAdoption(null, gate(), true), null);
  assert.equal(publishedPrAdoption(run(), gate({}, { resolvedAt: '2026-01-01' }), true), null);
  assert.equal(
    publishedPrAdoption(run(), gate({}, { type: 'result_decision' as never }), true),
    null,
  );
  for (const fields of [
    { readOnly: true },
    { flowType: 'review-pr' },
    { completionPolicy: 'artifact-only' },
    { branch: undefined },
    { engineState: { publishGate: { publicationStatus: 'pending_publish' } } },
  ])
    assert.equal(publishedPrAdoption(run(fields as Partial<Run>), gate(), true), null);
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
