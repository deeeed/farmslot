import path from 'node:path';

import { isRecord, PREPARE_PINNED_KINDS, type PreparePinnedKind } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/index.js';
import { slotDeletePath, slotFileExists, type SlotLocality } from '../core/slot-io.js';
import { shellQuote } from '../core/tmux.js';
import { FULL_COMMIT } from '../evals/blind-inputs.js';

/**
 * Pinned prepare: a comparison run with a start commit must run on a build of that
 * commit, or fail before its worker starts. The project's preflight installs the
 * build and reports what it installed in this receipt, in the slot runtime dir.
 */
export const PREPARE_ARTIFACT_RECEIPT = 'prepare-artifact.json';

/** The build a pinned prepare installed, as its receipt reported it. */
export interface PinnedPrepareArtifact {
  kind: PreparePinnedKind;
  baseSha: string;
  runId?: string;
  revision: string;
  platform: string;
}

/**
 * The profile a pinned run prepares with: the requested one if the platform's list
 * has it, otherwise the list's first entry. `compatibility` names the project's
 * compatibility profile, as it does for any prepare. Validation guarantees each
 * listed profile declares a pinned_kind.
 */
export function resolvePinnedProfile(
  projectJson: RawProjectJson,
  platform: string,
  requested?: string,
): { name: string; kind: PreparePinnedKind } {
  const pinned = projectJson.prepare?.pinned_profiles;
  if (pinned === undefined) {
    throw new Error(
      'The project declares artifact_check but no prepare.pinned_profiles, so a pinned comparison run has no build to install',
    );
  }
  const list = Array.isArray(pinned) ? pinned : pinned[platform];
  if (!list?.length) {
    throw new Error(`prepare.pinned_profiles has no entry for platform '${platform}'`);
  }
  const alias =
    requested === 'compatibility' ? projectJson.prepare?.compatibility_profile : undefined;
  const name = alias ?? requested ?? list[0];
  if (!list.includes(name)) {
    throw new Error(
      `A pinned comparison run cannot prepare with profile '${name}': it is not in prepare.pinned_profiles for ${platform} (allowed: ${list.join(', ')})`,
    );
  }
  const kind = PREPARE_PINNED_KINDS.find(
    (candidate) => candidate === projectJson.prepare?.profiles?.[name]?.pinned_kind,
  );
  if (!kind) throw new Error(`Pinned profile '${name}' declares no pinned_kind`);
  return { name, kind };
}

