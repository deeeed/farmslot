import path from 'node:path';

import {
  type HumanIntervention,
  isRecord,
  RecordedEvidenceReadError,
  type Run,
} from '@farmslot/protocol';

import { type EvidenceManifest, evidenceManifestArtifactPaths } from './evidence-manifest.js';

/**
 * ADR-081 §4.4: evidence a person may have shaped is kept and labelled, but it never stands in
 * for a machine-only proof. An attempt is clean only when it started after the person let go
 * and, on a shared device, after a later window proved the device clean again.
 */
export type HumanTaintOwner = Pick<Run, 'id' | 'humanInterventions'>;

/** When attempts started later than this are clean again; null while nothing can be. */
export function taintClearedAt(intervention: HumanIntervention): string | null {
  if (!intervention.endedAt) return null;
  return intervention.windowId ? (intervention.reisolatedAt ?? null) : intervention.endedAt;
}

const instant = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);

/** The intervention that taints an attempt, or undefined. An unreadable time counts as tainted. */
export function taintingIntervention(
  interventions: readonly HumanIntervention[],
  attempt: { startedAt?: unknown; endedAt?: unknown },
  /** Extra captures, such as a baseline, also count when they finished before the person came. */
  allowEarlier: boolean,
): HumanIntervention | undefined {
  const started = instant(attempt.startedAt);
  const ended = instant(attempt.endedAt);
  return interventions.find((intervention) => {
    if (allowEarlier && ended < instant(intervention.startedAt)) return false;
    const cleared = taintClearedAt(intervention);
    return cleared === null || !(started > instant(cleared));
  });
}

function refusal(owner: HumanTaintOwner, what: string, intervention: HumanIntervention): Error {
  const state = !intervention.endedAt
    ? 'and still holds it. Release it first, then replay the full recipe'
    : intervention.windowId && !intervention.reisolatedAt
      ? 'on a shared device. Release the device, acquire it again so it is isolated afresh, then replay the full recipe'
      : `until ${taintClearedAt(intervention)}. Replay the full recipe`;
  return new RecordedEvidenceReadError(
    'evidence-selection-invalid',
    `humanTainted: ${what} of run ${owner.id.slice(0, 8)} is operator evidence, not a machine-only proof: a person controlled its device from ${intervention.startedAt} ${state}.`,
  );
}

async function attemptTimes(
  artifactsDir: string,
  root: string,
  io: { readText(file: string): Promise<string | null> },
): Promise<{ startedAt?: unknown; endedAt?: unknown }> {
  const bytes = await io.readText(path.join(artifactsDir, root, 'summary.json'));
  if (bytes === null) return {};
  try {
    const summary: unknown = JSON.parse(bytes);
    return isRecord(summary) ? summary : {};
  } catch (cause) {
    throw new RecordedEvidenceReadError(
      'evidence-package-unverifiable',
      `The recipe attempt ${root} has an unreadable summary.json.`,
      { cause },
    );
  }
}

/** Publication admission. Without a recorded attempt nothing proves when the evidence was made. */
export async function assertNotHumanTainted(
  owner: HumanTaintOwner | undefined,
  evidence: {
    manifest: EvidenceManifest;
    selectedRoot?: string | null;
    additionalArtifactRoots?: readonly string[];
  },
  artifactsDir: string,
  io: { readText(file: string): Promise<string | null> },
): Promise<void> {
  const interventions = owner?.humanInterventions ?? [];
  if (!owner || interventions.length === 0) return;
  const { manifest, selectedRoot } = evidence;
  if (evidenceManifestArtifactPaths(manifest).length === 0) return;
  if (!selectedRoot) throw refusal(owner, 'the declared evidence', interventions[0]!);
  for (const root of new Set([selectedRoot, ...(evidence.additionalArtifactRoots ?? [])])) {
    const times = await attemptTimes(artifactsDir, root, io);
    const tainting = taintingIntervention(interventions, times, root !== selectedRoot);
    if (tainting) throw refusal(owner, `recipe attempt ${root}`, tainting);
  }
}
