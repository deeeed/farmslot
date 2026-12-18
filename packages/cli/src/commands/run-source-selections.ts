import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import {
  isSourceCommitId,
  sourcePatchSha256,
  type SourceSelection,
  validateSourcePatch,
  validateSourcePatchAggregate,
  validateSourceSelection,
  validateSourceSelections,
} from '@farmslot/protocol';

export interface RunSourceCliOptions {
  sourcePin?: string[];
  sourcePatch?: string[];
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** `run create` flags that pin declared sources for this one run. */
export const addRunSourceOptions = (command: Command) =>
  command
    .option(
      '--source-pin <sourceId=ref>',
      'Pin a declared source for this run: main, a pushed branch or a full commit SHA (repeatable)',
      collect,
    )
    .option(
      '--source-patch <sourceId=baseCommit:file.patch>',
      'Apply a local unified diff on a full base commit SHA for this run (repeatable)',
      collect,
    );

function splitOnce(raw: string, separator: string, flag: string, usage: string): [string, string] {
  const index = raw.indexOf(separator);
  if (index <= 0 || index === raw.length - 1)
    throw new Error(`${flag} expects ${usage}, got "${raw}".`);
  return [raw.slice(0, index), raw.slice(index + 1)];
}

function parseSourcePin(raw: string): SourceSelection {
  const [sourceId, ref] = splitOnce(raw, '=', '--source-pin', '<sourceId>=<ref>');
  if (ref === 'main') return { sourceId, selection: 'main' };
  return { sourceId, selection: isSourceCommitId(ref) ? 'commit' : 'branch', ref };
}

/** A short display name from the file name; the local path itself never leaves this machine. */
export function sourcePatchLabel(file: string): string | undefined {
  const label = path
    .basename(file)
    .replace(/\.(patch|diff)$/i, '')
    .replace(/[^A-Za-z0-9 ._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(label) ? label : undefined;
}

async function readPatchText(file: string): Promise<string> {
  const bytes = await readFile(file);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // A fatal decoder throws only on malformed input: report it as a non-UTF-8 patch.
    throw new Error(`--source-patch file ${file} is not UTF-8 text.`);
  }
}

async function parseSourcePatch(raw: string): Promise<SourceSelection> {
  const usage = '<sourceId>=<baseCommit>:<file.patch>';
  const [sourceId, rest] = splitOnce(raw, '=', '--source-patch', usage);
  const [baseCommit, file] = splitOnce(rest, ':', '--source-patch', usage);
  if (!isSourceCommitId(baseCommit))
    throw new Error(`--source-patch ${sourceId}: base commit must be a full 40- or 64-hex SHA.`);
  const patchContent = await readPatchText(file);
  const patchSha256 = await sourcePatchSha256(patchContent);
  const errors = await validateSourcePatch(patchContent, patchSha256);
  if (errors.length) throw new Error(`--source-patch ${sourceId}: ${errors.join(' ')}`);
  const label = sourcePatchLabel(file);
  return {
    sourceId,
    selection: 'local-patch',
    baseCommit,
    patchSha256,
    patchContent,
    ...(label ? { label } : {}),
  };
}

/** Parses and validates every source flag locally, before any gateway call. */
export async function buildSourceSelections(opts: RunSourceCliOptions): Promise<SourceSelection[]> {
  const selections = [
    ...(opts.sourcePin ?? []).map(parseSourcePin),
    ...(await Promise.all((opts.sourcePatch ?? []).map(parseSourcePatch))),
  ];
  for (const selection of selections) {
    const errors = validateSourceSelection(selection, undefined, { allowLocalPatch: true });
    if (errors.length) throw new Error(`Source ${selection.sourceId}: ${errors.join(' ')}`);
  }
  const errors = [
    ...validateSourceSelections(selections, undefined, { allowLocalPatch: true }),
    ...validateSourcePatchAggregate(selections),
  ];
  if (errors.length) throw new Error(`Invalid source selections: ${errors.join(' ')}`);
  return selections;
}

/** `run.create` params fragment; empty when no source flag was given. */
export async function runSourceParams(
  opts: RunSourceCliOptions,
): Promise<{ sourceSelections?: SourceSelection[] }> {
  const sourceSelections = await buildSourceSelections(opts);
  return sourceSelections.length ? { sourceSelections } : {};
}
