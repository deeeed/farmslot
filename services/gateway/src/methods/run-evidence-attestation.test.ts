import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import {
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  buildRunResolveDecisionParams,
  type Principal,
  type ReadyGatePrPackage,
  type Run,
  type RunDecision,
  type RunGateReadiness,
  type RunResolveDecisionParams,
} from '@farmslot/protocol';

import type { GitHubService, PREditParams } from '../integrations/github-client.js';
import { manualTicketData } from '../run-completion/test-fixtures.js';

await import('../runtime/mock-pty.test-support.js');
const github = await import('../integrations/github-client.js');
const postedBodies: string[] = [];
const guardMsg = 'Unexpected external publication request in attestation test';
const attestFakeGithub: GitHubService = {
  ...github.github,
  prView: async () => {
    throw new Error(guardMsg);
  },
  prListFields: async () => {
    throw new Error(guardMsg);
  },
  prCreate: async () => {
    throw new Error(guardMsg);
  },
  prComment: async () => {
    throw new Error(guardMsg);
  },
  prReady: async () => {
    throw new Error(guardMsg);
  },
  graphql: async () => {
    throw new Error(guardMsg);
  },
  rest: async () => {
    throw new Error(guardMsg);
  },
  prEdit: async (_repo: string, _number: number, params: PREditParams) => {
    if (params.body != null) postedBodies.push(params.body);
    return '';
  },
};
mock.module('../integrations/github-client.js', {
  namedExports: { ...github, github: attestFakeGithub },
});
const { runResolveDecision } = await import('./run.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
const { decisionList, decisionResolve } = await import('./decisions.js');
const { completedDecisionExpiresAt } = await import('../runs/decision-inbox.js');
const { makeReadyGatePackage, deleteTestRunIfPresent, retainRunFixture } =
  await import('../run-engine/test-fixtures.js');
const { computeReadyGatePackageHash } = await import('../run-completion/ready-gate-package.js');
const { withPublicationProvenance, assertEvidenceAttestationReceipt } =
  await import('../run-completion/evidence-attestation.js');
const { postProcessPRBody, replaceMarkdownSection } =
  await import('../run-completion/publication-artifacts.js');
const { buildPublishGateReviewStatus } = await import('../run-engine/gate-policy.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { assertAcceptedFindingsCurrent } = await import('../run-engine/gate-prerequisites.js');

const approver = { principalId: 'operator', displayName: 'Operator', credentialId: 'credential' };

test('normal approval audits the actual person or service and frozen receipt ids without changing the package', async (t) => {
  for (const type of ['person', 'service'] as const) {
    const f = await fixture(t);
    f.decision.actions = [{ id: 'approve-publish', label: 'Approve', style: 'primary' }];
    const principal: Principal = {
      id: `approver-${type}`,
      subject: { type, displayName: `Reviewer ${type}` },
      roles: [],
    };
    const before = structuredClone(f.prepared);
    const params = buildRunResolveDecisionParams({
      runId: f.run.id,
      decision: f.decision,
      actionId: 'approve-publish',
    });
    const result = await runWithSessionOriginator(principal, () =>
      runResolveDecision(params, () => {}, {
        assertGatePrerequisites: async () => ({ ...f.readiness, state: 'ready', reasons: [] }),
        resumeRun: async () => {},
      }),
    );
    const saved = result.run.decisions[0]!.publicationApproval!;
    assert.equal(saved.principalId, principal.id);
    assert.equal(saved.subjectKind, type);
    assert.equal(saved.packageHash, before.packageHash);
    assert.deepEqual(saved.visualJudgmentReceiptIds, before.visualJudgmentReceiptIds ?? []);
    assert.deepEqual(f.prepared, before);
    const body = withPublicationProvenance(result.run, '## Summary\n\nChange.');
    assert.match(body, new RegExp(`Reviewer ${type} · ${type}`));
    assert.equal(withPublicationProvenance(result.run, body), body);
  }
});

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'gate-attestation-resolve-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = createRun({
    flowType: 'fix-bug',
    project: 'attestation-test',
    ticketOrPr: 'TEST-1',
    ticketData: manualTicketData('Attest retained evidence'),
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  await mkdir(path.join(root, 'artifacts'));
  const taskFile = path.join(root, 'TASK.md');
  await writeFile(taskFile, '# Test\n');
  await writeFile(path.join(root, 'artifacts/pr-description.md'), 'Body');
  const prepared: ReadyGatePrPackage = JSON.parse(
    JSON.stringify(
      makeReadyGatePackage({
        reviewSnapshot: undefined,
        reviewPolicy: { minimumReviews: 0, requestedBy: 'dispatch' },
      }),
    ),
  );
  prepared.packageHash = computeReadyGatePackageHash(prepared);
  await writeFile(path.join(root, prepared.artifactPath), JSON.stringify(prepared));
  const decision: RunDecision = {
    id: 'gate',
    type: 'engine_human_gate',
    title: 'Publish',
    description: 'Test',
    actions: [{ id: APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION, label: 'Attest', style: 'danger' }],
    createdAt: new Date().toISOString(),
    payload: {
      kind: 'ready',
      branch: prepared.branch,
      prNumber: null,
      repo: null,
      workerReport: 'done',
      diffStat: prepared.diffStat,
      prPackage: prepared,
    },
  };
  updateRun(run.id, {
    status: 'human-gating',
    taskFile,
    decisions: [decision],
    engineState: {
      generation: 0,
      publishGate: {
        packageId: prepared.id,
        packageHash: prepared.packageHash,
        publicationStatus: 'not_published',
      },
    },
  });
  await retainRunFixture(getRun(run.id)!, prepared);
  const params = buildRunResolveDecisionParams({
    runId: run.id,
    decision,
    actionId: APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
    evidenceAttestationReason: 'Inspected the retained evidence.',
  });
  const readiness = {
    state: 'not-ready' as const,
    identity: { runId: run.id, generation: 0, packageHash: prepared.packageHash },
    reasons: [
      {
        code: 'evidence-policy-unsatisfied',
        prerequisite: 'evidence' as const,
        evidencePolicy: 'criterion-binding' as const,
        message: 'Criterion binding differs.',
      },
    ],
  };
  return { run, decision, prepared, params, readiness };
}

test('attested resolve refuses background calls and blank reasons before consuming a gate', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    runResolveDecision(f.params, () => {}),
    /authenticated human publish gate/,
  );
  await assert.rejects(
    runResolveDecision({ ...f.params, evidenceAttestationReason: ' ' }, () => {}, {
      authorizeEvidenceAttestation: () => approver,
    }),
    /written reason/,
  );
  assert.equal(getRun(f.run.id)!.decisions[0].resolvedAt, undefined);
});

