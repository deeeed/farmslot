// Import rules for skill-only bundles (ADR-039 Amendment 14). Other bundles never reach them.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import {
  type AgentContext,
  agentRoleLabel,
  contextIdFor,
  isSkillOnlyOrigin,
  primaryRoleForFlow,
  type Run,
  RUN_BUNDLE_TRANSCRIPT_RUNNERS,
  type RunBundleImportMode,
  type RunBundleManifest,
  type RunBundleRunEntry,
  type RunnerSessionArchiveRef,
} from '@farmslot/protocol';

import { TRANSCRIPT_MAX_BYTES, TRANSCRIPT_SESSION_KEY } from './pack-task/transcript.js';
import { uuidFromText } from './deterministic-id.js';
import { assertSafeRunId, resolvePathInsideRoot } from './safe-paths.js';

const transcriptPath = (taskKey: string, sessionKey: string) =>
  `transcripts/${taskKey}/${sessionKey}.jsonl`;

function assertTranscripts(entry: RunBundleRunEntry, manifest: RunBundleManifest): void {
  if (entry.transcripts === undefined) return;
  const valid =
    Array.isArray(entry.transcripts) &&
    entry.transcripts.every(
      ({ path: file, runner, sessionKey }) =>
        RUN_BUNDLE_TRANSCRIPT_RUNNERS.includes(runner) &&
        TRANSCRIPT_SESSION_KEY.test(sessionKey) &&
        entry.taskKey !== undefined &&
        file === transcriptPath(entry.taskKey, sessionKey) &&
        (manifest.entries[file]?.bytes ?? Infinity) <= TRANSCRIPT_MAX_BYTES,
    );
  if (!valid) throw new Error('Bundle lists an invalid transcript.');
}

/** Checks the origin fields of every entry. Returns whether the bundle holds skill-only work. */
export function checkSkillOnlyEntries(
  manifest: RunBundleManifest,
  mode: RunBundleImportMode,
): boolean {
  const entries = manifest.runs.filter(({ origin }) => origin !== undefined);
  if (entries.length === 0) return false;
  if (mode === 'mirror')
    throw new Error(
      'mirror import refused: no gateway owned the id of a skill-only run — import it without --keep-ids',
    );
  // The id names a lock file and seeds the run ids.
  if (!manifest.bundleId) throw new Error('Skill-only bundle has no bundle id.');
  assertSafeRunId(manifest.bundleId);
  for (const entry of entries) {
    if (!isSkillOnlyOrigin(entry.origin)) throw new Error('Bundle has an invalid run origin.');
    if (!entry.taskKey || !manifest.entries[`tasks/${entry.taskKey}/TASK.md`])
      throw new Error('Skill-only bundle has no task files.');
    assertTranscripts(entry, manifest);
  }
  return true;
}

/** One pack gives one run id per mode, in the two shapes `assertSafeRunId` accepts. */
export function skillOnlyRunId(
  bundleId: string,
  originalRunId: string,
  mode: RunBundleImportMode,
): string {
  const id = uuidFromText(`skill-only-import:${bundleId}:${originalRunId}:${mode}`);
  return mode === 'seed' ? id : `ref-${id.slice(0, 8)}-${id.slice(24)}`;
}

/** The run an earlier import of this pack made, in either mode, live or archived. */
export function existingSkillOnlyRun(
  runsDir: string,
  manifest: RunBundleManifest,
  entry: RunBundleRunEntry,
): { id: string; record: string } | undefined {
  if (!entry.origin) return undefined;
  const modes: RunBundleImportMode[] = ['seed', 'reference-only'];
  return modes
    .map((mode) => skillOnlyRunId(manifest.bundleId!, entry.originalRunId, mode))
    .flatMap((id) =>
      [runsDir, path.join(runsDir, 'archive')].map((dir) => ({
        id,
        record: path.join(dir, `${id}.json`),
      })),
    )
    .find(({ record }) => existsSync(record));
}

/** Copies the entry's listed transcripts into the session archive and adds refs to the run. */
export function restoreTranscripts(input: {
  bundleDir: string;
  runsDir: string;
  manifest: RunBundleManifest;
  entry: RunBundleRunEntry;
  run: Run;
}): Run {
  const { entry, manifest, run } = input;
  if (!entry.origin || !entry.transcripts?.length) return run;
  const role = primaryRoleForFlow(run.flowType);
  const contextId = contextIdFor(role);
  const capturedAt = run.importProvenance?.importedAt ?? run.updatedAt;
  const refs = entry.transcripts.map((transcript): RunnerSessionArchiveRef => {
    const meta = manifest.entries[transcript.path]!;
    const relativeDir = `session-archives/${run.id}/${contextId}/${transcript.sessionKey}`;
    const target = path.join(input.runsDir, relativeDir);
    mkdirSync(target, { recursive: true });
    cpSync(
      resolvePathInsideRoot(path.resolve(input.bundleDir), transcript.path),
      path.join(target, 'transcript.jsonl'),
    );
    return {
      status: 'captured',
      kind: 'jsonl',
      runner: transcript.runner,
      relativeDir,
      sessionKey: transcript.sessionKey,
      sha256: meta.sha256,
      sizeBytes: meta.bytes,
      capturedAt,
    };
  });
  const latest = refs.at(-1)!;
  const context: AgentContext = {
    id: contextId,
    role,
    label: agentRoleLabel(role),
    status: run.status === 'failed' ? 'failed' : 'complete',
    slotId: null,
    runId: run.id,
    runner: latest.runner,
    model: run.metrics.model,
    runnerSessionId: latest.sessionKey,
    runnerSessionArchive: latest,
    runnerSessionArchives: refs,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    updatedAt: run.updatedAt,
  };
  return {
    ...run,
    agentContexts: [...(run.agentContexts ?? []).filter(({ id }) => id !== contextId), context],
  };
}
