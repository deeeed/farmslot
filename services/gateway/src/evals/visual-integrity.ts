import { open, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  EVAL_MIN_VIDEO_DURATION_MS,
  type EvalMedia,
  type EvalVisualIntegrity,
  type EvalVisualPhase,
  type EvalVisualRejectionReason,
  type FamilyObservabilityArtifact,
  isRecord,
} from '@farmslot/protocol';

import { mapWithConcurrency } from '../core/concurrency.js';

import { newlyDeclaredSymbols, patchSymbolInCrash } from './visual-dirty-baseline.js';
import { type MediaProbe, probeImageBytes, probeVideoFile } from './visual-media-probe.js';
import { type SidecarRecord, sidecarRecord, sidecarVerdict } from './visual-sidecar-state.js';

/** Returns the file holding exactly the bytes the entry's digest names, or null. */
export type ArtifactFileResolver = (
  artifact: FamilyObservabilityArtifact,
) => Promise<string | null>;

export interface VisualIntegrityContext {
  artifacts: readonly FamilyObservabilityArtifact[];
  resolveFile: ArtifactFileResolver;
  /** Gateway-frozen candidate patch; without one the task's own `artifacts/diff.txt` is read. */
  patchPath?: string;
  /** Defaults to `ffprobe` on the gateway's PATH. */
  ffprobe?: string;
}

/** Records of what a run did, in the names recipe runners and workers give them. */
const RUN_RECORDS = new Set([
  'result.json',
  'steps.json',
  'observation.json',
  'summary.json',
  'trace.json',
]);
const CRASH_FILE = /\.(?:json|jsonl|ndjson|log|txt|out|err)$/i;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const PROBE_CONCURRENCY = 4;

interface RecipeFolder {
  /** Folder whose records describe the media, such as `artifacts/recipe-runs/<attempt>`. */
  root: string;
  phase?: EvalVisualPhase;
}

const PHASE_FOLDER = /^recipe-(baseline|before|after|fixed)(?:[-_]|$)/;
const PHASE_ATTEMPT = /^(?:recipe-)?(baseline|before|after|fixed)(?:[-_]|$)/;

function recipeFolder(artifactPath: string): RecipeFolder {
  const folders = artifactPath.split('/').slice(0, -1);
  for (const [index, name] of folders.entries()) {
    const pattern = folders[index - 1] === 'recipe-runs' ? PHASE_ATTEMPT : PHASE_FOLDER;
    const label = pattern.exec(name)?.[1];
    if (!label) continue;
    const phase = label === 'baseline' || label === 'before' ? 'baseline' : 'after';
    return { root: folders.slice(0, index + 1).join('/'), phase };
  }
  return { root: folders.slice(0, folders[1] === 'recipe-runs' ? 3 : 2).join('/') };
}

export function visualPhaseForPath(artifactPath: string): EvalVisualPhase | undefined {
  return recipeFolder(artifactPath).phase;
}

/** Reads a whole file, or the last part of an oversized one, where a crash ends up. */
async function readText(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const length = Math.min(size, MAX_TEXT_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Workers write these files by hand; an unparseable one is still scanned as plain text.
    return undefined;
  }
}

class VisualIntegrityChecker {
  readonly #byPath: Map<string, FamilyObservabilityArtifact>;
  readonly #records = new Map<string, Promise<SidecarRecord>>();
  readonly #probes = new Map<string, Promise<MediaProbe>>();
  readonly #crashes = new Map<string, Promise<string | undefined>>();
  #symbols?: Promise<ReadonlySet<string>>;

  constructor(private readonly context: VisualIntegrityContext) {
    this.#byPath = new Map(context.artifacts.map((artifact) => [artifact.path, artifact]));
  }