test('attested resolve rechecks authority and binds the retained receipt to the exact package', async (t) => {
  const f = await fixture(t);
  let checks = 0;
  const dependencies = {
    authorizeEvidenceAttestation: () => {
      checks++;
      return approver;
    },
    assertGatePrerequisites: async () => f.readiness,
  };
  const result = await runResolveDecision(f.params, () => {}, dependencies);
  assert.equal(checks, 2);
  const saved = result.run.decisions[0];
  assert.equal(saved.evidenceAttestation?.packageHash, f.prepared.packageHash);
  assert.deepEqual(saved.evidenceAttestation?.approver, approver);
  const body = withPublicationProvenance(result.run, '## Summary\n\nChange.');
  assert.match(body, /Inspected the retained evidence/);
  assert.match(body, /Operator \(operator\)/);
  assert.equal(withPublicationProvenance(result.run, body), body);
});

test('authority revocation during awaited validation leaves no approval or receipt', async (t) => {
  const f = await fixture(t);
  let checks = 0;
  await assert.rejects(
    runResolveDecision(f.params, () => {}, {
      authorizeEvidenceAttestation: () => {
        if (++checks > 1) throw new Error('credential revoked');
        return approver;
      },
      assertGatePrerequisites: async () => f.readiness,
    }),
    /credential revoked/,
  );
  assert.equal(getRun(f.run.id)!.decisions[0].resolvedAt, undefined);
  assert.equal(getRun(f.run.id)!.decisions[0].evidenceAttestation, undefined);
});

