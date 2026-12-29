import assert from 'node:assert/strict';
import test from 'node:test';

import { EVIDENCE_ATTESTATION_ACTION, type RunGateReadiness } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderPublicationGatePanel } from './publication-gate-panel.js';

test('a gate with checked review findings asks for a reason before accepting and publishing them', () => {
  const readiness: RunGateReadiness = {
    state: 'not-ready',
    identity: { runId: 'run', generation: 1 },
    reasons: [
      {
        code: 'review-fix-required',
        prerequisite: 'review',
        message: 'Review rounds spent: 1 issue open',
        allowedReviewOverrides: ['approve-publish-unresolved'],
      },
    ],
    findings: [{ reviewId: 'review', file: 'src/a.ts', line: 3, description: 'Owner decision' }],
    findingsDigest: 'sha256:findings',
  };
  const input: Parameters<typeof renderPublicationGatePanel>[0] = {
    actions: [
      {
        id: 'approve-publish-unresolved',
        label: 'Accept Review Findings and Publish',
        style: 'danger',
      },
      { id: 'hold', label: 'Hold', style: 'secondary' },
    ],
    readiness,
    busy: false,
    pendingConfirm: null,
    reviewDisabled: false,
    changeReason: () => undefined,
    chooseAttestation: () => undefined,
    chooseAcceptFindings: () => undefined,
    invoke: () => undefined,
    requestReview: () => undefined,
  };
  const offered = litText(renderPublicationGatePanel(input));
  assert.match(offered, /gate-accept-findings/);
  assert.doesNotMatch(offered, /accept-findings-reason/);
  const accepting = litText(renderPublicationGatePanel({ ...input, acceptingFindings: true }));
  assert.match(accepting, /src\/a\.ts:3/);
  assert.match(accepting, /Owner decision/);
  assert.match(accepting, /accept-findings-reason/);
  assert.match(accepting, /Enter a reason before accepting the findings\./);
  const reasoned = litText(
    renderPublicationGatePanel({
      ...input,
      acceptingFindings: true,
      attestationReason: 'The owner accepts it.',
    }),
  );
  assert.match(reasoned, /Publishing accepts the open review findings\./);
  assert.match(reasoned, /Accept Review Findings and Publish/);
});

test('review and feedback are visible primary actions; inline blockers suppress the repeated footer', () => {
  const input: Parameters<typeof renderPublicationGatePanel>[0] = {
    actions: [
      { id: 'request-review', label: 'Request review', style: 'primary' },
      { id: 'send-feedback', label: 'Send back to agent', style: 'primary' },
      { id: 'hold', label: 'Hold', style: 'secondary' },
    ],
    readiness: {
      state: 'not-ready',
      identity: { runId: 'run', generation: 1 },
      reasons: [
        {
          code: 'review-result-required',
          prerequisite: 'review',
          message: 'Current-head review required.',
        },
      ],
    },
    busy: false,
    pendingConfirm: null,
    reviewDisabled: false,
    changeReason: () => undefined,
    chooseAttestation: () => undefined,
    chooseAcceptFindings: () => undefined,
    invoke: () => undefined,
    requestReview: () => undefined,
  };
  const panel = litText(renderPublicationGatePanel(input));
  const more = panel.indexOf('<details class="gate-more-actions"');
  assert.ok(more > panel.indexOf('Request review'));
  assert.ok(more > panel.indexOf('Send back to agent'));
  const inline = litText(renderPublicationGatePanel({ ...input, inlineBlockers: true }));
  assert.doesNotMatch(inline, /Current-head review required|Request review/);
  assert.match(inline, /Send back to agent/);
});

test('combined confirmation names the findings and evidence-policy gap being attested', () => {
  const readiness: RunGateReadiness = {
    state: 'not-ready',
    identity: { runId: 'run', generation: 1 },
    reasons: [
      {
        code: 'review-fix-required',
        prerequisite: 'review',
        message: 'Two open findings',
        allowedReviewOverrides: ['approve-publish-unresolved'],
      },
      {
        code: 'evidence-policy-unsatisfied',
        prerequisite: 'evidence',
        evidencePolicy: 'claim-verdict',
        message: 'The production-state evidence is missing.',
      },
    ],
    findings: [
      {
        reviewId: 'review',
        file: 'evidence-manifest.json',
        description: 'Supply production-state proof or accept the gap.',
      },
    ],
    findingsDigest: 'sha256:shown',
  };
  const text = litText(
    renderPublicationGatePanel({
      actions: [{ id: 'approve-publish-unresolved', label: 'Accept findings', style: 'danger' }],
      readiness,
      busy: false,
      pendingConfirm: null,
      reviewDisabled: false,
      changeReason: () => undefined,
      chooseAttestation: () => undefined,
      invoke: () => undefined,
      requestReview: () => undefined,
      acceptingFindings: true,
      attestationReason: 'I accept and attest.',
    }),
  );
  assert.match(text, /Override review policy, attest evidence and publish/);
  assert.match(text, /Supply production-state proof or accept the gap/);
  assert.match(text, /The production-state evidence is missing/);
  assert.match(text, /combined-evidence-gaps/);
  assert.match(text, /Reason for accepting findings and attesting evidence/);
});

test('the attestation trigger and its confirmation both say that the PR is published', () => {
  const input: Parameters<typeof renderPublicationGatePanel>[0] = {
    actions: [EVIDENCE_ATTESTATION_ACTION],
    readiness: {
      state: 'not-ready',
      identity: { runId: 'run', generation: 1 },
      reasons: [
        {
          code: 'evidence-policy-unsatisfied',
          prerequisite: 'evidence',
          evidencePolicy: 'claim-verdict',
          message: 'Evidence policy needs attestation.',
        },
      ],
    },
    busy: false,
    pendingConfirm: null,
    reviewDisabled: false,
    changeReason: () => undefined,
    chooseAttestation: () => undefined,
    chooseAcceptFindings: () => undefined,
    invoke: () => undefined,
    requestReview: () => undefined,
  };
  assert.match(litText(renderPublicationGatePanel(input)), /Attest and publish PR/);
  const attesting = litText(
    renderPublicationGatePanel({ ...input, attesting: true, attestationReason: 'Read it.' }),
  );
  assert.match(attesting, /gate-approve[\s\S]*Attest and publish PR/);
});
