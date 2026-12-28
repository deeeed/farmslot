/** Path rewriting for migrated documents. Large line-based files are streamed, never held whole. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { GatewayFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { expandHome } from '@farmslot/protocol/node/farmslot-home';

import { contentIdentity, fileIdentity, fileLines, info, within } from './paths-migrate-io.js';
import type { PathMapping, WriteStep } from './paths-migrate-plan.js';
import { migrateReviewPrompt } from './paths-migrate-review-prompt.js';

/** Each rewritten value once, however many records repeat it. */
type Changes = Map<string, string>;
/** The parts of a plan that decide a document's rewritten bytes. */
interface RewriteContext {
  legacy: GatewayFarmPaths;
  mappings: PathMapping[];
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export async function json(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8'));
}
export function translate(value: string, mappings: PathMapping[]): string {
  if (value === '~' || value.startsWith('~/')) {
    const expanded = expandHome(value);
    const target = translate(expanded, mappings);
    return target === expanded ? value : target;
  }
  if (value.startsWith('file://')) {
    const changed = translate(fileURLToPath(value), mappings);
    return changed === fileURLToPath(value) ? value : pathToFileURL(changed).href;
  }
  const match = mappings.find(({ source }) => within(source, value));
  return match ? match.target + value.slice(match.source.length) : value;
}
function rewrite(value: unknown, mappings: PathMapping[], changes: Changes): unknown {
  if (typeof value === 'string') {
    const target = translate(value, mappings);
    if (target !== value) changes.set(value, target);
    return target;
  }
  if (Array.isArray(value)) return value.map((child) => rewrite(child, mappings, changes));
  if (record(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        rewrite(key, mappings, changes),
        rewrite(child, mappings, changes),
      ]),
    );
  return value;
}

/** Index just past the JSON string that opens at `start`. The line is already valid JSON. */
function stringEnd(line: string, start: number): number {
  for (let end = line.indexOf('"', start + 1); end >= 0; end = line.indexOf('"', end + 1)) {
    let escapes = 0;
    while (line[end - 1 - escapes] === '\\') escapes++;
    if (escapes % 2 === 0) return end + 1;
  }
  return line.length;
}
/** Only replace top-level operational values. Keep every other byte of the row as recorded. */
function rewriteJournalRow(line: string, mappings: PathMapping[], changes: Changes): string {
  let result = '';
  let copied = 0;
  let depth = 0;
  let key = '';
  let start = 0;
  const finish = (end: number) => {
    if (key === 'info' || key === 'context') {
      const fragment = line.slice(start, end);
      const value = fragment.trim();
      const found: Changes = new Map();
      const updated = rewrite(JSON.parse(value), mappings, found);
      if (found.size) {
        const offset = start + fragment.indexOf(value);
        result += line.slice(copied, offset) + JSON.stringify(updated);
        copied = offset + value.length;
        for (const [source, target] of found) changes.set(source, target);
      }
    }
    key = '';
  };
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"') {
      const end = stringEnd(line, index);
      if (depth === 1) {
        let next = end;
        while (/\s/.test(line[next] ?? '')) next++;
        if (line[next] === ':') key = JSON.parse(line.slice(index, end));
      }
      index = end - 1;
    } else if (character === ':' && depth === 1) start = index + 1;
    else if (character === ',' && depth === 1) finish(index);
    else if (character === '{' || character === '[') depth++;
    else if (character === '}' || character === ']') {
      if (depth === 1) finish(index);
      depth--;
    }
  }
  return result + line.slice(copied);
}
async function* journalRows(
  file: string,
  mappings: PathMapping[],
  changes: Changes,
): AsyncGenerator<Buffer> {
  let first = true;
  for await (const row of fileLines(file)) {
    if (!first) yield Buffer.from('\n');
    first = false;
    if (!row.length) continue;
    const line = row.toString('utf8');
    JSON.parse(line);
    if (!line.includes('"info"') && !line.includes('"context"')) {
      yield row;
      continue;
    }
    const updated = rewriteJournalRow(line, mappings, changes);
    yield updated === line ? row : Buffer.from(updated);
  }
}
async function* jsonLines(
  file: string,
  mappings: PathMapping[],
  changes: Changes,
): AsyncGenerator<Buffer> {
  for await (const row of fileLines(file))
    if (row.length)
      yield Buffer.from(
        JSON.stringify(rewrite(JSON.parse(row.toString('utf8')), mappings, changes)) + '\n',
      );
}
async function rewriteJson(
  source: string,
  value: unknown,
  { legacy, mappings }: RewriteContext,
  changes: Changes,
): Promise<unknown> {
  if (
    path.dirname(source) === path.join(legacy.state.reviewWorkspaceSupport, 'admissions') &&
    record(value) &&
    typeof value.identity === 'string'
  )
    return {
      ...value,
      identity: JSON.stringify(rewrite(JSON.parse(value.identity), mappings, changes)),
    };
  const updated = rewrite(value, mappings, changes);
  if (
    path.dirname(path.dirname(source)) === path.join(legacy.state.runs, 'review-workspace-tasks') &&
    path.basename(source) === 'snapshot.json' &&
    record(value) &&
    record(value.workspace) &&
    typeof value.workspace.taskPath === 'string' &&
    record(updated) &&
    typeof updated.prompt === 'string'
  ) {
    const prompted: PathMapping[] = [];
    updated.prompt = await migrateReviewPrompt(
      updated.prompt,
      value.workspace.taskPath,
      (prior) => translate(prior, mappings),
      prompted,
    );
    for (const change of prompted) changes.set(change.source, change.target);
  }
  if (source === legacy.state.backlogFile && Array.isArray(updated))
    for (const item of updated) {
      if (!record(item) || typeof item.specPath !== 'string' || path.isAbsolute(item.specPath))
        continue;
      // Backlog readers resolve relative specs against the legacy checkout.
      const resolved = path.resolve(legacy.code.checkout, item.specPath);
      const target = translate(resolved, mappings);
      if (target !== resolved) {
        changes.set(item.specPath, target);
        item.specPath = target;
      }
    }
  return updated;
}
/** `source` is the original path, which selects the format; `file` is where its bytes are now. */
async function* renderDocument(
  file: string,
  source: string,
  context: RewriteContext,
  changes: Changes,
): AsyncGenerator<Buffer> {
  if (source.endsWith('.journal')) yield* journalRows(file, context.mappings, changes);
  else if (source.endsWith('.jsonl')) yield* jsonLines(file, context.mappings, changes);
  else {
    const updated = await rewriteJson(source, await json(file), context, changes);
    if (changes.size) yield Buffer.from(JSON.stringify(updated, null, 2) + '\n');
  }
}
async function* renderManifest(
  inputs: string[],
  mappings: PathMapping[],
  changes: Changes,
): AsyncGenerator<Buffer> {
  const values: Record<string, unknown>[] = [];
  for (const input of inputs) {
    const value = await json(input);
    if (!record(value)) throw new Error(`Invalid archive manifest: ${input}`);
    values.push(value);
  }
  const merged = {
    ...values[0],
    entries: values.flatMap((value) => (Array.isArray(value.entries) ? value.entries : [])),
  };
  yield Buffer.from(JSON.stringify(rewrite(merged, mappings, changes), null, 2) + '\n');
}
const CHUNK_BYTES = 1 << 20;
/** Join small rows, so a write never costs one system call per row. */
async function* batched(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of chunks) {
    pending.push(chunk);
    bytes += chunk.length;
    if (bytes < CHUNK_BYTES) continue;
    yield Buffer.concat(pending);
    pending = [];
    bytes = 0;
  }
  if (bytes) yield Buffer.concat(pending);
}