test('publication and refresh retain the exact reason despite artifact-path sanitization', async (t) => {
  const f = await fixture(t);
  f.run.steps = [
    {
      name: 'review',
      status: 'skipped',
      outputs: { skipped: true, reason: 'disabled-for-project' },
    },
  ];
  const reason =
    'Inspected artifacts/chart-before.png and artifacts/chart-after.png.\nThe claim is satisfied.';
  const result = await runResolveDecision(
    { ...f.params, evidenceAttestationReason: reason },
    () => {},
    {
      authorizeEvidenceAttestation: () => approver,
      assertGatePrerequisites: async () => f.readiness,
    },
  );
  const draft = withPublicationProvenance(
    result.run,
    '## Summary\n\nChange.\n\n## **Screenshots/Recordings**\n\nPrevious evidence.',
  );
  const rewritten = replaceMarkdownSection(
    draft,
    '## **Screenshots/Recordings**',
    'Hosted evidence.',
  );
  for (const baseBody of [
    rewritten,
    '## Summary\n\nChange.\n\n## Evidence policy attestation\n\nExisting retained attestation.',
  ]) {
    const initial = await postProcessPRBody(result.run, 'example/repo', 42, new Map(), [], {
      failOnError: true,
      baseBody,
      evidenceManifest: null,
    });
    assert.ok(initial?.includes(reason));
    assert.ok(initial?.includes('No code review ran'));
    const refreshed = await postProcessPRBody(result.run, 'example/repo', 42, new Map(), [], {
      failOnError: true,
      baseBody: initial!,
      evidenceManifest: null,
    });
    assert.equal(refreshed, initial);
    assert.equal(refreshed?.split('## Evidence policy attestation').length, 2);
    assert.equal(postedBodies.at(-1), refreshed);
  }
});

test('publication and refresh disclose skipped code review without duplicating provenance', async (t) => {
  const f = await fixture(t);
  f.run.steps = [
    {
      name: 'review',
      status: 'skipped',
      outputs: { skipped: true, reason: 'disabled-for-project' },
    },
  ];
  const options = {
    failOnError: true,
    baseBody: '## Summary\n\nChange.',
    evidenceManifest: null,
  };
  const body = await postProcessPRBody(f.run, 'example/repo', 42, new Map(), [], options);
  assert.ok(body?.includes('Code review: No code review ran.'));
  assert.equal(postedBodies.at(-1), body);
  const refreshed = await postProcessPRBody(f.run, 'example/repo', 42, new Map(), [], {
    ...options,
    baseBody: body!,
  });
  assert.equal(refreshed, body);
  f.run.engineState!.publishGate!.reviews = [
    buildPublishGateReviewStatus({
      source: 'human-gate',
      priorReviewCount: 0,
      requestedRunner: null,
      reviewId: 'review-1',
      reviewResult: {
        mode: 'cold',
        verdict: 'blocked',
        reason: 'review-unavailable: node offline',
        retryCount: 0,
        validationDepth: 'static-code',
        attempts: [],
      },
    }),
  ];
  const unavailable = await postProcessPRBody(f.run, 'example/repo', 42, new Map(), [], {
    ...options,
    baseBody: body!,
  });
  assert.ok(unavailable?.includes('No code review ran'));
  f.run.engineState!.publishGate!.reviews = [
    {
      id: 'review-1',
      source: 'human-gate',
      mode: 'cold',
      loopNumber: 1,
      verdict: 'pass',
      unresolvedCount: 0,
      feedbackSent: false,
    },
  ];
  const reviewed = await postProcessPRBody(f.run, 'example/repo', 42, new Map(), [], {
    ...options,
    baseBody: body!,
  });
  assert.ok(!reviewed?.includes('No code review ran'));
});

