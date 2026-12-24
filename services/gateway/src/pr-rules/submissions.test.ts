import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { PRReviewRequest, PRRulePreviewItem, PRTeamProfile } from '@farmslot/protocol';

import { resourceRevisions } from '../resources/revisions.js';

import { resolvePreviewQaPreset } from './qa-preset.js';
import { PRRuleStore } from './store.js';

const pr = { host: 'github.com', repo: 'owner/repo', number: 42 };
const execution = {
  slotPolicy: { kind: 'exact' as const, slotId: 'review-slot' },
  models: [{ mode: 'cold' as const, runner: 'codex', model: 'gpt-6-astra', effort: 'high' }],
};
async function teamFor(store: PRRuleStore, owner = 'owner'): Promise<PRTeamProfile> {
  return store.saveTeam(owner, {
    name: 'Review team',
    account: { host: 'github.com', login: 'reader' },
    sources: [{ kind: 'repository', repo: pr.repo }],
    predicate: { kind: 'compare', field: 'draft', operator: 'equals', value: false },
    repositories: [
      { repo: pr.repo, project: 'project', reviewProfile: 'standard', excludedLabels: [] },
    ],
    execution,
    githubTeams: [],
    notificationPrincipalIds: [],
  });
}
async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'pr-intake-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'rules.json');
  const store = await PRRuleStore.load(file);
  const team = await teamFor(store);
  const request: PRReviewRequest = {
    teamId: team.id,
    pr,
    autoStart: false,
    idempotencyKey: 'request-one',
    source: { client: 'external-integration', reference: 'request-42', requester: 'a teammate' },
    review: { mode: 'warm' as const },
  };
  const item: PRRulePreviewItem = {
    subject: {
      pr,
      headSha: 'head-a',
      title: 'Review',
      observedAt: new Date().toISOString(),
      facts: {
        state: { state: 'known', value: 'open' },
        draft: { state: 'known', value: false },
        author: { state: 'known', value: 'pr-author' },
      },
    },
    match: { state: 'match', reasons: ['Matches team policy'] },
    project: 'project',
    reviewProfile: 'standard',
    execution,
    review: request.review,
    configurationErrors: [],
  };
  return { file, store, team, request, item };
}

test('idempotent intake survives restart and rejects changed payloads without trusting source identities', async (t) => {
  const { store, file, team, request, item } = await fixture(t);
  const first = await store.submit('owner', request);
  const duplicate = await store.submit('owner', { ...request, pr: { ...pr, repo: 'Owner/Repo' } });
  assert.equal(duplicate.id, first.id);
  await assert.rejects(
    store.submit('owner', { ...request, autoStart: true }),
    /different review request/,
  );
  await assert.rejects(store.submit('not-owner', request), /Team profile not found/);
  const applied = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    item,
  });
  const restarted = await PRRuleStore.load(file);
  assert.equal((await restarted.submit('owner', request)).id, first.id);
  assert.equal(restarted.submission(first.id, 'owner').intentId, applied.intentId);
  assert.equal(restarted.intent(applied.intentId!)?.status, 'held');
  assert.equal(restarted.intent(applied.intentId!)?.author, 'pr-author');
  assert.equal(restarted.intent(applied.intentId!)?.title, 'Review');
  assert.equal(restarted.intent(applied.intentId!)?.contributions[0].ownerId, 'owner');
  assert.equal(restarted.intent(applied.intentId!)?.contributions[0].review?.mode, 'warm');
  assert.throws(() => restarted.submission(first.id, 'not-owner'), /not found/);
});

test('direct and discovered requests share one intent while disabling a rule preserves direct authorization', async (t) => {
  const { store, team, request, item } = await fixture(t);
  let rule = await store.saveRule('owner', {
    name: 'Discovery',
    teamId: team.id,
    predicate: team.config.predicate,
    actions: [{ kind: 'review', autoStart: false }],
    pollIntervalMs: 60_000,
    maxAdmissionsPerScan: 10,
    rereviewOnHeadChange: true,
  });
  rule = await store.setEnabled('owner', rule.id, rule.revision, true, true);
  await store.applyPreview('owner', {
    ruleId: rule.id,
    ruleRevision: rule.revision,
    teamId: team.id,
    teamRevision: team.revision,
    checkedAt: new Date().toISOString(),
    complete: true,
    sourceErrors: [],
    ignoredItems: 0,
    items: [item],
  });
  const submission = await store.submit('owner', request);
  await store.applySubmission('owner', submission.id, submission.revision, team.revision, { item });
  assert.equal(store.snapshot().intents.length, 1);
  assert.equal(store.snapshot().intents[0].contributions.length, 2);
  await store.setEnabled('owner', rule.id, rule.revision, false, false);
  const intent = store.snapshot().intents[0];
  assert.equal(intent.status, 'held');
  assert.deepEqual(
    intent.contributions.filter((source) => source.eligible).map((source) => source.submissionId),
    [submission.id],
  );
  await store.decideReview(intent.id, 'owner', 'accept');
  assert(store.intent(intent.id)?.contributions.find((source) => source.submissionId)?.acceptedAt);
});