/** A JSON object from raw text, or undefined for anything else. */
export function parseJsonObject(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The reason a receipt gives for refusing the build, flattened to one line, or
 * undefined when it is not a refusal. The harness message ends in a "Next:" hint
 * that alone would hide the cause.
 */
export function receiptRefusal(receipt: Record<string, unknown> | undefined): string | undefined {
  if (receipt?.status !== 'failed') return undefined;
  const reason =
    typeof receipt.reason === 'string'
      ? receipt.reason
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .join('; ')
      : '';
  return reason || 'the preflight gave no reason';
}

/**
 * Check the receipt a pinned preflight wrote against the run. Every mismatch fails
 * the prepare: a build that cannot be shown to match the run's start commit must
 * not reach a worker.
 */
export function checkPrepareArtifactReceipt(
  raw: string | null,
  expected: { kind: PreparePinnedKind; baseSha: string; platform: string },
): PinnedPrepareArtifact {
  if (raw === null) {
    throw new Error(
      `The pinned preflight wrote no ${PREPARE_ARTIFACT_RECEIPT}: it must report the build it installed`,
    );
  }
  const receipt = parseJsonObject(raw);
  if (!receipt) throw new Error(`${PREPARE_ARTIFACT_RECEIPT} is not a JSON receipt object`);
  const refusal = receiptRefusal(receipt);
  if (refusal) throw new Error(`Pinned build refused: ${refusal}`);
  if (receipt.status !== 'ok') {
    throw new Error(`${PREPARE_ARTIFACT_RECEIPT} status must be ok or failed`);
  }
  if (receipt.kind !== expected.kind) {
    throw new Error(
      `${PREPARE_ARTIFACT_RECEIPT} receipt kind '${String(receipt.kind)}' does not match profile kind '${expected.kind}'`,
    );
  }
  if (receipt.platform !== expected.platform) {
    throw new Error(
      `${PREPARE_ARTIFACT_RECEIPT} receipt platform '${String(receipt.platform)}' does not match the slot platform '${expected.platform}'`,
    );
  }
  if (receipt.baseSha !== expected.baseSha) {
    throw new Error(
      `${PREPARE_ARTIFACT_RECEIPT} reports a build installed for base ${String(receipt.baseSha)}, not the run's start ${expected.baseSha}`,
    );
  }
  if (typeof receipt.revision !== 'string' || !FULL_COMMIT.test(receipt.revision)) {
    throw new Error(`${PREPARE_ARTIFACT_RECEIPT} revision must be a full commit id`);
  }
  const runId = typeof receipt.runId === 'string' && receipt.runId ? receipt.runId : undefined;
  if (expected.kind === 'runway' && !runId) {
    throw new Error(`${PREPARE_ARTIFACT_RECEIPT}: a runway receipt must name its run id`);
  }
  return {
    kind: expected.kind,
    baseSha: expected.baseSha,
    ...(runId ? { runId } : {}),
    revision: receipt.revision,
    platform: expected.platform,
  };
}

/**
 * Remove a receipt an earlier prepare left, so it cannot stand in for one this
 * preflight did not write. A remote slot's fs.delete refuses a missing path, so only
 * an existing file is deleted.
 */
export async function deleteStaleReceipt(ctx: SlotLocality, receiptPath: string): Promise<void> {
  if (await slotFileExists(ctx, receiptPath)) await slotDeletePath(ctx, receiptPath);
}

/**
 * Why a source receipt's build cannot stand for the run's start, or undefined. A
 * prepare replay keeps the worker's commits, so the built commit may descend from
 * the start; any other commit is a build of something else.
 */
export async function sourceBuildRefusal(
  repo: string,
  baseSha: string,
  revision: string,
  runGit: (command: string) => Promise<{ exitCode: number }>,
): Promise<string | undefined> {
  if (revision === baseSha) return undefined;
  const ancestry = await runGit(
    `git -C ${shellQuote(repo)} merge-base --is-ancestor ${shellQuote(baseSha)} ${shellQuote(revision)}`,
  );
  return ancestry.exitCode === 0
    ? undefined
    : `${PREPARE_ARTIFACT_RECEIPT} reports a source build of ${revision}, which does not descend from the run's start ${baseSha}`;
}

/**
 * Resolve the original Git metadata directory from a blind capsule's state.json
 * so preflight hooks (e.g. Runway base resolution) can query full commit ancestry
 * without exposing history to the worker.
 */
export function resolveBlindHistoryGitDir(stateRaw: string | null, capsulePath: string): string {
  const state = parseJsonObject(stateRaw);
  if (!state) {
    throw new Error('Blind capsule state.json is missing or not a JSON object');
  }
  if (state.originalIsDirectory === true) {
    return path.posix.join(capsulePath, 'original.entry');
  }
  if (state.originalIsDirectory === false) {
    if (typeof state.originalDirectory === 'string' && state.originalDirectory.trim()) {
      return state.originalDirectory.trim();
    }
    throw new Error('Blind capsule state.json is missing originalDirectory for worktree checkout');
  }
  throw new Error('Blind capsule state.json must declare boolean originalIsDirectory');
}

/**
 * Shell exports exposing `FARMSLOT_PREPARE_HISTORY_GIT_DIR` to preflight hooks when
 * prepare runs against a verified blind trial capsule.
 */
export async function blindHistoryGitDirExports(
  vars: SlotLocality,
  opts: { blindCapsulePath?: string } | undefined,
  readFile: (ctx: SlotLocality, filePath: string) => Promise<string | null>,
): Promise<string[]> {
  const capsulePath = opts?.blindCapsulePath;
  if (!capsulePath) return [];
  const statePath = path.posix.join(capsulePath, 'state.json');
  const stateRaw = await readFile(vars, statePath);
  const historyGitDir = resolveBlindHistoryGitDir(stateRaw, capsulePath);
  return [`export FARMSLOT_PREPARE_HISTORY_GIT_DIR=${shellQuote(historyGitDir)}`];
}

/** Resolve the commit passed to preflight artifact checks (real commit when scrubbed proof is active). */
export function resolvePrepareBaseSha(
  opts: { pinnedPrepareBaseSha?: string; blindBaseSha?: string } | undefined,
): string | undefined {
  return opts?.pinnedPrepareBaseSha ?? opts?.blindBaseSha;
}

/** Resolve FARMSLOT_PREPARE_BASE_SHA and pinned receipt base commit, keeping Runway pinned to the real commit. */
export function resolvePinnedPrepareBaseSha(
  pinnedPrepareBaseSha: string | undefined,
  fallbackSha: string,
): string {
  return pinnedPrepareBaseSha ?? fallbackSha;
}

/**
 * Shell exports for `FARMSLOT_PREPARE_BASE_SHA`. Exported for pinned runs and whenever
 * `pinnedPrepareBaseSha` is explicitly supplied (e.g. unpinned QA proof trials whose
 * capsule HEAD is a scrubbed commit rather than the real product commit).
 */
export function prepareBaseShaEnvExports(
  pinned: boolean,
  pinnedPrepareBaseSha: string | undefined,
  resolvedStartRef: { resolvedSha: string } | undefined,
): string[] {
  if (!pinned && !pinnedPrepareBaseSha) return [];
  const baseSha = pinnedPrepareBaseSha ?? resolvedStartRef?.resolvedSha;
  if (!baseSha) {
    throw new Error('A pinned prepare reached preflight with no resolved start');
  }
  return [`export FARMSLOT_PREPARE_BASE_SHA=${shellQuote(baseSha)}`];
}