test('publication leaves PR template checkboxes as authored', async (t) => {
  const f = await fixture(t);
  const template = [
    '## **Description**',
    '',
    'Change.',
    '',
    '## **Type of change**',
    '',
    '- [ ] Breaking change',
    '- [x] Bug fix',
    '- [ ] New feature',
    '',
    '## **Pre-merge author checklist**',
    '',
    '- [ ] I ran the security checklist',
    '',
    '## **Pre-merge reviewer checklist**',
    '',
    '- [ ] I manually tested the PR',
  ].join('\n');
  const body = await postProcessPRBody(f.run, 'example/repo', 42, new Map(), [], {
    failOnError: true,
    baseBody: template,
    evidenceManifest: null,
  });
  assert.equal(postedBodies.at(-1), body);
  for (const line of [
    '- [ ] Breaking change',
    '- [x] Bug fix',
    '- [ ] New feature',
    '- [ ] I ran the security checklist',
    '- [ ] I manually tested the PR',
  ])
    assert.ok(body?.includes(line), `kept "${line}"`);
});

test('stale checked identity and gate replacement leave the decision unresolved', async (t) => {
  for (const field of ['runId', 'generation', 'packageHash'] as const) {
    const f = await fixture(t);
    await assert.rejects(
      runResolveDecision(f.params, () => {}, {
        authorizeEvidenceAttestation: () => approver,
        assertGatePrerequisites: async () => ({
          ...f.readiness,
          identity: { ...f.readiness.identity, [field]: field === 'generation' ? 1 : 'stale' },
        }),
      }),
      /current checked publication package/,
    );
    assert.equal(getRun(f.run.id)!.decisions[0].resolvedAt, undefined);
  }
  const f = await fixture(t);
  await assert.rejects(
    runResolveDecision(f.params, () => {}, {
      authorizeEvidenceAttestation: () => approver,
      assertGatePrerequisites: async () => {
        updateRun(f.run.id, {
          decisions: [{ ...f.decision, payload: { ...f.decision.payload! } }],
        });
        return f.readiness;
      },
    }),
    /gate package changed during validation/,
  );
  assert.equal(getRun(f.run.id)!.decisions[0].evidenceAttestation, undefined);
});

test('caller-supplied attestation receipt cannot consume a gate', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    runResolveDecision(
      {
        ...f.params,
        selectionData: { ...f.params.selectionData, evidenceAttestation: { approver } },
      },
      () => {},
      { authorizeEvidenceAttestation: () => approver },
    ),
    /gateway-owned/,
  );
  assert.equal(getRun(f.run.id)!.decisions[0].resolvedAt, undefined);
});

/** The gate as TAT-4006's: one open finding at the head, review rounds spent. */
async function acceptFixture(t: test.TestContext) {
  const f = await fixture(t);
  const readiness = {
    state: 'not-ready' as const,
    identity: f.readiness.identity,
    reasons: [
      {
        code: 'review-fix-required',
        prerequisite: 'review' as const,
        message: 'Review rounds spent: 1 issue open',
        actionId: 'hold',
        allowedReviewOverrides: [APPROVE_PUBLISH_UNRESOLVED_ACTION],
      },
    ],
    findings: [
      {
        reviewId: 'review-8',
        file: 'acceptance-status.json',
        line: 10,
        description: 'Owner gate.',
      },
    ],
    findingsDigest: 'sha256:shown',
  };
  f.decision.actions = [
    { id: APPROVE_PUBLISH_UNRESOLVED_ACTION, label: 'Accept', style: 'danger' },
    { id: 'hold', label: 'Hold', style: 'secondary' },
  ];
  f.decision.payload = {
    ...f.decision.payload!,
    gateReadiness: readiness,
  } as RunDecision['payload'];
  updateRun(f.run.id, { decisions: [f.decision] });
  const params = buildRunResolveDecisionParams({
    runId: f.run.id,
    decision: f.decision,
    actionId: APPROVE_PUBLISH_UNRESOLVED_ACTION,
    reason: 'The owner accepts the descoped clause.',
  });
  const person: Principal = {
    id: 'operator',
    subject: { type: 'person', displayName: 'Operator' },
    roles: [],
  };
  const resolve = (
    request: typeof params,
    dependencies: Parameters<typeof runResolveDecision>[2] = {},
  ) =>
    runWithSessionOriginator(person, () =>
      runResolveDecision(request, () => {}, {
        assertGatePrerequisites: async () => readiness,
        resumeRun: async () => {},
        ...dependencies,
      }),
    );
  return { ...f, readiness, params, resolve };
}