test('fresh heads replace only unstarted direct intake and preserve deferral across provider reads', async (t) => {
  const { store, team, request, item } = await fixture(t);
  let submission = await store.submit('owner', request);
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item },
  );
  const oldIntent = submission.intentId!;
  await store.decideReview(oldIntent, 'owner', 'defer');
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    {
      item: { ...item, subject: { ...item.subject, headSha: 'head-b' } },
    },
  );
  assert.notEqual(submission.intentId, oldIntent);
  assert.equal(store.intent(oldIntent)?.status, 'withdrawn');
  assert(store.intent(submission.intentId!)?.contributions[0].deferredAt);
  await store.updateDispatch(submission.intentId!, { status: 'running', runId: 'linked-run' });
  const frozen = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item },
  );
  assert.equal(frozen.intentId, submission.intentId);
  assert.equal(frozen.revision, submission.revision);
});

test('provider failure withdraws stale admission and a profile change rejects the old observation', async (t) => {
  const { store, team, request, item } = await fixture(t);
  let submission = await store.submit('owner', request);
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item },
  );
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { error: 'Provider unavailable' },
  );
  assert.equal(store.intent(submission.intentId!)?.status, 'withdrawn');
  assert.equal(submission.error, 'Provider unavailable');
  const updated = await store.saveTeam(
    'owner',
    { ...team.config, name: 'Changed policy' },
    team.id,
    team.revision,
  );
  await assert.rejects(
    store.applySubmission('owner', submission.id, submission.revision, team.revision, { item }),
    /policy changed/,
  );
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    updated.revision,
    { item },
  );
  assert.equal(submission.error, undefined);
  assert.equal(store.intent(submission.intentId!)?.status, 'held');
});

test('an accepted request reviews only the commit and team policy it was accepted for', async (t) => {
  const { store, file, team, request, item } = await fixture(t);
  const accepted = {
    requestId: 'held-one',
    requestedBy: { principalId: 'gh-7', generation: 0, login: 'member-gh' },
    headSha: 'head-a',
    teamRevision: team.revision,
    note: 'Look at the parser',
  };
  const admit = async (key: string, observed: PRRulePreviewItem, revision = team.revision) => {
    const filed = await store.submit('owner', { ...request, idempotencyKey: key }, undefined, {
      ...accepted,
      requestId: key,
    });
    return store.applySubmission('owner', filed.id, filed.revision, revision, { item: observed });
  };
  const current = await admit('current', item);
  const [source] = store.intent(current.intentId!)!.contributions;
  assert.deepEqual(source.requestedBy, accepted.requestedBy);
  assert.equal(source.requesterNote, accepted.note);

  const pushed = await store.applySubmission('owner', current.id, current.revision, team.revision, {
    item: { ...item, subject: { ...item.subject, headSha: 'head-b' } },
  });
  assert.match(pushed.error ?? '', /changed after this review request was accepted/u);
  assert.equal(store.intent(current.intentId!)?.status, 'withdrawn');
  assert.ok(!store.snapshot().intents.some((intent) => intent.headSha === 'head-b'));

  assert.ok(pushed.supersededAt);
  const restored = await store.applySubmission(
    'owner',
    current.id,
    pushed.revision,
    team.revision,
    {
      item,
    },
  );
  assert.deepEqual(restored, pushed, 'the first commit coming back revives nothing');
  const otherTeam = await teamFor(store, 'other-owner');
  await assert.rejects(
    store.submit(
      'other-owner',
      { ...request, teamId: otherTeam.id, idempotencyKey: 'current' },
      undefined,
      { ...accepted, requestId: 'current' },
    ),
    /already accepted/u,
  );

  const changed = await store.saveTeam('owner', team.config, team.id, team.revision);
  const outdated = await admit('policy', item, changed.revision);
  assert.match(outdated.error ?? '', /team policy changed/u);
  assert.ok(outdated.supersededAt);
  const unread = await store.submit('owner', { ...request, idempotencyKey: 'unread' }, undefined, {
    ...accepted,
    requestId: 'unread',
  });
  const failed = await store.applySubmission(
    'owner',
    unread.id,
    unread.revision,
    changed.revision,
    { error: 'GitHub is unavailable' },
  );
  assert.match(failed.error ?? '', /team policy changed/u);
  assert.ok(failed.supersededAt, 'an outage does not keep an outdated acceptance alive');
  const restarted = await PRRuleStore.load(file);
  assert.deepEqual(restarted.submission(current.id, 'owner').accepted, {
    ...accepted,
    requestId: 'current',
  });
});

