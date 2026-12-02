import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ArtifactRef,
  type BeforeAttemptAttestation,
  type HumanPublicationAdoptionReceipt,
  isRecord,
  isRunArtifactMediaPath,
  PipelineSteps,
  type ReadyGatePrPackage,
  RecordedEvidenceReadError,
  type ReviewDiffSnapshot,
  type Run,
  type RunArtifactBundleRef,
  validateArtifactManifestDocument,
} from '@farmslot/protocol';

import { INTERNAL_ARTIFACT_COPY_EXCLUDES } from '../core/artifact-copy-policy.js';
import { getProjectField, loadProjectVars } from '../core/config.js';
import { assertHeavyWriteRoom } from '../core/heavy-write-room.js';
import {
  execLocal,
  farmslotRoot,
  inferArtifactPurpose,
  sanitizeLatestValidRecipeRunPointer,
} from '../core/index.js';
import { github } from '../integrations/github-client.js';

import { markerBaselineVerifier } from './baseline-debug-marker.js';
import { withPublicationProvenance } from './evidence-attestation.js';
import {
  autoDetectEvidenceManifest,
  buildEvidenceSection,
  type EvidenceManifest,
  evidenceManifestArtifactPaths,
  normalizeEvidenceManifestArtifactPath,
  validateEvidenceManifest,
} from './evidence-manifest.js';
import {
  exactEvidenceKeys,
  isUploadableMediaPath,
  resolveSelectedEvidenceRef,
} from './evidence-paths.js';
import {
  assertPublicationEvidenceSelection,
  type PublicationEvidenceSelection,
} from './publication-evidence-policy.js';
import { assertPublicationTextSafe, PublicationSecretError } from './publication-secrets.js';
import { retainedReadyGatePackage } from './ready-gate-package.js';
import { verifyFrozenPublicationEvidence } from './recorded-publication-evidence.js';
import { retainedRunArtifactManifest, retainedRunTaskDirectory } from './retained-artifacts.js';

// ─── LLM PR body rewrite ───

const REWRITE_SYSTEM_FALLBACK = `You rewrite GitHub PR descriptions. Output ONLY the rewritten markdown — no explanation, no fences, no preamble.`;

const REWRITE_RULES_FALLBACK = `Rules:
1. Replace ALL local path references to these files with proper markdown image/link embeds using the URLs above.
2. Images (.png, .jpg, .jpeg, .gif, .webp): use \`![descriptive alt](url)\`
3. Videos (.mp4, .mov): use \`[filename](url)\` (GitHub doesn't render video embeds)
4. Place images in the **Screenshots/Recordings** section. If it has a table format, put images in the table cells. If not, create a simple list.
5. Remove any remaining local file paths (starting with \`.task/\`, \`/Users/\`, \`/home/\`, \`/tmp/\`, \`file://\`) that don't have uploaded URLs.
6. Remove placeholder text like "_Evidence available in task artifacts — will be added by reviewer if needed._"
7. Do NOT change any other part of the PR description — keep all headings, text, checklists, code blocks exactly as-is.`;

async function rewritePRBodyWithLLM(
  project: string,
  body: string,
  artifactUrls: Map<string, string>,
): Promise<string> {
  const { callLLM } = await import('../llm/index.js');
  const { loadPromptTemplate } = await import('../core/prompt-templates.js');

  const urlMapStr = [...artifactUrls.entries()]
    .map(([name, url]) => `- ${name} → ${url}`)
    .join('\n');

  // Try project-specific template first
  const template = await loadPromptTemplate(project, 'pr-body-rewrite.md', {
    ARTIFACT_URL_MAP: urlMapStr,
  });

  const systemPrompt = template ?? REWRITE_SYSTEM_FALLBACK;
  const userPrompt = template
    ? `PR description:\n\n${body}`
    : `Here is a PR description that contains references to local artifact files (paths like \`.task/...\`, \`temp/...\`, or bare filenames like \`evidence-*.png\`, \`before.mp4\`, \`after.mp4\`).

These artifacts have been uploaded. Here is the filename → URL mapping:

${urlMapStr}

${REWRITE_RULES_FALLBACK}

PR description:

${body}`;

  const { getLLMConfig } = await import('../llm/config.js');
  const cfgLLM = getLLMConfig();
  await assertPublicationTextSafe(systemPrompt, userPrompt);
  const result = await callLLM({
    model: cfgLLM.intelligenceModel,
    provider: cfgLLM.defaultProvider,
    maxTokens: 8192,
    systemPrompt,
    userPrompt,
  });

  const rewritten = result.text.trim();
  await assertPublicationTextSafe(rewritten);
  if (rewritten.length < body.length * 0.3) {
    console.warn(
      `[run-completion] LLM rewrite suspiciously short (${rewritten.length} vs ${body.length}), rejecting`,
    );
    throw new Error('LLM output too short — likely truncated');
  }

  console.log(
    `[run-completion] LLM rewrote PR body (${result.usage.inputTokens ?? '?'}in/${result.usage.outputTokens ?? '?'}out)`,
  );
  return rewritten;
}

// ─── Artifact upload ───

async function fileDigestPrefix(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex')
    .slice(0, 16);
}

/** Preserve artifact hierarchy while treating every filename as literal URL data. */
export function uploadedArtifactUrl(baseUrl: string, file: string, digest: string): string {
  const encodedPath = file.split('/').map(encodeURIComponent).join('/');
  return `${baseUrl}/${encodedPath}?sha=${digest}`;
}

/** Git push can succeed locally while raw.githubusercontent.com is still 404 — verify before PR embed. */
export async function assertUploadedArtifactUrlsReachable(
  urlMap: Map<string, string>,
  options: { failOnError?: boolean },
): Promise<void> {
  const failures: string[] = [];
  for (const [file, url] of urlMap.entries()) {
    const probeUrl = url.split('?')[0] ?? url;
    try {
      const response = await fetch(probeUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) failures.push(`${file} (${response.status})`);
    } catch (err) {
      failures.push(`${file} (${(err as Error).message})`);
    }
  }
  if (failures.length === 0) return;
  const message = `artifact upload verification failed: ${failures.join(', ')}`;
  if (options.failOnError) throw new Error(message);
  console.warn(`[run-completion] ${message}`);
}

function evidenceRefsForPaths(paths: Iterable<string>): ArtifactRef[] {
  return [...new Set(paths)].map((artifactPath) => ({
    path: artifactPath,
    purpose: inferArtifactPurpose(artifactPath),
  }));
}

function evidenceSelectionSet(
  selectedEvidenceKeys: string[] | undefined,
  availablePaths: Iterable<string>,
): Set<string> | null {
  if (!selectedEvidenceKeys) return null;
  const candidates = evidenceRefsForPaths(availablePaths);
  const keys = new Set<string>();
  for (const key of selectedEvidenceKeys) {
    if (typeof key !== 'string' || !key.trim()) continue;
    const resolved = resolveSelectedEvidenceRef(key.trim(), candidates);
    for (const variant of exactEvidenceKeys(resolved?.path ?? key.trim())) keys.add(variant);
  }
  return keys;
}

function evidencePathSelected(file: string | undefined, selection: Set<string> | null): boolean {
  if (!selection) return true;
  if (!file) return false;
  return exactEvidenceKeys(file).some((variant) => selection.has(variant));
}

export function filterArtifactUrlsByEvidenceSelection(
  artifactUrls: Map<string, string>,
  selectedEvidenceKeys?: string[],
): Map<string, string> {
  const selection = evidenceSelectionSet(selectedEvidenceKeys, artifactUrls.keys());
  if (!selection) return artifactUrls;
  const filtered = new Map<string, string>();
  for (const [file, url] of artifactUrls.entries()) {
    if (evidencePathSelected(file, selection)) filtered.set(file, url);
  }
  return filtered;
}

export function expandEvidenceSelectionForManifest(
  manifest: EvidenceManifest | null | undefined,
  selectedEvidenceKeys?: string[],
): string[] | undefined {
  if (!selectedEvidenceKeys) return undefined;
  const selection = evidenceSelectionSet(
    selectedEvidenceKeys,
    evidenceManifestArtifactPaths(manifest),
  );
  if (!selection || !manifest) return selectedEvidenceKeys;

  const canonical = (key: string) =>
    normalizeEvidenceManifestArtifactPath(key, { mediaOnly: false }) ?? key;
  const expanded = new Set(selectedEvidenceKeys.map(canonical));
  const addIfPairSelected = (left?: string, right?: string) => {
    const leftSelected = left ? evidencePathSelected(left, selection) : false;
    const rightSelected = right ? evidencePathSelected(right, selection) : false;
    if (!leftSelected && !rightSelected) return;
    if (left) expanded.add(canonical(left));
    if (right) expanded.add(canonical(right));
  };

  for (const pair of manifest.before_after_pairs ?? []) {
    addIfPairSelected(pair.before, pair.after);
  }
  if (manifest.videos) {
    addIfPairSelected(manifest.videos.before, manifest.videos.after);
  }

  return [...expanded];
}

