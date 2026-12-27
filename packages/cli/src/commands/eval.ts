import { readFileSync } from 'node:fs';

import type { Command } from 'commander';

import {
  type EvalCaseCoverage,
  type EvalCoverageCase,
  type EvalCoveragePreflightParams,
  type EvalCoveragePreflightResult,
  type EvalHostCoverage,
  Methods,
} from '@farmslot/protocol';

import { green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

import { registerEvalDatasetCommand } from './eval-dataset.js';
import { registerEvalIntakeCommand } from './eval-intake.js';
import { registerEvalRunCommand } from './eval-run.js';
import { resolveRpcGatewayTimeoutMs } from './rpc.js';

interface CoverageOptions {
  project: string;
  base?: string[];
  cases?: string;
  platform?: string;
  machine?: string[];
}

/** A cases file holds the RPC's `cases` array, or an object with it and its shared defaults. */
export function readCoverageCases(
  file: string,
): Pick<EvalCoveragePreflightParams, 'cases' | 'platform' | 'machines'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(
      `Cannot read cases from ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const split = (
    Array.isArray(parsed) ? { cases: parsed } : parsed
  ) as EvalCoveragePreflightParams | null;
  if (!Array.isArray(split?.cases))
    throw new Error(`${file} must hold an array of cases, or an object with a cases array`);
  const { cases, platform, machines } = split;
  return { cases, platform, machines };
}

export function coverageParams(options: CoverageOptions): EvalCoveragePreflightParams {
  const split = options.cases ? readCoverageCases(options.cases) : undefined;
  const platform = options.platform ?? split?.platform;
  const machines = options.machine?.length ? options.machine : split?.machines;
  const cases: EvalCoverageCase[] = [
    ...(split?.cases ?? []),
    ...(options.base ?? []).map((baseSha) => ({ baseSha })),
  ];
  if (!cases.length) throw new Error('Name the commits to check with --base or --cases');
  return {
    project: options.project,
    cases,
    ...(platform !== undefined ? { platform } : {}),
    ...(machines !== undefined ? { machines } : {}),
  };
}

function hostText(host: EvalHostCoverage): string {
  const where = [host.machine, host.platform].filter(Boolean).join('/');
  if (host.artifact) {
    const { match, runId, revision, source } = host.artifact;
    return `${where}  ${match} build ${runId} at ${revision.slice(0, 12)}${source ? ` (${source})` : ''}`;
  }
  const reason = [
    host.nativeFingerprint && `fingerprint ${host.nativeFingerprint}`,
    host.detail?.split('\n')[0],
  ]
    .filter(Boolean)
    .join('; ');
  return `${where}  ${host.status}${reason ? `: ${reason}` : ''}`;
}

function caseText(entry: EvalCaseCoverage): string {
  const paint = entry.status === 'covered' ? green : entry.status === 'unverified' ? yellow : red;
  const hosts = entry.hosts.length
    ? entry.hosts.map(hostText)
    : ['no enabled slot matches this case'];
  return `${paint(entry.status)}  ${entry.id}\n${hosts.map((line) => `  ${line}\n`).join('')}`;
}

export function formatCoverage(result: EvalCoveragePreflightResult): string {
  const covered = result.cases.filter((entry) => entry.status === 'covered').length;
  const missing = result.missingBuilds.map(
    (build) =>
      `  ${build.nativeFingerprint ?? 'unknown fingerprint'} (${build.platform}, ${build.machines.join(', ')}): ${build.caseIds.join(', ')}\n`,
  );
  return [
    ...result.cases.map(caseText),
    `${covered}/${result.cases.length} cases covered\n`,
    ...(missing.length ? ['Missing native builds:\n', ...missing] : []),
  ].join('');
}

/** An uncovered split fails the command, so a sealing script can gate on its exit code. */
export function coverageFailure(result: EvalCoveragePreflightResult): Error | undefined {
  if (result.covered) return undefined;
  const open = result.cases.filter((entry) => entry.status !== 'covered');
  const missing = open.some((entry) => entry.status === 'missing-native-build');
  return Object.assign(
    new Error(`${open.length} of ${result.cases.length} cases have no confirmed native build`),
    {
      code: missing ? 'NATIVE_BUILD_MISSING' : 'NATIVE_COVERAGE_UNVERIFIED',
      userAction: missing
        ? 'Provision the missing builds or replace those cases before freezing the split.'
        : 'Fix the hosts reported unverified, then run the check again.',
      details: result,
    },
  );
}

export function registerEvalCommand(program: Command): void {
  const evals = program
    .command('eval')
    .description('Eval datasets, trial waves, case intake and split checks');
  registerEvalIntakeCommand(evals);
  registerEvalDatasetCommand(evals);
  registerEvalRunCommand(evals);

  evals
    .command('coverage')
    .description(
      'Check that hosts can install the native build of each eval base commit. Read-only: builds nothing and starts no run',
    )
    .requiredOption('--project <name>', 'Project the cases belong to')
    .option('--base <sha...>', 'Full base commit id; repeatable')
    .option(
      '--cases <file>',
      'JSON array of { id?, baseSha, platform?, machines? }, or { cases, platform?, machines? }',
    )
    .option('--platform <name>', 'Slot platform for cases that name none (default: all)')
    .option('--machine <name...>', 'Host for cases that name none; repeatable (default: all)')
    .action(async (options: CoverageOptions, cmd: Command) => {
      const { client, output } = resolveContext(cmd, {
        timeout: resolveRpcGatewayTimeoutMs(
          Methods.EVAL_COVERAGE_PREFLIGHT,
          {},
          cmd.optsWithGlobals().timeout,
        ),
      });
      const emit = createEmitter(output, cmd);
      try {
        const params = coverageParams(options);
        const result = await withProgress(
          `Checking ${params.cases.length} base commit(s)`,
          () => client.call<EvalCoveragePreflightResult>(Methods.EVAL_COVERAGE_PREFLIGHT, params),
          !emit.machine,
        );
        if (!emit.machine) output.write(formatCoverage(result));
        const failure = coverageFailure(result);
        if (failure) emit.fail(failure);
        else if (emit.machine) emit.ok(result);
      } catch (error) {
        emit.fail(error);
      }
    });
}