test('owners have independent replay keys and private provenance on deduplicated work', async (t) => {
  const { store, team, request, item } = await fixture(t);
  const otherTeam = await teamFor(store, 'other-owner');
  const first = await store.submit('owner', request);
  const other = await store.submit('other-owner', { ...request, teamId: otherTeam.id });
  await store.applySubmission('owner', first.id, first.revision, team.revision, { item });
  await store.applySubmission('other-owner', other.id, other.revision, otherTeam.revision, {
    item,
  });
  assert.equal(store.snapshot().intents.length, 1);
  assert.equal(store.list('owner').intents[0].contributions.length, 1);
  assert.deepEqual(
    store.list('owner').submissions?.map((entry) => entry.id),
    [first.id],
  );
});

test('new requests after execution starts create follow-up rounds instead of inheriting an incompatible result', async (t) => {
  const { store, team, request, item } = await fixture(t);
  const initial = await store.submit('owner', {
    ...request,
    review: { mode: 'warm' as const },
  });
  const first = await store.applySubmission('owner', initial.id, initial.revision, team.revision, {
    item: { ...item, review: initial.request.review },
  });
  await store.updateDispatch(first.intentId!, { status: 'completed', runId: 'static-review-run' });
  const qaRequest = { ...request, idempotencyKey: 'live-qa-request' };
  let qa = await store.submit('owner', qaRequest);
  qa = await store.applySubmission('owner', qa.id, qa.revision, team.revision, { item });
  assert.notEqual(qa.intentId, first.intentId);
  assert.equal(store.intent(qa.intentId!)?.round, 2);
  assert.equal(store.intent(qa.intentId!)?.status, 'held');
  assert.equal(store.intent(qa.intentId!)?.runId, undefined);
  assert.equal(store.intent(first.intentId!)?.contributions.length, 1);
  assert.equal((await store.submit('owner', qaRequest)).intentId, qa.intentId);
  await store.updateDispatch(qa.intentId!, { status: 'running', runId: 'qa-run' });
  let fresh = await store.submit('owner', {
    ...request,
    idempotencyKey: 'fresh-review',
    review: { mode: 'cold' as const },
  });
  fresh = await store.applySubmission('owner', fresh.id, fresh.revision, team.revision, {
    item: { ...item, review: fresh.request.review },
  });
  assert.equal(store.intent(fresh.intentId!)?.round, 3);
  assert.equal(store.intent(fresh.intentId!)?.status, 'held');
});

test('a delayed concurrent request joins the execution that started after submission, including after restart', async (t) => {
  const { store, file, team, request, item } = await fixture(t);
  const otherTeam = await teamFor(store, 'other-owner');
  const first = await store.submit('owner', request);
  const delayed = await store.submit('other-owner', {
    ...request,
    teamId: otherTeam.id,
    idempotencyKey: 'concurrent-request',
  });
  const linked = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    item,
  });
  await store.updateDispatch(linked.intentId!, { status: 'running', runId: 'existing-run' });
  const restarted = await PRRuleStore.load(file);
  const result = await restarted.applySubmission(
    'other-owner',
    delayed.id,
    delayed.revision,
    otherTeam.revision,
    { item },
  );
  assert.equal(
    result.intentId,
    linked.intentId,
    'Provider latency must not create a follow-up round',
  );
  assert.equal(restarted.snapshot().intents.length, 1);
  assert.equal(restarted.intent(result.intentId!)?.runId, 'existing-run');
  assert.equal(restarted.intent(result.intentId!)?.status, 'running');

  const followup = await restarted.submit('owner', { ...request, idempotencyKey: 'after-start' });
  const next = await restarted.applySubmission(
    'owner',
    followup.id,
    followup.revision,
    team.revision,
    { item },
  );
  assert.notEqual(
    next.intentId,
    linked.intentId,
    'Explicit requests submitted after start still create a new round',
  );
});