export function filterEvidenceManifestBySelection(
  manifest: EvidenceManifest,
  selectedEvidenceKeys?: string[],
): EvidenceManifest {
  const selection = evidenceSelectionSet(
    selectedEvidenceKeys,
    evidenceManifestArtifactPaths(manifest),
  );
  if (!selection) return manifest;

  const beforeAfterPairs = (manifest.before_after_pairs ?? [])
    .map((pair) => ({
      ...pair,
      before: evidencePathSelected(pair.before, selection) ? pair.before : undefined,
      after: evidencePathSelected(pair.after, selection) ? pair.after : undefined,
    }))
    .filter((pair) => pair.before || pair.after);
  const standalone = (manifest.standalone ?? []).filter((entry) =>
    evidencePathSelected(entry.file, selection),
  );
  const videos = manifest.videos
    ? {
        ...manifest.videos,
        before: evidencePathSelected(manifest.videos.before, selection)
          ? manifest.videos.before
          : undefined,
        after: evidencePathSelected(manifest.videos.after, selection)
          ? manifest.videos.after
          : undefined,
      }
    : undefined;

  return {
    ...manifest,
    before_after_pairs: beforeAfterPairs,
    standalone,
    videos: videos?.before || videos?.after ? videos : undefined,
  };
}

/** Recursively collect publishable media files under a directory, returning paths relative to baseDir. */
export async function collectUploadableMediaFiles(baseDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, prefix: string) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err) {
      console.warn(
        `[run-completion] failed to read media artifact directory ${dir}: ${(err as Error).message.slice(0, 200)}`,
      );
      return;
    }
    for (const name of entries) {
      const relativePath = prefix ? `${prefix}/${name}` : name;
      if (!shouldScanArtifactPath(relativePath)) continue;
      const full = path.join(dir, name);
      try {
        const s = await stat(full);
        if (s.isDirectory()) {
          await walk(full, relativePath);
        } else if (s.isFile() && isUploadableMediaPath(name)) {
          results.push(relativePath);
        }
      } catch (err) {
        console.warn(
          `[run-completion] failed to inspect media artifact ${full}: ${(err as Error).message.slice(0, 200)}`,
        );
      }
    }
  }
  await walk(baseDir, '');
  return results.sort();
}

export async function uploadArtifacts(
  run: Run,
  prNumber: number,
  selectedEvidenceKeys?: string[],
  options: { failOnError?: boolean; artifactBundle?: RunArtifactBundleRef } = {},
): Promise<Map<string, string>> {
  const urlMap = new Map<string, string>();
  const failOrReturnEmpty = (message: string): Map<string, string> => {
    if (options.failOnError) throw new Error(message);
    console.warn(`[run-completion] ${message}`);
    return urlMap;
  };
  const hasSelectedEvidence = Boolean(
    selectedEvidenceKeys?.some((key) => isUploadableMediaPath(key)),
  );
  if (!run.taskFile) {
    return hasSelectedEvidence
      ? failOrReturnEmpty('artifact upload failed: run has no task file')
      : urlMap;
  }

  let pv: Awaited<ReturnType<typeof loadProjectVars>> | null = null;
  try {
    pv = await loadProjectVars(run.project);
  } catch (err) {
    return failOrReturnEmpty(
      `artifact upload failed: project config unavailable (${(err as Error).message})`,
    );
  }
  const artifactsRepo = pv ? getProjectField(pv.projectJson, 'artifacts_repo') : '';
  if (!artifactsRepo) {
    return hasSelectedEvidence
      ? failOrReturnEmpty('artifact upload failed: project has no artifacts_repo configured')
      : urlMap;
  }

  const taskDir = await retainedRunTaskDirectory(run, options.artifactBundle);
  const artifactsDir = path.join(taskDir, 'artifacts');
  if (!existsSync(artifactsDir)) {
    return hasSelectedEvidence
      ? failOrReturnEmpty('artifact upload failed: artifacts directory is missing')
      : urlMap;
  }

  let files: string[];
  try {
    files = (await retainedRunArtifactManifest(run, options.artifactBundle))
      .filter(
        (artifact) =>
          artifact.path.startsWith('artifacts/') && isUploadableMediaPath(artifact.path),
      )
      .map((artifact) => artifact.path.slice('artifacts/'.length));
  } catch (err) {
    return failOrReturnEmpty(
      `artifact upload failed while scanning media: ${(err as Error).message}`,
    );
  }
  const selection = evidenceSelectionSet(selectedEvidenceKeys, files);
  if (selection) files = files.filter((file) => evidencePathSelected(file, selection));
  if (files.length === 0) {
    return hasSelectedEvidence
      ? failOrReturnEmpty('artifact upload failed: selected evidence files were not found')
      : urlMap;
  }

  const flow = run.flowType === 'review-pr' ? 'review' : run.flowType === 'dev' ? 'feature' : 'fix';
  const flowDir = flow === 'fix' ? 'fixes' : `${flow}s`;
  // Never replace media linked by a previous body before the new body is posted.
  const publicationId = `${prNumber}-evidence/${randomUUID()}`;
  const uploadScript = path.join(farmslotRoot(), 'scripts', 'gh-upload-asset.sh');

  let uploadDir = artifactsDir;
  let tempUploadDir: string | null = null;
  try {
    if (selection) {
      tempUploadDir = path.join(
        '/tmp',
        `farmslot-selected-artifacts-${run.id.slice(0, 8)}-${randomUUID()}`,
      );
      await assertHeavyWriteRoom(tempUploadDir);
      await mkdir(tempUploadDir, { recursive: true });
      for (const file of files) {
        const source = path.join(artifactsDir, file);
        const dest = path.join(tempUploadDir, file);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, await readFile(source));
      }
      uploadDir = tempUploadDir;
    }
    console.log(
      `[run-completion] uploading ${files.length} artifact(s) to ${artifactsRepo} (${flowDir}/${publicationId})`,
    );
    await execLocal(
      `bash '${uploadScript}' --dir '${uploadDir}' --artifacts-repo '${artifactsRepo}' --flow '${flow}' --id '${publicationId}'`,
    );
    const baseUrl = `https://raw.githubusercontent.com/${artifactsRepo}/main/${flowDir}/${publicationId}`;
    for (const f of files) {
      const digest = await fileDigestPrefix(path.join(artifactsDir, f));
      urlMap.set(f, uploadedArtifactUrl(baseUrl, f, digest));
    }
    console.log(`[run-completion] uploaded ${files.length} artifact(s): ${files.join(', ')}`);
    await assertUploadedArtifactUrlsReachable(urlMap, options);
  } catch (err) {
    return failOrReturnEmpty(`artifact upload failed: ${(err as Error).message}`);
  } finally {
    if (tempUploadDir) {
      try {
        await rm(tempUploadDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(
          `[run-completion] selected artifact staging cleanup failed: ${(err as Error).message.slice(0, 200)}`,
        );
      }
    }
  }
  return urlMap;
}

function selectedEvidenceKeyUploaded(key: string, artifactUrls: Map<string, string>): boolean {
  return Boolean(resolveSelectedEvidenceRef(key, evidenceRefsForPaths(artifactUrls.keys())));
}

export function assertSelectedEvidencePublished(
  selectedEvidenceKeys: readonly string[] | undefined,
  artifactUrls: Map<string, string>,
): void {
  const selected = (selectedEvidenceKeys ?? []).filter((key) =>
    typeof key === 'string' ? Boolean(key.trim()) && isUploadableMediaPath(key.trim()) : false,
  );
  if (selected.length === 0) return;

  const missing = selected.filter((key) => !selectedEvidenceKeyUploaded(key.trim(), artifactUrls));
  if (missing.length === 0) return;

  throw new Error(
    `Selected evidence was not published (${missing.length}/${selected.length} missing: ${missing.join(', ')}); refresh/fix artifact upload before publishing`,
  );
}

export interface PublishedEvidence {
  selectedEvidenceKeys: string[];
  artifactUrls: Map<string, string>;
}

export function expandPublicationEvidenceSelection(
  selection: PublicationEvidenceSelection,
): string[] {
  const selected = assertPublicationEvidenceSelection(selection);
  const expanded =
    expandEvidenceSelectionForManifest(selection.trustedEvidenceManifest, selected) ?? [];
  return assertPublicationEvidenceSelection({ ...selection, selectedEvidenceKeys: expanded });
}

export async function publishSelectedEvidence(
  run: Run,
  prNumber: number,
  selection: PublicationEvidenceSelection,
  artifactBundle?: RunArtifactBundleRef,
  headSha?: string,
  comparison?: ReviewDiffSnapshot,
): Promise<PublishedEvidence> {
  const selectedEvidenceKeys = expandPublicationEvidenceSelection(selection);
  await assertPublicationTextSafe(JSON.stringify(selection.trustedEvidenceManifest ?? null));
  await verifyFrozenPublicationEvidence(
    run,
    selection.evidenceManifest,
    selectedEvidenceKeys,
    artifactBundle,
    headSha,
    comparison,
  );
  const artifactUrls = await uploadArtifacts(run, prNumber, selectedEvidenceKeys, {
    failOnError: true,
    artifactBundle,
  });
  assertSelectedEvidencePublished(selectedEvidenceKeys, artifactUrls);
  return { selectedEvidenceKeys, artifactUrls };
}