  async check(media: EvalMedia): Promise<EvalMedia> {
    const { path: mediaPath } = media.artifact;
    const { root, phase } = recipeFolder(mediaPath);
    const isVideo = media.role === 'eval-video';
    const probe = await this.#probe(media);
    const reasons: EvalVisualRejectionReason[] = [];
    const details: string[] = [];
    const reject = (reason: EvalVisualRejectionReason, detail: string) => {
      reasons.push(reason);
      details.push(detail);
    };
    const durationMs = probe.durationMs ?? (await this.#sidecarDuration(media));
    if (!probe.readable) reject('unreadable_media', probe.detail ?? 'unreadable media');
    else if (isVideo && durationMs === undefined)
      reject('unreadable_media', 'video length could not be measured');
    else if (durationMs !== undefined && durationMs < EVAL_MIN_VIDEO_DURATION_MS)
      reject('sub_1s_clip', `video lasts ${Math.round(durationMs)} ms`);
    const verdict = sidecarVerdict(mediaPath, await this.#sidecars(mediaPath, root), phase);
    if (verdict) reject(verdict.reason, verdict.detail);
    if (phase === 'baseline') {
      const symbol = await this.#baselineCrashSymbol(root);
      if (symbol) reject('dirty_baseline', `baseline crash names patch symbol ${symbol}`);
    }
    const visualIntegrity: EvalVisualIntegrity = {
      status: reasons.length > 0 ? 'rejected' : 'valid',
      ...(reasons.length > 0 ? { reasons, detail: details.join('; ') } : {}),
      ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs) }),
    };
    return { ...media, visualIntegrity };
  }

  /** A run often copies one recording to several names; each distinct file is probed once. */
  #probe({ artifact, role }: EvalMedia): Promise<MediaProbe> {
    return memo(this.#probes, `${role === 'eval-video'}:${artifact.sha256}`, async () => {
      const filePath = await this.context.resolveFile(artifact);
      if (!filePath) return { readable: false, detail: 'media bytes are missing' };
      if (role === 'eval-video') return probeVideoFile(filePath, this.context.ffprobe);
      return probeImageBytes(await readFile(filePath));
    });
  }

  /** Recorders note the measured length beside the video, never in the run's own records. */
  async #sidecarDuration({ artifact, role }: EvalMedia): Promise<number | undefined> {
    if (role !== 'eval-video') return undefined;
    for (const suffix of ['.timeline.json', '.capture.json', '.json']) {
      const sidecar = parseJson(await this.#text(`${artifact.path}${suffix}`));
      const durationMs = isRecord(sidecar) ? sidecar.durationMs : undefined;
      // Recorders write 0 or -1 for a length they do not know.
      if (typeof durationMs === 'number' && durationMs > 0) return durationMs;
    }
    return undefined;
  }

  /** Run records from the media's own folder up to its recipe folder. */
  #sidecars(mediaPath: string, root: string): Promise<SidecarRecord[]> {
    const paths: string[] = [];
    for (let dir = path.posix.dirname(mediaPath); ; dir = path.posix.dirname(dir)) {
      for (const name of RUN_RECORDS)
        if (this.#byPath.has(`${dir}/${name}`)) paths.push(`${dir}/${name}`);
      if (dir.length <= root.length) break;
    }
    return Promise.all(
      paths.map((file) =>
        memo(this.#records, file, async () =>
          sidecarRecord(parseJson(await this.#text(file)), file.endsWith('/observation.json')),
        ),
      ),
    );
  }

  #baselineCrashSymbol(root: string): Promise<string | undefined> {
    return memo(this.#crashes, root, async () => {
      const symbols = await (this.#symbols ??= this.#patchSymbols());
      if (symbols.size === 0) return undefined;
      for (const { path: file } of this.context.artifacts) {
        if (!file.startsWith(`${root}/`) || !CRASH_FILE.test(file)) continue;
        const text = await this.#text(file);
        const symbol = patchSymbolInCrash(text, parseJson(text), symbols);
        if (symbol) return symbol;
      }
      return undefined;
    });
  }

  async #patchSymbols(): Promise<ReadonlySet<string>> {
    const { patchPath } = this.context;
    return newlyDeclaredSymbols(
      patchPath ? await readFile(patchPath, 'utf8') : await this.#text('artifacts/diff.txt'),
    );
  }

  /** Empty when the run has no such artifact. Not cached: a run's logs can add up to gigabytes. */
  async #text(artifactPath: string): Promise<string> {
    const artifact = this.#byPath.get(artifactPath);
    const filePath = artifact ? await this.context.resolveFile(artifact) : null;
    return filePath ? readText(filePath) : '';
  }
}

function memo<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const found = cache.get(key) ?? load();
  cache.set(key, found);
  return found;
}

/** Checks every entry and returns it, in order, with `visualIntegrity` set. */
export async function checkVisualIntegrity(
  media: readonly EvalMedia[],
  context: VisualIntegrityContext,
): Promise<EvalMedia[]> {
  const checker = new VisualIntegrityChecker(context);
  const results = await mapWithConcurrency(media, PROBE_CONCURRENCY, (entry) =>
    checker.check(entry),
  );
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