test('cancelling intake fences in-flight observations and retains replay identity', async (t) => {
  const { store, team, request, item } = await fixture(t);
  let submission = await store.submit('owner', request);
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item },
  );
  const cancellation = store.cancelSubmission('owner', submission.id, submission.revision);
  assert.equal(
    store.admissionPending,
    true,
    'Pending cancellation must fence run admission before persistence',
  );
  const cancelled = await cancellation;
  assert.equal(store.admissionPending, false);
  assert(cancelled.cancelledAt);
  assert.equal(store.intent(submission.intentId!)?.status, 'withdrawn');
  const late = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item },
  );
  assert.equal(late.cancelledAt, cancelled.cancelledAt);
  assert.equal((await store.submit('owner', request)).cancelledAt, cancelled.cancelledAt);
});

test('late run creation blocks cancellation before publishing a false cancelled receipt', async (t) => {
  const { store, team, request, item } = await fixture(t);
  let submission = await store.submit('owner', request);
  submission = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item },
  );
  await assert.rejects(
    store.cancelSubmission('owner', submission.id, submission.revision, () => {
      throw new Error('Review execution is already starting');
    }),
    /already starting/,
  );
  assert.equal(store.submission(submission.id, 'owner').cancelledAt, undefined);
  assert.equal(store.admissionPending, false);
});

test('an identical retry returns its durable receipt after the team changes provider hosts', async (t) => {
  const { store, team, request } = await fixture(t);
  const first = await store.submit('owner', request);
  await store.saveTeam(
    'owner',
    { ...team.config, account: { ...team.config.account, host: 'github.example.com' } },
    team.id,
    team.revision,
  );
  assert.equal((await store.submit('owner', request)).id, first.id);
  await assert.rejects(
    store.submit('owner', { ...request, idempotencyKey: 'new-request' }),
    /host must match/,
  );
});

test('concurrent static Review and QA requests have separate durable intents', async (t) => {
  const { store, team, request, item, file } = await fixture(t);
  const review = { mode: 'warm' as const, workflow: 'review' as const };
  const runtime = { ...review, workflow: 'qa' as const, qaProfileId: 'changed-area' };
  const first = await store.submit('owner', { ...request, review });
  const second = await store.submit('owner', { ...request, idempotencyKey: 'qa', review: runtime });
  const staticReceipt = await store.applySubmission(
    'owner',
    first.id,
    first.revision,
    team.revision,
    { item: { ...item, review } },
  );
  const qaReceipt = await store.applySubmission(
    'owner',
    second.id,
    second.revision,
    team.revision,
    { item: { ...item, review: runtime } },
  );
  assert.notEqual(staticReceipt.intentId, qaReceipt.intentId);
  assert.equal(store.intent(staticReceipt.intentId!)?.status, 'held');
  assert.equal(store.intent(qaReceipt.intentId!)?.status, 'held');
  const restarted = await PRRuleStore.load(file);
  assert.equal(restarted.snapshot().intents.length, 2);
  assert.equal(
    (await restarted.submit('owner', { ...request, idempotencyKey: 'qa', review: runtime }))
      .intentId,
    qaReceipt.intentId,
  );
});

test('direct QA receipts persist configured and resolved purpose through restart', async (t) => {
  const { store, team, request, item, file } = await fixture(t);
  const review = { mode: 'warm' as const, workflow: 'qa' as const };
  const submission = await store.submit('owner', { ...request, review });
  const resolved: PRRulePreviewItem = { ...item, review };
  resolvePreviewQaPreset(resolved, {
    default_profile: 'pr',
    profiles: [
      {
        id: 'pr',
        title: 'PR QA',
        template_id: 'validation/shared',
        inputs: { domain: 'payments' },
      },
    ],
  });
  const receipt = await store.applySubmission(
    'owner',
    submission.id,
    submission.revision,
    team.revision,
    { item: resolved },
  );
  const restarted = await PRRuleStore.load(file);
  assert.deepEqual(
    restarted.intent(receipt.intentId!)?.contributions[0].reviewPurpose,
    resolved.reviewPurpose,
  );
  assert.notEqual(resolved.reviewPurpose?.configured, resolved.reviewPurpose?.resolved);
});

