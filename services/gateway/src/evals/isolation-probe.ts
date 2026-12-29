// Minute-zero leak probe of a capsule trial. blind-git.py's `boundary` runs it on the first
// preparation only, since a re-prepared trial may already hold its worker's commits. The gateway
// keeps the result as trial evidence and refuses to start the worker when any history past the
// base, reference commit or repository fetch is reachable.
import path from 'node:path';

import {
  type EvalBlindTrial,
  type EvalTrialIsolation,
  isRecord,
  type Run,
} from '@farmslot/protocol';

import { type RawProjectJson, resolveSlot } from '../core/config.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';

import { sha256Text } from './package-store.js';
import { suppliedSource, usesTrialCdpPort } from './trial-policy.js';

export const ISOLATION_PROBE_FILENAME = 'isolation-probe.json';

export interface IsolationProbe {
  baseSha: string;
  logAllTip: string;
  reachableCommits: string[];
  refsPastBase: string[];
  remoteRefs: { name: string; sha: string }[];
  referenceCommits: { sha: string; readable: boolean }[];
  fetch: { url: string; exitCode: number | null; stderr: string };
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

function isIsolationProbe(value: unknown): value is IsolationProbe {
  return (
    isRecord(value) &&
    typeof value.baseSha === 'string' &&
    typeof value.logAllTip === 'string' &&
    isStrings(value.reachableCommits) &&
    isStrings(value.refsPastBase) &&
    Array.isArray(value.remoteRefs) &&
    value.remoteRefs.every(
      (ref) => isRecord(ref) && typeof ref.name === 'string' && typeof ref.sha === 'string',
    ) &&
    Array.isArray(value.referenceCommits) &&
    value.referenceCommits.every(
      (ref) => isRecord(ref) && typeof ref.sha === 'string' && typeof ref.readable === 'boolean',
    ) &&
    isRecord(value.fetch) &&
    typeof value.fetch.url === 'string' &&
    (value.fetch.exitCode === null || typeof value.fetch.exitCode === 'number') &&
    typeof value.fetch.stderr === 'string'
  );
}

const TRANSPORT_REFUSED = /transport '[^']+' not allowed/;
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi;
const redact = (text: string) => text.replace(URL_CREDENTIALS, '$1');

/** Each way the probed history exposes more than the trial base; empty when it is sealed. */
export function isolationProbeFailures(probe: IsolationProbe, blind: EvalBlindTrial): string[] {
  const base = blind.baseSha;
  const failures: string[] = [];
  if (probe.baseSha !== base) failures.push(`probe ran against ${probe.baseSha}, not the base`);
  if (probe.logAllTip !== base) failures.push(`git log --all tip is ${probe.logAllTip || 'empty'}`);
  const beyond = probe.reachableCommits.filter((sha) => sha !== base);
  if (beyond.length) failures.push(`commits past the base are reachable: ${beyond.join(', ')}`);
  if (probe.refsPastBase.length)
    failures.push(`refs point past the base: ${probe.refsPastBase.join(', ')}`);
  const remotes = probe.remoteRefs.filter((ref) => ref.sha !== base);
  if (remotes.length)
    failures.push(
      `remote-tracking refs past the base: ${remotes.map((ref) => ref.name).join(', ')}`,
    );
  const probed = probe.referenceCommits.map((ref) => ref.sha);
  if (
    probed.length !== blind.referenceCommits.length ||
    blind.referenceCommits.some((sha) => !probed.includes(sha))
  )
    failures.push('the probe did not check every reference commit');
  const readable = probe.referenceCommits.filter((ref) => ref.readable);
  if (readable.length)
    failures.push(`reference commits are readable: ${readable.map((ref) => ref.sha).join(', ')}`);
  // Only Git's own transport refusal proves the fetch is denied; a timeout, DNS or auth error does not.
  if (probe.fetch.exitCode === 0) failures.push(`fetching ${probe.fetch.url} succeeded`);
  else if (!TRANSPORT_REFUSED.test(probe.fetch.stderr))
    failures.push(
      `fetching ${probe.fetch.url} was not refused by the transport policy (exit ${probe.fetch.exitCode ?? 'none'})`,
    );
  return failures;
}

const PROBE_MISSING =
  'Blind trial minute-zero probe evidence is missing, so the worker does not start.';

/** A capsule trial's isolation, once verified and, outside proof and review trials, probed. */
export function verifiedIsolation(blind: EvalBlindTrial): EvalTrialIsolation {
  const isolation = blind.isolation;
  if (!isolation?.verifiedAt) throw new Error('Blind trial Git preparation has not been verified.');
  if (!suppliedSource(blind) && !isolation.probe) throw new Error(PROBE_MISSING);
  return isolation;
}

function browserCdpPort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error('Blind trial browser CDP port is missing or invalid.');
  return value;
}

/** The project's name for its provider root variable, when it declares a `*_PACKAGE_ROOT`. */
function providerRootEnv(projectJson: RawProjectJson): string | undefined {
  const name = projectJson.recipe?.provider.root?.env;
  return name && /^[A-Z_][A-Z0-9_]*_PACKAGE_ROOT$/.test(name) ? name : undefined;
}

/**
 * What the worker launch and its TASK.md read back: the capsule CDP port when this trial uses it,
 * the project's provider root variable and, on the first preparation, the recorded probe.
 */
export async function recordBoundaryReceipt(
  run: Run,
  blind: EvalBlindTrial,
  receipt: Record<string, unknown>,
  projectJson: RawProjectJson,
  slotResources: () => Promise<Record<string, unknown> | undefined> = async () =>
    (await resolveSlot(run.slotId!)).slot.resources,
): Promise<Pick<EvalTrialIsolation, 'browserCdpPort' | 'providerRootEnv' | 'probe'>> {
  const allocated = browserCdpPort(receipt.browserCdpPort);
  // A reviewer reads code only: with no port recorded, dispatch starts no trial browser.
  const usesPort = !blind.reviewInput && usesTrialCdpPort(projectJson, await slotResources());
  const recorded = {
    browserCdpPort: usesPort ? allocated : undefined,
    providerRootEnv: providerRootEnv(projectJson),
  };
  if (receipt.probe === undefined) {
    // A first capsule preparation asks its boundary for the probe; no answer is no evidence.
    if (!suppliedSource(blind) && !blind.isolation?.verifiedAt) throw new Error(PROBE_MISSING);
    return recorded;
  }
  const link = run.engineState?.evalExperiment;
  if (!link) throw new Error('Blind trial probe has no eval package to record into.');
  if (!isIsolationProbe(receipt.probe)) throw new Error('Invalid blind trial isolation probe.');
  const { fetch } = receipt.probe;
  const probe = {
    ...receipt.probe,
    fetch: { ...fetch, url: redact(fetch.url), stderr: redact(fetch.stderr) },
  };
  const failures = isolationProbeFailures(probe, blind);
  const probedAt = new Date().toISOString();
  const file = path.join(path.dirname(link.packagePath), ISOLATION_PROBE_FILENAME);
  const text = `${JSON.stringify({ runId: run.id, probedAt, ...probe, failures }, null, 2)}\n`;
  await atomicWriteTextFile(file, text);
  if (failures.length)
    throw new Error(
      `Blind trial minute-zero probe failed, so the worker does not start: ${failures.join('; ')}`,
    );
  return { ...recorded, probe: { path: file, sha256: sha256Text(text), probedAt } };
}
