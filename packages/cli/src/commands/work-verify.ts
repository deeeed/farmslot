import path from 'node:path';

import type { Command } from 'commander';

import {
  COMMAND_CAPTURE_FORMAT,
  commandCaptureResolver,
  MAX_SNAPSHOT_BYTES,
  ObservableWorkError,
  parseStrictJsonObject,
  parseWorkSnapshot,
  type ProofResolver,
  type ProofTarget,
  readGitSubject,
  readNamedFile,
  readWorkUnit,
  unitEvidenceStore,
  verifyWorkProof,
  WORK_ID,
  type WorkSnapshot,
} from '@farmslot/agent-runtime/observable-work';

import { requireId, rootFlags, type RootOptions, store } from './work-common.js';
import { usage } from './work-input.js';
import { describeUnit, runWorkCommand, type WorkCallContext } from './work-output.js';

// `check` validates a snapshot; `verify` reports a proof's three checks (spec §6) separately.

interface VerifyOptions extends RootOptions {
  store?: string;
  repo?: string;
  head?: string;
  runResult?: string;
  requirePass?: boolean;
}

type TargetSource = 'argument' | 'current-checkout';

function registerCheck(work: Command): void {
  rootFlags(work.command('check [id-or-file]'))
    .description('Validate one snapshot: a unit id under the root, or the path of a file')
    .action(async (target: string | undefined, options: RootOptions, cmd: Command) => {
      const context: WorkCallContext = { root: options.root };
      await runWorkCommand(cmd, context, () => {
        if (target === undefined) throw usage('a unit id or a snapshot file is required');
        // Any other text is a path, so ./<id> still names a file that looks like an id.
        const snapshot = WORK_ID.test(target)
          ? readWorkUnit(store(options, context).root, target).snapshot
          : parseWorkSnapshot(readNamedFile(target, MAX_SNAPSHOT_BYTES));
        const profiles = ['L0', 'L1', 'D', 'P'];
        return {
          data: { valid: true, snapshot, supportedProfiles: profiles },
          text: `valid\n${describeUnit(snapshot)}\n`,
        };
      });
    });
}

/**
 * The target the reader selects. A captured command is checked against the checkout this reader
 * runs in, read from Git now, never against the subject the evidence names.
 */
function selectTarget(
  options: VerifyOptions,
  snapshot: WorkSnapshot,
): { target: ProofTarget; source: TargetSource } | undefined {
  if ((options.repo === undefined) !== (options.head === undefined))
    throw usage(
      '--repo and --head name one target; give both',
      options.repo === undefined ? { '--repo': '<owner/name>' } : { '--head': '<sha>' },
    );
  if (options.repo === '' || options.head === '')
    throw usage('--repo and --head must not be empty', {
      '--repo': '<owner/name>',
      '--head': '<sha>',
    });
  if (options.repo !== undefined && options.head !== undefined)
    return { target: { repo: options.repo, revision: options.head }, source: 'argument' };
  if (snapshot.proof?.format !== COMMAND_CAPTURE_FORMAT) return undefined;
  try {
    const { repo, revision } = readGitSubject(process.cwd());
    return { target: { repo, revision }, source: 'current-checkout' };
  } catch (error) {
    // Outside a worktree there is no current checkout: the target stays unknown, as reported.
    if (error instanceof ObservableWorkError) return undefined;
    throw error;
  }
}

async function evidenceRegistry(options: VerifyOptions, root: string, snapshot: WorkSnapshot) {
  let runResult: unknown;
  if (options.runResult !== undefined) {
    // Strict, because JSON.parse would let a second "runPassed" overrule the first.
    runResult = parseStrictJsonObject(readNamedFile(options.runResult, MAX_SNAPSHOT_BYTES));
  }
  const evidence = options.store === undefined ? undefined : path.resolve(options.store);
  // A captured command's evidence lives beside its unit unless the reader names another folder.
  const registry = new Map<string, ProofResolver>([
    [
      COMMAND_CAPTURE_FORMAT,
      commandCaptureResolver({
        store: evidence ?? unitEvidenceStore(root, snapshot.id),
        runResult,
      }),
    ],
  ]);
  // The Farmslot adapter needs the protocol package: load it only for a proof that may use it.
  const format = snapshot.proof?.format;
  if (evidence === undefined || format === undefined || format === COMMAND_CAPTURE_FORMAT)
    return registry;
  const { FARMSLOT_EVIDENCE_FORMAT, farmslotEvidenceResolver } =
    await import('@farmslot/agent-runtime/observable-work/farmslot');
  registry.set(FARMSLOT_EVIDENCE_FORMAT, farmslotEvidenceResolver({ store: evidence, runResult }));
  return registry;
}

function registerVerify(work: Command): void {
  rootFlags(work.command('verify [id]'))
    .description("Check a unit's proof: bytes, target and outcome, reported separately")
    .option('--store <dir>', 'Local evidence folder holding bundles/ and blobs/')
    .option('--repo <owner/name>', 'The repository you expect, chosen by you')
    .option('--head <sha>', 'The full commit you expect, for example the current PR head')
    .option('--run-result <file>', 'JSON run result you trust, from the run itself')
    .option('--require-pass', 'Exit 1 unless all three checks hold (verifiedPass is true)')
    .action(async (id: string | undefined, options: VerifyOptions, cmd: Command) => {
      const context: WorkCallContext = { id };
      await runWorkCommand(cmd, context, async () => {
        const { root } = store(options, context);
        const { snapshot } = readWorkUnit(root, requireId(id));
        const selected = selectTarget(options, snapshot);
        const report = verifyWorkProof(
          snapshot.proof,
          await evidenceRegistry(options, root, snapshot),
          selected?.target,
        );
        const target = selected ? { ...selected.target, source: selected.source } : null;
        return {
          data: {
            id: snapshot.id,
            seq: snapshot.seq,
            proof: snapshot.proof ?? null,
            target,
            ...report,
          },
          text: [
            report.summary,
            `  bytes: ${report.byteIntegrity}`,
            `  target: ${report.targetMatch}${target ? ` (${target.repo}@${target.revision}, ${target.source})` : ''}`,
            `  outcome: ${report.executionOutcome}${report.outcomeSource ? ` (recorded by ${report.outcomeSource})` : ''}`,
            ...report.reasons.map((reason) => `  ${reason}`),
            '',
          ].join('\n'),
          exitCode: options.requirePass && !report.verifiedPass ? 1 : 0,
        };
      });
    });
}

export function registerChecks(work: Command): void {
  registerCheck(work);
  registerVerify(work);
}