test('publication requests with different accounts hold pending work and cannot join a running review', async (t) => {
  for (const started of [false, true]) {
    const f = await fixture(t);
    const second = await f.store.saveTeam('owner', {
      ...f.team.config,
      name: 'Other publisher',
      account: { host: 'github.com', login: 'other-publisher' },
    });
    const review = { mode: 'cold' as const, workflow: 'review' as const, publishReview: true };
    const item = { ...f.item, review };
    const first = await f.store.submit('owner', { ...f.request, review });
    const delayed = await f.store.submit('owner', {
      ...f.request,
      review,
      teamId: second.id,
      idempotencyKey: 'other-account',
    });
    const linked = await f.store.applySubmission(
      'owner',
      first.id,
      first.revision,
      f.team.revision,
      { item },
    );
    if (started)
      await f.store.updateDispatch(linked.intentId!, { status: 'running', runId: 'owned-run' });
    const result = await f.store.applySubmission(
      'owner',
      delayed.id,
      delayed.revision,
      second.revision,
      { item },
    );
    if (started) {
      assert.notEqual(result.intentId, linked.intentId);
      assert.equal(f.store.intent(linked.intentId!)?.contributions.length, 1);
      assert.equal(f.store.intent(linked.intentId!)?.runId, 'owned-run');
    } else {
      assert.equal(result.intentId, linked.intentId);
      assert.equal(f.store.intent(result.intentId!)?.status, 'needs-configuration');
      assert.match(
        f.store.intent(result.intentId!)?.waitingReason ?? '',
        /one owner and GitHub account/,
      );
    }
  }
});

test('publication authority cannot move to another owner sharing the same GitHub account', async (t) => {
  const f = await fixture(t);
  const other = await teamFor(f.store, 'other-owner');
  const review = { mode: 'cold' as const, workflow: 'review' as const, publishReview: true };
  const first = await f.store.submit('owner', { ...f.request, review });
  const delayed = await f.store.submit('other-owner', {
    ...f.request,
    review,
    teamId: other.id,
    idempotencyKey: 'other-owner',
  });
  const linked = await f.store.applySubmission('owner', first.id, first.revision, f.team.revision, {
    item: { ...f.item, review },
  });
  await f.store.updateDispatch(linked.intentId!, { status: 'running', runId: 'owned-run' });
  const result = await f.store.applySubmission(
    'other-owner',
    delayed.id,
    delayed.revision,
    other.revision,
    { item: { ...f.item, review } },
  );
  assert.notEqual(result.intentId, linked.intentId);
});

test('unchanged submission rechecks keep published state and disk stable while retaining fresh check times', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { store, file, team, request, item } = await fixture(t);
  item.subject.reviewObservation = {
    observedAt: new Date().toISOString(),
    headSha: 'head-a',
    state: 'open',
    draft: false,
    decision: null,
    reviewer: 'reader',
    requested: true,
    review: null,
  };
  const submitted = await store.submit('owner', request);
  const first = await store.applySubmission(
    'owner',
    submitted.id,
    submitted.revision,
    team.revision,
    { item },
  );
  const published = store.snapshot();
  const bytes = await readFile(file, 'utf8');
  const stamp = await stat(file);
  const key = { family: 'pr-automation', scope: 'farm' } as const;
  const revision = resourceRevisions.revision(key);
  t.mock.timers.tick(1000);
  const observation = {
    ...item,
    subject: {
      ...item.subject,
      reviewObservation: {
        ...item.subject.reviewObservation,
        observedAt: new Date().toISOString(),
      },
    },
  };
  const checked = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    item: observation,
  });
  assert.equal(
    checked.revision,
    first.revision,
    'unchanged observations do not replace admission authority',
  );
  assert.equal(checked.checkedAt, new Date().toISOString());
  assert.equal(checked.updatedAt, first.updatedAt);
  assert.equal(store.snapshot(), published);
  assert.equal(resourceRevisions.revision(key), revision);
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.equal((await stat(file)).ino, stamp.ino);
  assert.equal(
    await store.reloadFromFile(),
    false,
    'own file notifications retain private observations',
  );
  await writeFile(file, JSON.stringify(published, null, 2));
  assert.equal(
    await store.reloadFromFile(),
    false,
    'formatting-only notifications retain private observations',
  );
  await store.saveTeam('owner', { ...team.config, name: 'Changed team' }, team.id, team.revision);
  const persisted = await PRRuleStore.load(file);
  assert.equal(
    persisted.submission(first.id, 'owner').checkedAt,
    checked.checkedAt,
    'a real commit includes the latest check metadata',
  );
  assert.equal(resourceRevisions.revision(key), revision + 1);
});