// ─── PR body post-processing (sanitize + author checklist) ───

const BARE_EVIDENCE_FILENAME_PATTERN =
  /(^|[\s|(='"])(?:\.\/)?(?:before|after|evidence)[^/\s|)>'"]*\.(?:png|jpe?g|gif|webp|mp4|mov|webm)/gi;
const CODE_BLOCK_PATTERN = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_SPAN_PATTERN = /``[^`\n]+``|`[^`\n]+`/g;

const LOCAL_PR_BODY_PATH_PATTERNS: RegExp[] = [
  /file:\/\/\/[^\s)>'"]+/gi,
  /(^|[\s(='"])`?(?:\/Users|\/home|\/tmp)\/[^\s)>'"`]+/g,
  /(^|[\s(='"])`?(?:\.\/)?(?:\.task|temp|artifacts|screenshots|videos|recipe-runs)\/[^\s<)>'"`]+/gi,
  BARE_EVIDENCE_FILENAME_PATTERN,
];

function stripCodeBlocks(body: string): string {
  return body.replace(CODE_BLOCK_PATTERN, '');
}

const REMOTE_LINK_PATTERNS = [
  /<a\b[^>]*\bhref=["']https?:\/\/[^"']+["'][^>]*>[\s\S]*?<\/a>/gi,
  /<img\b[^>]*\bsrc=["']https?:\/\/[^"']+["'][^>]*>/gi,
  /!?\[[^\]]*\]\(https?:\/\/[^)]+\)/gi,
] as const;

function replaceRemoteLinks(body: string, replace: (link: string) => string): string {
  return REMOTE_LINK_PATTERNS.reduce(
    (value, pattern) => value.replace(pattern, (link) => replace(link)),
    body,
  );
}

function stripRemoteLinks(body: string): string {
  return replaceRemoteLinks(body, () => ' ');
}

function protectRemoteLinks(body: string): {
  body: string;
  hasProtectedLink: (value: string) => boolean;
  restore: (value: string) => string;
} {
  const links: string[] = [];
  let tokenPrefix = '__FARMSLOT_REMOTE_LINK_';
  while (body.includes(tokenPrefix)) tokenPrefix = `_${tokenPrefix}`;
  const protect = (link: string) => {
    const token = `${tokenPrefix}${links.length}__`;
    links.push(
      link.startsWith('<img')
        ? link.replace(/(\balt=["'])([^"']*)(["'])/i, (_match, open, alt: string, close) => {
            const cleanedAlt = alt.replace(
              new RegExp(LOCAL_ARTIFACT_PATH_SOURCE, 'gi'),
              readableArtifactName,
            );
            return `${open}${cleanedAlt}${close}`;
          })
        : link,
    );
    return token;
  };
  const protectedBody = replaceRemoteLinks(body, protect);
  const tokenPattern = new RegExp(`${tokenPrefix}(\\d+)__`, 'g');
  return {
    body: protectedBody,
    hasProtectedLink: (value) => value.includes(tokenPrefix),
    restore: (value) =>
      value.replace(tokenPattern, (_match, index: string) => {
        return links[Number(index)] ?? '';
      }),
  };
}

// A path a reader must be able to SEE (screenshots, recordings) is evidence: it
// has to be uploaded, and quoting it in backticks does not make it visible.
// Everything else in inline code is provenance narration — worker reports cite
// `artifacts/recipe-run/` and quote broken upstream paths like
// `require("file:///…/mod.ts")`, and both killed FINALIZE on real runs even
// though nothing was linked. So: media residues are flagged everywhere; other
// local paths are flagged only outside code spans.

function extractInlineCodeSpans(body: string): { prose: string; spans: string } {
  const collected: string[] = [];
  const prose = body.replace(INLINE_CODE_SPAN_PATTERN, (span) => {
    collected.push(span.replace(/^`+|`+$/g, ''));
    return ' ';
  });
  // Spans are re-joined with spaces so the patterns' boundary prefixes match.
  return { prose, spans: ` ${collected.join(' \n ')} ` };
}

function matchResidues(scanned: string, mediaOnly: boolean): string[] {
  const residues: string[] = [];
  for (const pattern of LOCAL_PR_BODY_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of scanned.matchAll(pattern)) {
      const value = match[0].trim().replace(/^[('"=`]+/, '');
      if (!value) continue;
      if (mediaOnly) {
        const cleaned = value.replace(/[`).,;]+$/, '');
        // Only media PATHS count inside code spans: `artifacts/after.png` is
        // un-uploaded evidence, but a bare `evidence-ac1.png` is discussing a
        // filename (recipe docs do this constantly; asserted below in tests).
        if (!isRunArtifactMediaPath(cleaned) || !cleaned.includes('/')) continue;
      }
      residues.push(value);
    }
  }
  return residues;
}

export function localPrBodyPathResidues(body: string): string[] {
  // A local-looking label is safe when the enclosing link points at uploaded
  // remote evidence. Validate the link as one unit instead of re-scanning its
  // visible text as though it were an unresolved path.
  const { prose, spans } = extractInlineCodeSpans(stripRemoteLinks(stripCodeBlocks(body)));
  const residues = [...matchResidues(prose, false), ...matchResidues(spans, true)];
  return [...new Set(residues)].slice(0, 10);
}

function assertNoLocalPrBodyPathResidues(body: string): void {
  const residues = localPrBodyPathResidues(body);
  if (residues.length === 0) return;
  throw new Error(`PR body still contains local artifact path(s): ${residues.join(', ')}`);
}

const LOCAL_ARTIFACT_PATH_SOURCE = String.raw`(?:\.\/)?(?:\.task|temp|artifacts|screenshots|videos|recipe-runs)\/[^\s<)>'"\x60|]+`;

function readableArtifactName(value: string): string {
  const basename = value.split('/').pop() ?? value;
  return basename
    .replace(/\.[^.]+$/, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function sanitizePRBody(body: string): string {
  const protectedLinks = protectRemoteLinks(body);
  let result = protectedLinks.body;
  // Strip markdown image/link refs pointing to local paths
  result = result.replace(
    /!?\[[^\]]*\]\([^)]*(?:\.task\/|temp\/|\/Users\/|\/home\/|\/tmp\/|file:\/\/)[^)]*\)/g,
    '',
  );
  // Strip bare local file paths to media on their own line
  result = result.replace(
    /^\s*(?:\/Users\/|\/home\/|\/tmp\/|~\/)\S+\.(?:mp4|mov|png|jpg|jpeg|gif|webp)\s*$/gm,
    '',
  );
  // A relative link resolves against the PR page on GitHub, so it is always
  // dead. Keep the link text; a relative image has nothing to show.
  result = result.replace(
    /(!?)\[([^\]]*)\]\((?![a-z][a-z0-9+.-]*:|\/|#)[^)\s]+(?:\s+"[^"]*")?\)/gi,
    (_match, image: string, label: string) => (image ? '' : label),
  );
  const localArtifactPath = new RegExp(LOCAL_ARTIFACT_PATH_SOURCE, 'i');
  const generatedCaptionLine = /<tr\b[^>]*>.*<strong\b[^>]*>/i;
  // ATX headings are section titles and table rows carry the rest of their
  // cells (an AC table row is the AC), so neither is a disposable local-path
  // line. Keep them and still run in-place path cleanup so an embedded artifact
  // path cannot leak. `## **Screenshots/Recordings**` stays intact because `**`
  // is outside the cleaner boundary class.
  const keptLine = /^\s{0,3}#{1,6}(?:\s|$)|^\s*\|/;
  // Plain local-reference lines have no publishable value. Generated evidence
  // captions and lines containing hosted evidence keep their surrounding text.
  const originalLines = result.split('\n');
  result = originalLines
    .map((line) => {
      if (!localArtifactPath.test(line)) return line;
      if (
        !keptLine.test(line) &&
        !protectedLinks.hasProtectedLink(line) &&
        !generatedCaptionLine.test(line)
      ) {
        return '';
      }

      let cleaned = line;
      cleaned = cleaned.replace(
        new RegExp(String.raw`\s*\([^\n)]*${LOCAL_ARTIFACT_PATH_SOURCE}[^\n)]*\)`, 'gi'),
        '',
      );
      cleaned = cleaned.replace(
        new RegExp(
          String.raw`\x60{1,2}[^\x60\n]*${LOCAL_ARTIFACT_PATH_SOURCE}[^\x60\n]*\x60{1,2}`,
          'gi',
        ),
        '',
      );
      if (generatedCaptionLine.test(cleaned)) {
        // Hosted images were protected above, so any <img> left points at a
        // local file and would render broken.
        cleaned = cleaned.replace(/(?:<br\s*\/?>)?<img\b[^>]*>/gi, '');
        cleaned = cleaned.replace(
          new RegExp(LOCAL_ARTIFACT_PATH_SOURCE, 'gi'),
          readableArtifactName,
        );
      } else {
        cleaned = cleaned.replace(
          new RegExp(String.raw`(^|[\s|<(='"\x60])${LOCAL_ARTIFACT_PATH_SOURCE}`, 'gi'),
          '$1',
        );
      }
      cleaned = cleaned
        .replace(/\x60{1,2}\s*\x60{1,2}/g, '')
        .replace(/([:|])\s*(?:→|—)\s*/g, '$1 ')
        .replace(/\s+(?:—|-|:)\s*(?=<\/[^>]+>)/g, '');
      return cleaned;
    })
    .filter((line, index) => line !== '' || originalLines[index] === '')
    .join('\n');
  // Strip markdown image refs with just artifact filenames (before.mp4, after.mp4, evidence-*.png)
  result = result.replace(
    /!\[[^\]]*\]\((?:before|after|evidence)[^)]*\.(?:mp4|mov|png|jpg|jpeg|webp)\)/g,
    '',
  );
  // Collapse multiple blank lines left by stripping
  result = result.replace(/\n{3,}/g, '\n\n');
  // A relative link keeps its label, so `[after.mp4](artifacts/after.mp4)` becomes
  // the bare name publication rejects. Drop those names in prose. Code spans and
  // hosted links (still tokens here) stay.
  result = stripBareEvidenceFilenamesOutsideCode(result);
  return protectedLinks.restore(result);
}

function stripBareEvidenceNames(prose: string): string {
  return prose.replace(BARE_EVIDENCE_FILENAME_PATTERN, '$1');
}

function stripBareEvidenceFilenamesOutsideCode(body: string): string {
  const code = new RegExp(`${CODE_BLOCK_PATTERN.source}|${INLINE_CODE_SPAN_PATTERN.source}`, 'g');
  let out = '';
  let last = 0;
  for (const match of body.matchAll(code)) {
    const index = match.index ?? 0;
    out += stripBareEvidenceNames(body.slice(last, index));
    out += match[0];
    last = index + match[0].length;
  }
  out += stripBareEvidenceNames(body.slice(last));
  return out;
}

function prefixPromotedEvidenceManifestPath(
  value: string | undefined,
  artifactRoot: string | null,
): string | undefined {
  if (!artifactRoot || typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(trimmed)) return value;
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\/+/, '');
  const withoutArtifacts = normalized.startsWith('artifacts/')
    ? normalized.slice('artifacts/'.length)
    : normalized;
  if (withoutArtifacts === artifactRoot || withoutArtifacts.startsWith(`${artifactRoot}/`)) {
    return `artifacts/${withoutArtifacts}`;
  }
  return `artifacts/${artifactRoot}/${withoutArtifacts}`;
}

function prefixPromotedEvidenceManifest(
  manifest: EvidenceManifest,
  artifactRoot: string | null,
): EvidenceManifest {
  if (!artifactRoot) return manifest;
  return {
    ...manifest,
    before_after_pairs: manifest.before_after_pairs?.map((pair) => ({
      ...pair,
      before: prefixPromotedEvidenceManifestPath(pair.before, artifactRoot),
      after: prefixPromotedEvidenceManifestPath(pair.after, artifactRoot),
    })),
    standalone: manifest.standalone?.map((entry) => ({
      ...entry,
      file: prefixPromotedEvidenceManifestPath(entry.file, artifactRoot) ?? entry.file,
    })),
    omit: manifest.omit?.map((entry) =>
      typeof entry === 'string'
        ? (prefixPromotedEvidenceManifestPath(entry, artifactRoot) ?? entry)
        : {
            ...entry,
            file: prefixPromotedEvidenceManifestPath(entry.file, artifactRoot) ?? entry.file,
          },
    ),
    videos: manifest.videos
      ? {
          ...manifest.videos,
          before: prefixPromotedEvidenceManifestPath(manifest.videos.before, artifactRoot),
          after: prefixPromotedEvidenceManifestPath(manifest.videos.after, artifactRoot),
        }
      : undefined,
  };
}

type EvidenceManifestFileRead =
  | { manifest: EvidenceManifest; sourceBytes: string }
  | { issues: string[] };

async function readEvidenceManifestFile(
  manifestPath: string,
  artifactRoot: string | null,
  sourceBytes: string,
): Promise<EvidenceManifestFileRead> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceBytes);
  } catch (error) {
    const issues = [`manifest: invalid JSON: ${(error as Error).message}`];
    console.warn(
      `[run-completion] invalid evidence manifest ${manifestPath}: ${issues.join('; ')}`,
    );
    return { issues };
  }
  const issues = validateEvidenceManifest(parsed);
  if (issues.length > 0) {
    console.warn(
      `[run-completion] invalid evidence manifest ${manifestPath}: ${issues.join('; ')}`,
    );
    return { issues };
  }
  return {
    manifest: prefixPromotedEvidenceManifest(parsed as EvidenceManifest, artifactRoot),
    sourceBytes,
  };
}

export interface ResolvedPublicationManifest {
  manifest: EvidenceManifest;
  sourcePath: string;
  sourceBytes: string;
  declarationSources?: Array<{ file: string; bytes: string }>;
  selectedArtifactRoot?: string;
  pointerPath?: string;
  pointerBytes?: string;
  additionalArtifactRoots?: string[];
}

/** Existing run capture authority, separate from the selected head's claims. */
export interface PublicationBaselineContext {
  baseSha?: string;
  /**
   * Every pre-work base this run RECORDED, any of which before evidence may match.
   *
   * One value was not enough: a review loop moves the review snapshot's base
   * forward to the previously reviewed head, so a baseline recorded on the head
   * the worker was dispatched from — the unchanged base the templates tell it
   * to record on — stopped matching the single expected value and the publish
   * refused. These are recorded facts of the run, never caller input.
   */
  beforeBaseShas?: readonly string[];
  /** Verified marker-only baseline; never waives dirty, branch or after-evidence checks. */
  markerBaseline?: ReturnType<typeof markerBaselineVerifier>;
  /** Full comparison captured for this publication, never a warm review delta. */
  comparison?: ReviewDiffSnapshot;
  /** Undefined permits capture admission; null records an unavailable publication head. */
  headSha?: string | null;
  branch?: string | null;
  /** Null is the worker preflight before the mirror copy; capture admission pins the bytes. */
  inventory: readonly ArtifactRef[] | null;
  /** The run whose attestations waive only the baseline match (ADR-062 Amendment 21). */
  attestations?: BeforeAttemptAttestationOwner;
}

type BeforeAttemptAttestationOwner = Pick<Run, 'id' | 'beforeAttemptAttestations'>;

/**
 * ADR-062 Amendment 21: the run's own attestation per attempt root whose manifest digest is
 * current. The admission waiver, the package binding and the PR label share this predicate.
 */
export function admittedBeforeAttemptAttestations(
  run: BeforeAttemptAttestationOwner,
  manifestSha256: (attemptRoot: string) => string | undefined,
): BeforeAttemptAttestation[] {
  const admitted = new Map<string, BeforeAttemptAttestation>();
  for (const attestation of run.beforeAttemptAttestations ?? [])
    if (
      attestation.runId === run.id &&
      attestation.manifestSha256 ===
        manifestSha256(attestation.attemptRoot)?.replace(/^sha256:/u, '')
    )
      admitted.set(attestation.attemptRoot, attestation);
  return [...admitted.values()];
}

/** Attestations admitted for the attempt manifests a captured inventory pins. */
export function capturedBeforeAttemptAttestations(
  run: BeforeAttemptAttestationOwner,
  inventory: readonly ArtifactRef[],
): BeforeAttemptAttestation[] {
  return admittedBeforeAttemptAttestations(
    run,
    (root) =>
      inventory.find((artifact) => artifact.path === `artifacts/${root}/artifact-manifest.json`)
        ?.sha256,
  );
}

/**
 * Steps whose replay re-reads HEAD, so `worktreeHeadAtDispatch` after one of
 * them may name a commit that already contains the fix.
 */
const DISPATCH_BASELINE_STEPS: ReadonlySet<string> = new Set([
  PipelineSteps.FIND_SLOT,
  PipelineSteps.GRADE,
  PipelineSteps.WRITE_TASK,
  PipelineSteps.PREPARE,
  PipelineSteps.DISPATCH,
]);

/**
 * The value to freeze as this run's pre-work base, or undefined to leave it unset.
 *
 * An ABSENT field does not prove a first dispatch. A run that existed before
 * the field, replayed at `prepare`, reaches dispatch with the fix already
 * committed, and seeding there would freeze a post-fix commit as the pre-work
 * base — laundering exactly what the field exists to prevent. The same goes for
 * a run whose baseline was recorded by a retained-delivery path that writes
 * only `worktreeHeadAtDispatch`. So the seed is taken only when nothing has
 * been dispatched yet and no replay of dispatch, or of a step before it, has
 * happened; an ambiguous legacy run stays unbackfilled and keeps the
 * narrower fallback in `publicationBaselineContext`.
 */
export function preWorkBaseSeed(
  run: Pick<Run, 'preWorkBaseSha' | 'worktreeHeadAtDispatch' | 'recoveryAttempts'> | undefined,
  worktreeHeadAtDispatch: string,
): string | undefined {
  if (run?.preWorkBaseSha || run?.worktreeHeadAtDispatch) return undefined;
  if (
    (run?.recoveryAttempts ?? []).some((attempt) => DISPATCH_BASELINE_STEPS.has(attempt.stepName))
  )
    return undefined;
  return /^[a-f0-9]{40}$/iu.test(worktreeHeadAtDispatch) ? worktreeHeadAtDispatch : undefined;
}

/**
 * ADR-062: before-only evidence may also use the merge base of the exact selected head and
 * its publication base, from the frozen local comparison. Publication admission and review
 * guidance accept the same identity. A known tip-fallback snapshot (`mergeBaseProven === false`)
 * is never admitted as a merge base.
 */
export function publicationMergeBase(comparison?: ReviewDiffSnapshot): string | undefined {
  return comparison?.source === 'local-git' &&
    comparison.mergeBaseProven !== false &&
    comparison.baseRef?.startsWith('origin/') &&
    typeof comparison.baseSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(comparison.baseSha) &&
    typeof comparison.headSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(comparison.headSha)
    ? comparison.baseSha
    : undefined;
}

/**
 * A publication merge base explicitly proven by `git merge-base` (never a ref-tip fallback from
 * a shallow checkout or unrelated history). Required before admitting a marker commit on it.
 */
export function publicationProvenMergeBase(comparison?: ReviewDiffSnapshot): string | undefined {
  return comparison?.mergeBaseProven === true ? publicationMergeBase(comparison) : undefined;
}

export function publicationBaselineContext(
  run: Run,
  inventory: readonly ArtifactRef[] | null = run.output?.artifactManifest ?? [],
  comparison = retainedReadyGatePackage(run)?.reviewSnapshot,
): PublicationBaselineContext {
  const review = run.steps.find((step) => step.name === 'review')?.outputs;
  const snapshot = review?.reviewSnapshot;
  const fullReviewBase =
    review?.mode !== 'warm' &&
    isRecord(snapshot) &&
    snapshot.mergeBaseProven !== false &&
    (snapshot.source === 'local-git' || snapshot.source === 'github-pr') &&
    typeof snapshot.baseSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(snapshot.baseSha) &&
    typeof snapshot.headSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(snapshot.headSha)
      ? snapshot.baseSha
      : undefined;
  // The ref the run was created from. A replay re-resolves it against the
  // commit the run already recorded (`run-engine/dispatch-lifecycle-steps.ts`),
  // so it names the same commit for the life of the run: a pre-work identity
  // nothing later moves. Set only by the flows that record one.
  const startBase =
    typeof run.startRef?.resolvedSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(run.startRef.resolvedSha)
      ? run.startRef.resolvedSha
      : undefined;
  // The head of the FIRST dispatch, written once and never rewritten.
  const preWorkBase =
    typeof run.preWorkBaseSha === 'string' && /^[a-f0-9]{40}$/iu.test(run.preWorkBaseSha)
      ? run.preWorkBaseSha
      : undefined;
  // `worktreeHeadAtDispatch` is NOT immutable: a later prepare overwrites it
  // with whatever HEAD is then (`methods/dispatch/execute.ts`), so after a
  // re-dispatch it can name a POST-fix commit, which must never pass as a
  // pre-work base — that is what the attestation path is for. Runs first
  // dispatched before `preWorkBaseSha` existed have no frozen record, so for
  // those it stands in only while no replay of dispatch, or of a step before
  // it, has had a chance to move it.
  const dispatchMoved = (run.recoveryAttempts ?? []).some((attempt) =>
    DISPATCH_BASELINE_STEPS.has(attempt.stepName),
  );
  const dispatchBase =
    preWorkBase === undefined &&
    !dispatchMoved &&
    typeof run.worktreeHeadAtDispatch === 'string' &&
    /^[a-f0-9]{40}$/iu.test(run.worktreeHeadAtDispatch)
      ? run.worktreeHeadAtDispatch
      : undefined;
  return {
    markerBaseline: markerBaselineVerifier(run, inventory),
    baseSha: fullReviewBase ?? preWorkBase ?? dispatchBase ?? startBase,
    beforeBaseShas: [
      ...new Set(
        [fullReviewBase, preWorkBase, startBase, dispatchBase].filter((sha) => sha !== undefined),
      ),
    ],
    comparison,
    branch: run.branch,
    inventory,
    attestations: { id: run.id, beforeAttemptAttestations: run.beforeAttemptAttestations },
  };
}

export interface PublicationManifestReadIO {
  readText(file: string): Promise<string | null>;
}

const localPublicationManifestReadIO: PublicationManifestReadIO = {
  async readText(file) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
};

export async function assertPublicationManifestOwnership(
  manifest: EvidenceManifest,
  artifactRoot: string,
  artifactsDir: string,
  io: PublicationManifestReadIO = localPublicationManifestReadIO,
  baseline?: PublicationBaselineContext,
): Promise<string[]> {
  const before = new Set(
    evidenceManifestArtifactPaths({
      before_after_pairs: manifest.before_after_pairs?.map((pair) => ({
        ...pair,
        after: undefined,
      })),
      videos: { before: manifest.videos?.before },
    }),
  );
  const other = new Set(
    evidenceManifestArtifactPaths({
      before_after_pairs: manifest.before_after_pairs?.map((pair) => ({
        ...pair,
        before: undefined,
      })),
      standalone: manifest.standalone,
      videos: { after: manifest.videos?.after },
    }),
  );
  const additionalRoots = new Set<string>();
  const retainedManifests = new Map<string, Promise<string | null>>();
  const pinned = baseline?.inventory !== null;
  let selectedProvenanceLoad:
    | Promise<{ bytes: string | null; parsed: unknown; sha256: string | null }>
    | undefined;
  const loadSelectedProvenance = () => {
    if (!selectedProvenanceLoad) {
      selectedProvenanceLoad = (async () => {
        const bytes = await io.readText(
          path.join(artifactsDir, artifactRoot, 'product-provenance.json'),
        );
        if (bytes === null) return { bytes: null, parsed: undefined, sha256: null };
        let parsed: unknown;
        try {
          parsed = JSON.parse(bytes);
        } catch (cause) {
          throw new RecordedEvidenceReadError(
            'evidence-package-unverifiable',
            'The selected head product provenance is invalid.',
            { cause },
          );
        }
        return {
          bytes,
          parsed,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      })();
    }
    return selectedProvenanceLoad;
  };
  const readVerifiedSelectedHeadSha = async (
    file: string,
    expectedHead: string | null | undefined,
  ): Promise<string> => {
    if (expectedHead === null)
      throw new RecordedEvidenceReadError(
        'evidence-selection-invalid',
        'Additional after and standalone evidence requires a known publication head. Restore the source or refresh its package.',
      );
    const { bytes: selectedBytes, parsed: selected, sha256 } = await loadSelectedProvenance();
    const selectedDigest = baseline?.inventory
      ?.find((artifact) => artifact.path === `artifacts/${artifactRoot}/product-provenance.json`)
      ?.sha256?.replace(/^sha256:/u, '');
    if (
      !selectedBytes ||
      (pinned && selectedDigest !== sha256) ||
      !isRecord(selected) ||
      typeof selected.git_ref !== 'string' ||
      !/^[a-f0-9]{40}$/iu.test(selected.git_ref) ||
      selected.dirty !== false ||
      (expectedHead && selected.git_ref !== expectedHead)
    )
      throw new RecordedEvidenceReadError(
        'evidence-selection-invalid',
        `Publication declaration ${file} is outside selected recipe attempt ${artifactRoot}: product-provenance.json must have a captured clean git_ref at the selected head.`,
      );
    return selected.git_ref;
  };
  for (const file of evidenceManifestArtifactPaths(manifest)) {
    const relativeFile = file.slice('artifacts/'.length);
    for (
      let directory = path.posix.dirname(relativeFile);
      ;
      directory = path.posix.dirname(directory)
    ) {
      if (!retainedManifests.has(directory))
        retainedManifests.set(
          directory,
          io.readText(path.join(artifactsDir, directory, 'artifact-manifest.json')),
        );
      const manifestBytes = await retainedManifests.get(directory);
      const capturedRecipe = baseline?.inventory?.some(
        (artifact) => artifact.path === `artifacts/${directory}/summary.json`,
      );
      if (directory !== artifactRoot && capturedRecipe && manifestBytes == null)
        throw new RecordedEvidenceReadError(
          'evidence-package-unverifiable',
          `The captured baseline artifact-manifest.json is missing for ${file}.`,
        );
      if (manifestBytes !== null && manifestBytes !== undefined) {
        let retained: unknown;
        try {
          retained = JSON.parse(manifestBytes);
        } catch (cause) {
          throw new RecordedEvidenceReadError(
            'evidence-package-unverifiable',
            `Cannot establish the owner of ${file}: invalid artifact-manifest.json.`,
            { cause },
          );
        }
        if (validateArtifactManifestDocument(retained).status !== 'valid')
          throw new RecordedEvidenceReadError(
            'evidence-package-unverifiable',
            `Cannot establish the owner of ${file}: invalid artifact-manifest.json.`,
          );
        const entries = (retained as { artifacts: Array<{ path: string }> }).artifacts;
        if (entries.some((entry) => entry.path === path.posix.relative(directory, relativeFile))) {
          if (directory !== artifactRoot) {
            const capturedDigest = (relative: string) =>
              baseline?.inventory
                ?.find((artifact) => artifact.path === `artifacts/${directory}/${relative}`)
                ?.sha256?.replace(/^sha256:/u, '');
            const provenanceBytes = await io.readText(
              path.join(artifactsDir, directory, 'product-provenance.json'),
            );
            let provenance: unknown;
            if (provenanceBytes !== null) {
              try {
                provenance = JSON.parse(provenanceBytes);
              } catch (cause) {
                throw new RecordedEvidenceReadError(
                  'evidence-package-unverifiable',
                  `Invalid baseline product provenance for ${file}.`,
                  { cause },
                );
              }
            }
            const manifestDigest = createHash('sha256').update(manifestBytes).digest('hex');
            if (
              (pinned &&
                (capturedDigest('artifact-manifest.json') !== manifestDigest ||
                  !capturedDigest(path.posix.relative(directory, relativeFile)))) ||
              !provenanceBytes ||
              (pinned &&
                capturedDigest('product-provenance.json') !==
                  createHash('sha256').update(provenanceBytes).digest('hex')) ||
              !isRecord(provenance)
            )
              throw new RecordedEvidenceReadError(
                'evidence-selection-invalid',
                `Publication declaration ${file} is outside selected recipe attempt ${artifactRoot}. Additional evidence must be captured by this run on its clean selected head; only before evidence may use its unchanged baseline.`,
              );
            const beforeOnly = before.has(file) && !other.has(file);
            let headSha = baseline?.headSha;
            const comparison = baseline?.comparison;
            const mergeBase = beforeOnly ? publicationMergeBase(comparison) : undefined;
            const mergedBefore =
              beforeOnly &&
              provenance.git_ref !== baseline?.baseSha &&
              mergeBase !== undefined &&
              provenance.git_ref === mergeBase;
            if (!beforeOnly || mergedBefore) {
              headSha = await readVerifiedSelectedHeadSha(file, headSha);
            }
            // Before evidence may match ANY base this run recorded before the
            // work started, not one chosen value: the review loop moves the
            // review base forward, and a baseline recorded on the dispatch head
            // is exactly what the fix-bug templates ask the worker for.
            const beforeBases = beforeOnly
              ? (baseline?.beforeBaseShas?.length
                  ? baseline.beforeBaseShas
                  : baseline?.baseSha
                    ? [baseline.baseSha]
                    : []
                ).concat(
                  mergedBefore && comparison?.headSha === headSha && comparison?.baseSha
                    ? [comparison.baseSha]
                    : [],
                )
              : [];
            const matchedBase =
              typeof provenance.git_ref === 'string'
                ? beforeBases.find((base) => base === provenance.git_ref)
                : undefined;
            const expectedSha = beforeOnly ? (matchedBase ?? baseline?.baseSha) : headSha;
            // An attestation of this exact attempt manifest waives only the baseline match.
            const attested =
              beforeOnly &&
              baseline?.attestations &&
              admittedBeforeAttemptAttestations(baseline.attestations, (root) =>
                root === directory ? manifestDigest : undefined,
              ).length > 0;
            // The templates have the worker commit a BUG_MARKER before it
            // records the baseline, so the baseline legitimately sits one
            // commit past a recorded base (or a proven publication merge base).
            // Pass all eligible parent bases together so capture inspects each
            // marker commit on the slot at most once.
            let markerBaseline = false;
            if (
              beforeOnly &&
              !attested &&
              !matchedBase &&
              typeof provenance.git_ref === 'string' &&
              provenance.dirty === false &&
              (!baseline?.branch ||
                provenance.branch === baseline.branch ||
                provenance.branch === 'detached') &&
              baseline?.markerBaseline
            ) {
              const markerCandidateBases = [...beforeBases];
              const provenMergeBase = publicationProvenMergeBase(comparison);
              if (
                provenMergeBase !== undefined &&
                !markerCandidateBases.includes(provenMergeBase) &&
                headSha !== null
              ) {
                let verifiedHeadSha: string | undefined;
                try {
                  verifiedHeadSha = await readVerifiedSelectedHeadSha(file, headSha);
                } catch (error) {
                  // Only an unavailable/unverified selected head declines the merge-base marker hatch;
                  // malformed provenance JSON or I/O errors still propagate.
                  if (
                    !(error instanceof RecordedEvidenceReadError) ||
                    error.code !== 'evidence-selection-invalid'
                  )
                    throw error;
                }
                if (verifiedHeadSha && comparison?.headSha === verifiedHeadSha) {
                  markerCandidateBases.push(provenMergeBase);
                }
              }
              if (markerCandidateBases.length > 0) {
                markerBaseline = await baseline.markerBaseline(
                  provenance.git_ref,
                  markerCandidateBases.length === 1
                    ? markerCandidateBases[0]
                    : markerCandidateBases,
                  io,
                  artifactsDir,
                );
              }
            }
            const gitRefInvalid = beforeOnly
              ? !matchedBase && !markerBaseline
              : !expectedSha || provenance.git_ref !== expectedSha;
            const invalidProvenanceField =
              !attested &&
              ((gitRefInvalid && 'git_ref') ||
                (provenance.dirty !== false && 'dirty') ||
                (baseline?.branch &&
                  provenance.branch !== baseline.branch &&
                  provenance.branch !== 'detached' &&
                  'branch'));
            // Unverified off-base evidence still requires an operator attestation.
            if (beforeOnly && invalidProvenanceField && directory.startsWith('recipe-runs/')) {
              const recorded =
                invalidProvenanceField === 'git_ref'
                  ? `at ${typeof provenance.git_ref === 'string' ? provenance.git_ref : 'an unknown commit'}, not the unchanged base ${expectedSha ?? '(unknown)'}`
                  : invalidProvenanceField === 'dirty'
                    ? 'with uncommitted changes'
                    : `on branch ${String(provenance.branch)}, not ${baseline?.branch}`;
              throw new RecordedEvidenceReadError(
                'evidence-selection-invalid',
                `Before evidence ${file} comes from recipe attempt ${directory}, recorded ${recorded}. Re-record it on the base, or have an operator attest the attempt as before evidence: farmslot run gate ${baseline?.attestations?.id ?? '<run>'} --action attest-before-attempt --recipe-run ${directory.slice('recipe-runs/'.length)} --reason "<why the base cannot run it>" (artifact-manifest.json sha256 ${manifestDigest}).`,
              );
            }
            if (invalidProvenanceField)
              throw new RecordedEvidenceReadError(
                'evidence-selection-invalid',
                `The product-provenance.json for ${file} failed ${invalidProvenanceField} validation. Additional evidence must match the clean selected head; before evidence may match the unchanged baseline.`,
              );
            additionalRoots.add(directory);
          }
          break;
        }
        if (directory !== artifactRoot && capturedRecipe)
          throw new RecordedEvidenceReadError(
            'evidence-selection-invalid',
            `The captured baseline does not declare ${file}.`,
          );
      }
      if (directory === '.') break;
    }
  }
  return [...additionalRoots];
}

/** Keep declared captures and their closures without changing the selected claim execution. */
async function includePublicationDeclarations(
  selected: EvidenceManifest,
  artifactRoot: string,
  artifactsDir: string,
  io: PublicationManifestReadIO,
  baseline?: PublicationBaselineContext,
): Promise<{
  manifest: EvidenceManifest;
  declarationSources?: ResolvedPublicationManifest['declarationSources'];
  additionalArtifactRoots?: string[];
}> {
  const declarationPath = path.join(artifactsDir, 'evidence-manifest.json');
  const bytes = await io.readText(declarationPath);
  if (bytes === null) return { manifest: selected };
  const declaration = await readEvidenceManifestFile(declarationPath, null, bytes);
  if ('issues' in declaration)
    throw new RecordedEvidenceReadError(
      'evidence-package-unverifiable',
      `The publication declarations are invalid. Correct evidence-manifest.json: ${declaration.issues.join('; ')}`,
    );

  const additionalArtifactRoots = await assertPublicationManifestOwnership(
    declaration.manifest,
    artifactRoot,
    artifactsDir,
    io,
    baseline,
  );
  const declaredFiles = new Set(evidenceManifestArtifactPaths(declaration.manifest));
  return {
    manifest: {
      ...selected,
      ...declaration.manifest,
      summary: selected.summary ?? declaration.manifest.summary,
      standalone: [
        ...(declaration.manifest.standalone ?? []),
        ...(selected.standalone ?? []).filter((entry) => {
          const file = normalizeEvidenceManifestArtifactPath(entry.file);
          return !file || !declaredFiles.has(file);
        }),
      ],
      omit: [...(selected.omit ?? []), ...(declaration.manifest.omit ?? [])],
    },
    declarationSources: [{ file: 'artifacts/evidence-manifest.json', bytes }],
    additionalArtifactRoots,
  };
}

export interface EvidenceManifestCandidatePath {
  manifestPath: string;
  artifactRoot: string | null;
  pointerBytes?: string;
}

/** Locate the selected recording without applying publication admission to retention. */
export async function readSelectedPublicationManifestReference(
  taskDir: string,
  io: PublicationManifestReadIO = localPublicationManifestReadIO,
  artifactsDir = path.join(taskDir, 'artifacts'),
): Promise<EvidenceManifestCandidatePath | null> {
  let promotedArtifactRoot: string | null = null;
  let pointerBytes: string | undefined;
  const pointerPath = path.join(artifactsDir, 'latest-valid-recipe-run.json');
  const rawPointer = await io.readText(pointerPath);
  if (rawPointer !== null) {
    try {
      pointerBytes = rawPointer;
      const pointer = sanitizeLatestValidRecipeRunPointer(JSON.parse(pointerBytes));
      promotedArtifactRoot = pointer?.relativeArtifactRoot ?? null;
    } catch (err) {
      throw new RecordedEvidenceReadError(
        'evidence-selection-invalid',
        'The selected recipe attempt pointer is invalid.',
        { cause: err },
      );
    }
    if (!promotedArtifactRoot)
      throw new RecordedEvidenceReadError(
        'evidence-selection-invalid',
        'The selected recipe attempt pointer is invalid.',
      );
    return {
      manifestPath: path.join(artifactsDir, promotedArtifactRoot, 'evidence-manifest.json'),
      artifactRoot: promotedArtifactRoot,
      pointerBytes,
    };
  }
  return null;
}

/** The mirror reads current references even when a declaration refuses publication. */
export async function readSelectedPublicationManifest(
  taskDir: string,
  io: PublicationManifestReadIO = localPublicationManifestReadIO,
): Promise<EvidenceManifest | null> {
  const selected = await readSelectedPublicationManifestReference(taskDir, io);
  if (!selected) return null;
  const bytes = await io.readText(selected.manifestPath);
  if (bytes === null) return null;
  const result = await readEvidenceManifestFile(
    selected.manifestPath,
    selected.artifactRoot,
    bytes,
  );
  return 'manifest' in result ? result.manifest : null;
}

function evidenceManifestCandidatePaths(
  taskDir: string,
  artifactsDir: string,
  selected: EvidenceManifestCandidatePath | null,
  contractVersion: number,
): EvidenceManifestCandidatePath[] {
  if (contractVersion !== 0 && selected) return [selected];

  const candidates: EvidenceManifestCandidatePath[] = [
    { manifestPath: path.join(artifactsDir, 'evidence-manifest.json'), artifactRoot: null },
  ];
  if (selected) candidates.push(selected);
  candidates.push({
    manifestPath: path.join(taskDir, 'inputs', 'inherited', 'evidence-manifest.json'),
    artifactRoot: selected?.artifactRoot ?? null,
  });

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.manifestPath}::${candidate.artifactRoot ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function resolvePublicationManifest(
  taskDir: string,
  io: PublicationManifestReadIO = localPublicationManifestReadIO,
  artifactsDir = path.join(taskDir, 'artifacts'),
  contractVersion = 1,
  baseline?: PublicationBaselineContext,
): Promise<ResolvedPublicationManifest | null> {
  if (contractVersion !== 0 && contractVersion !== 1)
    throw new RecordedEvidenceReadError(
      'evidence-contract-unsupported',
      'The recorded run evidence contract is unsupported.',
    );
  const selected = await readSelectedPublicationManifestReference(taskDir, io, artifactsDir).catch(
    (error) => {
      if (contractVersion !== 0 || !(error instanceof RecordedEvidenceReadError)) throw error;
      // Older records retain their declaration; this never waives version 1 admission.
      console.warn(`[run-completion] pre-cutover selection: ${error.message}`);
      return null;
    },
  );
  for (const { manifestPath, artifactRoot, pointerBytes } of evidenceManifestCandidatePaths(
    taskDir,
    artifactsDir,
    selected,
    contractVersion,
  )) {
    const sourceBytes = await io.readText(manifestPath);
    if (sourceBytes === null) {
      if (pointerBytes !== undefined && contractVersion !== 0)
        throw new RecordedEvidenceReadError(
          'evidence-selection-missing',
          'The selected recipe attempt has no evidence-manifest.json. Update the recipe runtime and re-run the recipe.',
        );
      continue;
    }
    const result = await readEvidenceManifestFile(manifestPath, artifactRoot, sourceBytes);
    const resolved = 'manifest' in result ? result : null;
    if ('issues' in result && pointerBytes !== undefined && contractVersion !== 0)
      throw new RecordedEvidenceReadError(
        'evidence-package-unverifiable',
        `The selected recipe attempt evidence-manifest.json is invalid. Re-run the recipe: ${result.issues.join('; ')}`,
      );
    if (contractVersion !== 0 && resolved && !artifactRoot && selected?.artifactRoot)
      await assertPublicationManifestOwnership(
        resolved.manifest,
        selected.artifactRoot,
        artifactsDir,
        io,
        baseline,
      );
    const declarations =
      resolved && artifactRoot
        ? await includePublicationDeclarations(
            resolved.manifest,
            artifactRoot,
            artifactsDir,
            io,
            baseline,
          )
        : null;
    return resolved
      ? {
          ...resolved,
          ...declarations,
          sourcePath: path.relative(taskDir, manifestPath).split(path.sep).join('/'),
          ...(selected
            ? {
                selectedArtifactRoot: selected.artifactRoot!,
                pointerPath: 'artifacts/latest-valid-recipe-run.json',
                pointerBytes: selected.pointerBytes,
              }
            : {}),
        }
      : null;
  }
  return null;
}

export async function readEvidenceManifest(
  run: Run,
  comparison?: ReviewDiffSnapshot,
): Promise<EvidenceManifest | null> {
  return run.taskFile
    ? ((
        await resolvePublicationManifest(
          await retainedRunTaskDirectory(run),
          undefined,
          undefined,
          run.recordedEvidenceContractVersion ?? 0,
          publicationBaselineContext(run, undefined, comparison),
        )
      )?.manifest ?? null)
    : null;
}

export function replaceMarkdownSection(
  body: string,
  heading: string,
  content: string | null,
): string {
  const escapedHeading = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^${escapedHeading}\\s*\\n)([\\s\\S]*?)(?=^##\\s|$(?![\\s\\S]))`, 'm');
  if (content === null) return body.replace(re, '');
  if (re.test(body)) {
    const replacement = `${content.trim()}\n\n`;
    return body.replace(re, (_match, headingMatch: string) => `${headingMatch}${replacement}`);
  }
  const trimmed = body.replace(/\s+$/, '');
  return `${trimmed}\n\n${heading}\n\n${content.trim()}\n`;
}

interface AdoptedEvidenceBody {
  receipt: HumanPublicationAdoptionReceipt;
  prepared: ReadyGatePrPackage;
  previousBody?: string;
}

function mergeOwnedEvidenceBody(
  runId: string,
  current: string,
  previous: string | undefined,
  content: string,
): string {
  const prefix = `<!-- farmslot-evidence:${runId}:`;
  const start = `${prefix}start -->`;
  const end = `${prefix}end -->`;
  const section = (body: string) => {
    const from = body.indexOf(start);
    const to = body.indexOf(end);
    if (from === -1 && to === -1 && !body.includes(prefix)) return null;
    if (
      from < 0 ||
      to < from ||
      body.indexOf(start, from + start.length) !== -1 ||
      body.indexOf(end, to + end.length) !== -1 ||
      body.split(prefix).length !== 3
    )
      throw new Error('Evidence refresh refused: malformed or duplicate farm evidence markers');
    return { from, to: to + end.length, bytes: body.slice(from, to + end.length) };
  };
  const live = section(current);
  const recorded = previous === undefined ? null : section(previous);
  if ((live && (!recorded || live.bytes !== recorded.bytes)) || (!live && recorded))
    throw new Error(
      'Evidence refresh refused: farm evidence block was edited or has no recorded delivery',
    );
  const block = `${start}\n${content}\n${end}`;
  return live
    ? current.slice(0, live.from) + block + current.slice(live.to)
    : current + (current.endsWith('\n') ? '\n' : '\n\n') + block + '\n';
}

/** Rewrites and posts the PR body; returns the posted body or null. */
export async function postProcessPRBody(
  run: Run,
  ciRepo: string,
  prNumber: number,
  artifactUrls?: Map<string, string>,
  selectedEvidenceKeys?: string[],
  options: {
    failOnError?: boolean;
    baseBody?: string;
    evidenceManifest?: EvidenceManifest | null;
    validateBody?: (body: string) => void | Promise<void>;
    checkAuthorChecklist?: boolean;
    adoptedEvidence?: AdoptedEvidenceBody;
    /** The package's bound attestations; without a package, the captured inventory decides. */
    beforeAttemptAttestationIds?: readonly string[];
  } = {},
): Promise<string | null> {
  try {
    let body: string;
    if (options.baseBody !== undefined) {
      body = options.baseBody;
    } else {
      const prData = await github.prView(ciRepo, prNumber, ['body'], { force: true });
      body = typeof prData.body === 'string' ? prData.body : '';
    }

    await assertPublicationTextSafe(body);

    const humanBody = body;
    if (options.adoptedEvidence) {
      const { receipt, prepared } = options.adoptedEvidence;
      // Only this generated block enters the renderer. Human text never enters sanitization.
      body =
        `## Farm evidence\n\nPublication attested at \`${receipt.headSha}\`.\n` +
        `Retained package \`${prepared.id}\` from source \`${prepared.headSha ?? 'unknown'}\`.\n` +
        'Evidence retains its original execution verdicts; this refresh makes no new current-head claim.\n';
      mergeOwnedEvidenceBody(run.id, humanBody, options.adoptedEvidence.previousBody, body);
    }

    const selectedArtifactUrls = artifactUrls
      ? filterArtifactUrlsByEvidenceSelection(artifactUrls, selectedEvidenceKeys)
      : artifactUrls;
    const rawManifest =
      options.evidenceManifest !== undefined
        ? options.evidenceManifest
        : await readEvidenceManifest(run);
    await assertPublicationTextSafe(JSON.stringify(rawManifest));
    if (options.failOnError) {
      assertPublicationEvidenceSelection({
        selectedEvidenceKeys: selectedEvidenceKeys ?? [...(selectedArtifactUrls?.keys() ?? [])],
        evidenceManifest: evidenceRefsForPaths(selectedArtifactUrls?.keys() ?? []),
        trustedEvidenceManifest: rawManifest,
      });
    }
    const manifest = rawManifest
      ? filterEvidenceManifestBySelection(rawManifest, selectedEvidenceKeys)
      : autoDetectEvidenceManifest(selectedArtifactUrls);

    if (options.adoptedEvidence && !manifest)
      throw new Error('Adopted evidence requires a deterministic evidence manifest');
    body = sanitizePRBody(body);

    if (selectedEvidenceKeys?.length && selectedArtifactUrls && selectedArtifactUrls.size === 0) {
      if (options.failOnError) {
        throw new Error(
          `selected evidence has no uploaded artifact URLs (${selectedEvidenceKeys.length} selected artifact(s))`,
        );
      }
      body = replaceMarkdownSection(
        body,
        '## **Screenshots/Recordings**',
        'No visual evidence selected for publication.',
      );
    } else if (selectedArtifactUrls && selectedArtifactUrls.size > 0 && manifest) {
      const boundIds = options.beforeAttemptAttestationIds;
      const evidenceSection = buildEvidenceSection(
        manifest,
        selectedArtifactUrls,
        boundIds
          ? (run.beforeAttemptAttestations ?? []).filter(({ id }) => boundIds.includes(id))
          : capturedBeforeAttemptAttestations(run, run.output?.artifactManifest ?? []),
      );
      if (evidenceSection) {
        body = replaceMarkdownSection(body, '## **Screenshots/Recordings**', evidenceSection);
      }
    }

    // LLM pass remains as a fallback when we do not have a structured evidence
    // manifest/auto-detected evidence set to drive deterministic section updates.
    if (selectedArtifactUrls && selectedArtifactUrls.size > 0 && !manifest) {
      try {
        body = await rewritePRBodyWithLLM(run.project, body, selectedArtifactUrls);
      } catch (err) {
        if (err instanceof PublicationSecretError) throw err;
        console.warn(
          `[run-completion] LLM rewrite failed, falling back to sanitize: ${(err as Error).message}`,
        );
        body = sanitizePRBody(body);
      }
    }

    // Structured manifests and fallback rewrites are generated after the
    // initial sanitize pass. Apply the same publication boundary to their
    // output so a manifest summary cannot reintroduce a task-local path.
    body = sanitizePRBody(body);
    if (options.failOnError) assertNoLocalPrBodyPathResidues(body);

    // Auto-check author checklist boxes (CI may be gated on these)
    if (
      !options.adoptedEvidence &&
      options.checkAuthorChecklist !== false &&
      body.includes('- [ ]')
    ) {
      const reviewerMarker = 'reviewer checklist';
      const markerIdx = body.toLowerCase().indexOf(reviewerMarker);
      if (markerIdx > 0) {
        const headingStart = body.lastIndexOf('\n', markerIdx);
        const authorPart = body.substring(0, headingStart).replace(/- \[ \]/g, '- [x]');
        body = authorPart + body.substring(headingStart);
      } else {
        body = body.replace(/- \[ \]/g, '- [x]');
      }
    }
    // The gateway-owned explanation is literal provenance, not a local media
    // reference. Restore it after body rewrites so they cannot drop its text.
    body = withPublicationProvenance(run, body);
    if (options.adoptedEvidence)
      body = mergeOwnedEvidenceBody(run.id, humanBody, options.adoptedEvidence.previousBody, body);
    await assertPublicationTextSafe(body);
    await options.validateBody?.(body);
    await github.prEdit(ciRepo, prNumber, { body }, { force: true });
    console.log(`[run-completion] post-processed PR #${prNumber} body (sanitized + checklist)`);
    return body;
  } catch (err) {
    if (err instanceof PublicationSecretError) throw err;
    if (options.failOnError) throw err;
    console.warn(`[run-completion] PR body post-processing failed: ${(err as Error).message}`);
    return null;
  }
}

// ─── Artifact scanning ───

const SCAN_ARTIFACT_TOP_LEVEL_EXCLUDES = new Set<string>(INTERNAL_ARTIFACT_COPY_EXCLUDES);

function shouldScanArtifactPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  const [topLevel] = normalized.split('/');
  return Boolean(topLevel) && !SCAN_ARTIFACT_TOP_LEVEL_EXCLUDES.has(topLevel);
}

export async function scanArtifacts(taskDir: string): Promise<ArtifactRef[]> {
  const artifactsDir = path.join(taskDir, 'artifacts');
  if (!existsSync(artifactsDir)) return [];

  const refs: ArtifactRef[] = [];
  async function walk(dir: string, prefix: string) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err) {
      console.warn(
        `[artifacts] failed to read artifact directory ${dir}: ${(err as Error).message.slice(0, 200)}`,
      );
      return;
    }
    for (const name of entries) {
      if (name === '.DS_Store' || name.startsWith('.')) continue;
      const relativePath = `${prefix}${name}`;
      if (!shouldScanArtifactPath(relativePath)) continue;
      const full = path.join(dir, name);
      try {
        const s = await lstat(full);
        if (s.isSymbolicLink()) continue;
        if (s.isDirectory()) {
          await walk(full, `${relativePath}/`);
        } else if (s.isFile()) {
          let sha256: string | undefined;
          try {
            const buf = await readFile(full);
            sha256 = createHash('sha256').update(buf).digest('hex');
          } catch (err) {
            console.debug('[artifacts] sha256 failed for', full, err);
          }
          refs.push({
            path: `artifacts/${relativePath}`,
            purpose: inferArtifactPurpose(relativePath),
            sizeBytes: s.size,
            sha256,
          });
        }
      } catch (err) {
        console.warn(
          `[artifacts] failed to inspect artifact ${full}: ${(err as Error).message.slice(0, 200)}`,
        );
      }
    }
  }
  await walk(artifactsDir, '');
  const byPath = new Map(refs.map((ref) => [ref.path, ref]));
  async function retainDeclaredFile(artifactPath: string): Promise<ArtifactRef | undefined> {
    const existing = byPath.get(artifactPath);
    if (existing) return existing;
    // Indexed proof JSON can live in hidden package directories. Retain only
    // declared files, never arbitrary hidden runtime/configuration trees.
    const relative = path.posix.relative('artifacts', artifactPath);
    if (!shouldScanArtifactPath(relative)) return undefined;
    let full = taskDir;
    let fileStat;
    try {
      for (const segment of artifactPath.split('/')) {
        full = path.join(full, segment);
        fileStat = await lstat(full);
        if (fileStat.isSymbolicLink()) break;
      }
      if (!fileStat?.isFile() || fileStat.isSymbolicLink()) return undefined;
      const bytes = await readFile(full);
      const ref: ArtifactRef = {
        path: artifactPath,
        purpose: inferArtifactPurpose(relative),
        sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
      refs.push(ref);
      byPath.set(artifactPath, ref);
      return ref;
    } catch (error) {
      // A missing indexed file remains a validation failure in the package
      // reader; the scanner must not invent a retained file for it.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        return undefined;
      throw error;
    }
  }
  for (const manifest of refs.filter(
    (ref) => path.posix.basename(ref.path) === 'artifact-manifest.json',
  )) {
    let document;
    try {
      document = JSON.parse(await readFile(path.join(taskDir, manifest.path), 'utf8'));
    } catch (error) {
      // Raw files remain browsable when an optional manifest is malformed.
      console.warn(
        `[artifacts] cannot read recording metadata in ${manifest.path}: ${String(error)}`,
      );
      continue;
    }
    if (validateArtifactManifestDocument(document).status !== 'valid') continue;
    const directory = path.posix.dirname(manifest.path);
    for (const entry of document.artifacts) {
      const artifactPath = path.posix.join(directory, entry.path);
      const ref = await retainDeclaredFile(artifactPath);
      if (!ref) continue;
      if (entry.type !== 'video') continue;
      if (entry.timelinePath) {
        const timelinePath = path.posix.join(directory, entry.timelinePath);
        if (await retainDeclaredFile(timelinePath)) ref.timelinePath = timelinePath;
      }
      if (entry.timelineUnavailableReason)
        ref.timelineUnavailableReason = entry.timelineUnavailableReason;
    }
  }
  return refs;
}