/** The step's new bytes. `input` is the document's current path; after its move, the target. */
export function renderWrite(
  context: RewriteContext,
  step: WriteStep,
  input = step.target,
): AsyncIterable<Buffer> {
  const { content } = step;
  if (content.kind === 'document')
    return batched(renderDocument(input, content.source, context, new Map()));
  if (content.kind === 'manifest')
    return renderManifest(content.inputs, context.mappings, new Map());
  return batched(inline(content.body));
}
async function* inline(body: string): AsyncGenerator<Buffer> {
  yield Buffer.from(body);
}
function pathChanges(changes: Changes): PathMapping[] {
  return [...changes].map(([source, target]) => ({ source, target }));
}

export function inlineStep(target: string, body: string, mode = 0o600): Promise<WriteStep> {
  return contentIdentity(inline(body)).then((after) => ({
    kind: 'write',
    target,
    after,
    content: { kind: 'inline', body },
    mode,
    rewrites: [],
  }));
}
/** The rewrite of one owned document, or nothing when it names no migrated path. */
export async function documentStep(
  source: string,
  context: RewriteContext,
): Promise<WriteStep | undefined> {
  const changes: Changes = new Map();
  const after = await contentIdentity(renderDocument(source, source, context, changes));
  if (!changes.size) return undefined;
  return {
    kind: 'write',
    source,
    target: translate(source, context.mappings),
    before: await fileIdentity(source),
    after,
    content: { kind: 'document', source },
    mode: (await info(source))!.mode & 0o777,
    rewrites: pathChanges(changes),
  };
}
/** `inputs` pairs each manifest with the place it occupies when the merged file is written. */
export async function manifestStep(
  target: string,
  inputs: PathMapping[],
  { mappings }: RewriteContext,
): Promise<WriteStep> {
  const changes: Changes = new Map();
  const sources = inputs.map((input) => input.source);
  const after = await contentIdentity(renderManifest(sources, mappings, changes));
  return {
    kind: 'write',
    source: sources.join(', '),
    target,
    ...((await info(target)) ? { before: await fileIdentity(target) } : {}),
    after,
    content: { kind: 'manifest', inputs: inputs.map((input) => input.target) },
    mode: 0o600,
    rewrites: pathChanges(changes),
  };
}