test('repeated submission errors stay quiet but an error transition persists and notifies', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, file, team, request } = await fixture(t);
  const submitted = await store.submit('owner', request);
  const first = await store.applySubmission(
    'owner',
    submitted.id,
    submitted.revision,
    team.revision,
    { error: 'Source unavailable' },
  );
  const before = await readFile(file, 'utf8');
  const snapshot = store.snapshot();
  const key = { family: 'pr-automation', scope: 'farm' } as const;
  const revision = resourceRevisions.revision(key);
  t.mock.timers.tick(1000);
  const repeated = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    error: 'Source unavailable',
  });
  assert.equal(repeated.revision, first.revision);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(store.snapshot(), snapshot);
  assert.equal(resourceRevisions.revision(key), revision);
  t.mock.timers.tick(1000);
  const changed = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    error: 'Authority revoked',
  });
  assert.equal(changed.revision, first.revision + 1);
  assert.equal(resourceRevisions.revision(key), revision + 1);
  assert.equal(
    (await PRRuleStore.load(file)).submission(first.id, 'owner').error,
    'Authority revoked',
  );
  await assert.rejects(
    store.applySubmission('owner', first.id, first.revision, team.revision, { error: 'stale' }),
    /changed/,
  );
});

test('rechecks preserve contribution order and consent while new head facts still publish', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, file, team, request, item } = await fixture(t);
  const one = await store.submit('owner', request);
  const first = await store.applySubmission('owner', one.id, one.revision, team.revision, { item });
  const two = await store.submit('owner', { ...request, idempotencyKey: 'request-two' });
  await store.applySubmission('owner', two.id, two.revision, team.revision, { item });
  await store.decideReview(first.intentId!, 'owner', 'defer');
  const snapshot = store.snapshot();
  const order = snapshot.intents[0].contributions.map((entry) => entry.submissionId);
  t.mock.timers.tick(1000);
  await store.applySubmission('owner', first.id, first.revision, team.revision, { item });
  assert.equal(store.snapshot(), snapshot);
  assert.deepEqual(
    store.snapshot().intents[0].contributions.map((entry) => entry.submissionId),
    order,
  );
  assert.ok(store.snapshot().intents[0].contributions[0].deferredAt);
  const changed = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    item: { ...item, subject: { ...item.subject, headSha: 'head-b' } },
  });
  assert.equal(changed.revision, first.revision + 1);
  assert.notEqual(changed.intentId, first.intentId);
  assert.equal((await PRRuleStore.load(file)).intent(changed.intentId!)?.headSha, 'head-b');
});

test('a new review event timestamp is meaningful and a stale contribution fence is repaired durably', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, file, team, request, item } = await fixture(t);
  const at = new Date().toISOString();
  item.subject.reviewObservation = {
    observedAt: at,
    headSha: 'head-a',
    state: 'open',
    draft: false,
    decision: null,
    reviewer: 'reader',
    requested: true,
    review: { state: 'COMMENTED', commit: 'head-a', submittedAt: at },
  };
  const submitted = await store.submit('owner', request);
  const first = await store.applySubmission(
    'owner',
    submitted.id,
    submitted.revision,
    team.revision,
    { item },
  );
  t.mock.timers.tick(1000);
  const event = {
    ...item,
    subject: {
      ...item.subject,
      reviewObservation: {
        ...item.subject.reviewObservation,
        observedAt: new Date().toISOString(),
        review: { state: 'COMMENTED', commit: 'head-a', submittedAt: new Date().toISOString() },
      },
    },
  };
  const next = await store.applySubmission('owner', first.id, first.revision, team.revision, {
    item: event,
  });
  assert.equal(next.revision, first.revision + 1);
  const stale = structuredClone(store.snapshot());
  stale.submissions![0].revision++;
  await writeFile(file, JSON.stringify(stale));
  await store.reloadFromFile();
  const receipt = store.submission(first.id, 'owner');
  const repaired = await store.applySubmission(
    'owner',
    receipt.id,
    receipt.revision,
    team.revision,
    { item: event },
  );
  assert.equal(repaired.revision, receipt.revision + 1);
  const restarted = await PRRuleStore.load(file);
  assert.equal(
    restarted.intent(repaired.intentId!)?.contributions[0].submissionRevision,
    repaired.revision,
  );
});