test('accepting review findings needs a person, a written reason and the shown findings', async (t) => {
  const f = await acceptFixture(t);
  assert.equal(f.params.findingsDigest, 'sha256:shown');
  await assert.rejects(f.resolve(f.params), /authenticated human publish gate/);
  const person = { authorizeEvidenceAttestation: () => approver };
  await assert.rejects(f.resolve({ ...f.params, reason: ' ' }, person), /written reason/);
  await assert.rejects(f.resolve({ ...f.params, findingsDigest: undefined }, person), /digest/);
  await assert.rejects(
    f.resolve({ ...f.params, findingsDigest: 'sha256:stale' }, person),
    /findings changed since they were shown/,
  );
  assert.equal(getRun(f.run.id)!.decisions[0].resolvedAt, undefined);
  assert.equal(getRun(f.run.id)!.decisions[0].publicationApproval, undefined);
});

test('accepted findings are recorded with the reason, head and approver, and disclosed in the PR', async (t) => {
  const f = await acceptFixture(t);
  const result = await f.resolve(f.params, { authorizeEvidenceAttestation: () => approver });
  const saved = result.run.decisions[0]!;
  assert.equal(saved.resolvedAction, APPROVE_PUBLISH_UNRESOLVED_ACTION);
  assert.deepEqual(saved.publicationApproval?.acceptedFindings, {
    findings: f.readiness.findings,
    digest: 'sha256:shown',
  });
  assert.equal(saved.publicationApproval?.reason, 'The owner accepts the descoped clause.');
  assert.equal(saved.publicationApproval?.headSha, f.prepared.headSha);
  assert.deepEqual(saved.publicationApproval?.approver, approver);
  const body = withPublicationProvenance(result.run, '## Summary\n\nChange.');
  assert.match(body, /## Accepted review findings/);
  assert.match(body, /Accepted by Operator \(operator\)/);
  assert.match(body, /The owner accepts the descoped clause\./);
  assert.match(body, /acceptance-status\.json:10: Owner gate\. \(review review-8\)/);
  assert.equal(withPublicationProvenance(result.run, body), body);
  // Finalize and replay refuse once the head's open findings differ from the accepted set.
  assertAcceptedFindingsCurrent(saved, f.readiness);
  for (const readiness of [undefined, { ...f.readiness, findingsDigest: 'sha256:other' }])
    assert.throws(
      () => assertAcceptedFindingsCurrent(saved, readiness),
      /no longer match the open findings/,
    );
});

export async function combinedFixture(t: test.TestContext) {
  const f = await acceptFixture(t);
  const readiness: RunGateReadiness = {
    ...f.readiness,
    identity: { ...f.readiness.identity, headSha: f.prepared.headSha },
    reasons: [
      ...f.readiness.reasons,
      {
        code: 'evidence-policy-unsatisfied',
        prerequisite: 'evidence',
        evidencePolicy: 'claim-verdict',
        message: 'The finding describes missing production-state evidence.',
      },
    ],
  };
  if (f.decision.payload?.kind !== 'ready') throw new Error('Expected a ready gate fixture');
  f.decision.payload.gateReadiness = readiness;
  const params: RunResolveDecisionParams = {
    ...f.params,
    evidenceAttestationReason: 'I inspected and accept the evidence-policy gap.',
  };
  const resolve = (
    request: RunResolveDecisionParams = params,
    dependencies: Parameters<typeof runResolveDecision>[2] = {},
  ) => f.resolve(request, { assertGatePrerequisites: async () => readiness, ...dependencies });
  return { ...f, readiness, params, resolve };
}

test('combined approval records both person receipts and discloses both in one resolution', async (t) => {
  const f = await combinedFixture(t);
  const result = await f.resolve(f.params, { authorizeEvidenceAttestation: () => approver });
  const saved = result.run.decisions[0]!;
  assert.equal(saved.resolvedAction, APPROVE_PUBLISH_UNRESOLVED_ACTION);
  assert.equal(saved.publicationApproval?.acceptedFindings?.digest, f.readiness.findingsDigest);
  assert.deepEqual(saved.publicationApproval?.approver, approver);
  assert.deepEqual(saved.evidenceAttestation?.approver, approver);
  assert.equal(saved.evidenceAttestation?.packageHash, saved.publicationApproval?.packageHash);
  assert.equal(saved.evidenceAttestation?.reason, f.params.evidenceAttestationReason);
  assert.equal(saved.evidenceAttestation?.waivedReasons.length, 1);
  assert.equal(saved.evidenceAttestation?.waivedReasons[0]!.code, 'evidence-policy-unsatisfied');
  const body = withPublicationProvenance(result.run, '## Summary\n\nChange.');
  assert.match(body, /### Accepted review findings/);
  assert.match(body, /### Evidence policy attestation/);
  assert.equal(withPublicationProvenance(result.run, body), body);
});

test('combined receipts must both remain bound to the person, package and current findings at finalize', async (t) => {
  const f = await combinedFixture(t);
  const result = await f.resolve(f.params, { authorizeEvidenceAttestation: () => approver });
  const saved = result.run.decisions[0]!;
  assertAcceptedFindingsCurrent(saved, f.readiness);
  assertEvidenceAttestationReceipt(result.run, saved, f.prepared);
  for (const missing of ['evidence', 'findings'] as const) {
    const changed = structuredClone(saved);
    if (missing === 'evidence') changed.evidenceAttestation = undefined;
    else changed.publicationApproval!.acceptedFindings = undefined;
    assert.throws(
      () => assertEvidenceAttestationReceipt(result.run, changed, f.prepared),
      /does not bind|do not bind/,
    );
  }
  assert.throws(
    () =>
      assertAcceptedFindingsCurrent(saved, { ...f.readiness, findingsDigest: 'sha256:changed' }),
    /no longer match/,
  );
  const changed = structuredClone(saved);
  changed.evidenceAttestation!.approver = { ...approver, principalId: 'another-person' };
  assert.throws(
    () => assertEvidenceAttestationReceipt(result.run, changed, f.prepared),
    /same person/,
  );
});

test('combined approval refuses missing consent, changed findings and other blockers without either receipt', async (t) => {
  for (const scenario of [
    'missing-consent',
    'blank-consent',
    'stale-findings',
    'extra-blocker',
    'changed-package',
  ] as const) {
    const f = await combinedFixture(t);
    const request = { ...f.params };
    if (scenario === 'missing-consent') request.evidenceAttestationReason = undefined;
    if (scenario === 'blank-consent') request.evidenceAttestationReason = ' ';
    if (scenario === 'stale-findings') request.findingsDigest = 'sha256:stale';
    if (scenario === 'extra-blocker')
      f.readiness.reasons.push({
        code: 'publication-secret-values',
        prerequisite: 'evidence',
        message: 'Secret scan finding',
      });
    if (scenario === 'changed-package') f.readiness.identity.packageHash = 'changed';
    await assert.rejects(f.resolve(request, { authorizeEvidenceAttestation: () => approver }));
    const saved = getRun(f.run.id)!.decisions[0]!;
    assert.equal(saved.resolvedAt, undefined, scenario);
    assert.equal(saved.evidenceAttestation, undefined, scenario);
    assert.equal(saved.publicationApproval, undefined, scenario);
  }
});

test('changing the person before combined consumption leaves both receipts unwritten', async (t) => {
  const f = await combinedFixture(t);
  let checks = 0;
  await assert.rejects(
    f.resolve(f.params, {
      authorizeEvidenceAttestation: () =>
        ++checks < 3 ? approver : { ...approver, credentialId: 'changed-device' },
    }),
    /approver changed/,
  );
  const saved = getRun(f.run.id)!.decisions[0]!;
  assert.equal(saved.resolvedAt, undefined);
  assert.equal(saved.evidenceAttestation, undefined);
  assert.equal(saved.publicationApproval, undefined);
});

test('a reviewed policy shortfall with no open findings records the person override and empty checked digest', async (t) => {
  const f = await acceptFixture(t);
  f.readiness.findings = [];
  f.readiness.findingsDigest = `sha256:${createHash('sha256').update('[]').digest('hex')}`;
  f.readiness.reasons[0].message = 'Configured review count is not satisfied';
  const result = await f.resolve(
    {
      ...f.params,
      findingsDigest: f.readiness.findingsDigest,
      reason: 'I reviewed the result and approve this policy exception.',
    },
    { authorizeEvidenceAttestation: () => approver },
  );
  const saved = result.run.decisions[0];
  assert.equal(saved.resolvedAction, APPROVE_PUBLISH_UNRESOLVED_ACTION);
  assert.deepEqual(saved.publicationApproval?.acceptedFindings, {
    findings: [],
    digest: f.readiness.findingsDigest,
  });
  assert.deepEqual(saved.publicationApproval?.approver, approver);
  assertAcceptedFindingsCurrent(saved, f.readiness);
  const body = withPublicationProvenance(result.run, '## Summary\n\nChange.');
  assert.match(body, /Publication review policy was explicitly overridden/);
  assert.match(body, /No open review findings were recorded/);
  assert.match(body, /I reviewed the result and approve this policy exception/);
});

function inboxDecision(id: string, type: RunDecision['type']): RunDecision {
  return {
    id,
    type,
    title: type,
    description: '',
    actions: [{ id: 'dismiss', label: 'Dismiss', style: 'secondary' }],
    createdAt: new Date().toISOString(),
  };
}

function doneRun(t: test.TestContext, decisions: RunDecision[]): Run {
  const run = createRun({ flowType: 'dev', project: 'inbox-proj', ticketOrPr: 'INBOX-1' });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString(), decisions });
  t.after(async () => {
    if (!getRun(run.id)) return;
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return getRun(run.id)!;
}

test('a done run lists no gate it can no longer consume', async (t) => {
  const gatesOnly = doneRun(t, [
    inboxDecision('orphan-human-gate', 'engine_human_gate'),
    inboxDecision('orphan-review-posting', 'engine_review_posting'),
  ]);
  const mixed = doneRun(t, [
    inboxDecision('mixed-human-gate', 'engine_human_gate'),
    inboxDecision('mixed-blocked', 'blocked_alert'),
  ]);

  assert.equal(completedDecisionExpiresAt(gatesOnly), undefined, 'no deadline for orphan gates');
  assert.notEqual(completedDecisionExpiresAt(mixed), undefined);

  const listed = (await decisionList()).decisions.map((entry) => entry.id);
  for (const id of ['orphan-human-gate', 'orphan-review-posting', 'mixed-human-gate'])
    assert.ok(!listed.includes(id), `${id} is not listed`);
  assert.ok(listed.includes('mixed-blocked'), 'a consumable decision on a done run stays listed');

  updateRun(mixed.id, { status: 'human-gating', completedAt: undefined });
  assert.ok(
    (await decisionList()).decisions.some((entry) => entry.id === 'mixed-human-gate'),
    'the same gate on a live run is listed',
  );
  await assert.rejects(
    decisionResolve({ decisionId: 'orphan-human-gate', actionId: 'dismiss' }),
    'an unlisted orphan gate is not resolvable either',
  );
  assert.equal(getRun(gatesOnly.id)!.status, 'done', 'the run outcome is untouched');
});
