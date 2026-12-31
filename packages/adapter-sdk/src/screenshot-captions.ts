import {
  isRecord,
  readScreenshotHud,
  type RecipeScreenshotHud,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';

/** A screenshot's title and status line. A fact nobody recorded is left out. */
export interface ScreenshotCaption {
  title: string;
  ok?: boolean;
  stepIndex?: number;
  stepTotal?: number;
  durationMs?: number;
  nodeId?: string;
  criteria?: readonly string[];
}

const GENERATED_NAME = /^(\d{3,})-(pass|fail)-(.+)\.(?:png|jpe?g|webp)$/iu;
const AGENT_PREVIEW = /^(.*\/)?agent-previews\/([^/]+)\.webp$/iu;

/** The recorded facts, else what a generated filename says; null for any other name. */
export function screenshotCaption(
  file: string,
  hud?: RecipeScreenshotHud | null,
): ScreenshotCaption | null {
  if (hud) {
    const { traceIndex: _traceIndex, previewPath: _previewPath, intent, ...facts } = hud;
    return { ...facts, title: intent || hud.nodeId };
  }
  const match = GENERATED_NAME.exec(file.split('/').at(-1) ?? '');
  if (!match) return null;
  const words = match[3]!.replaceAll('-', ' ');
  return {
    title: words.charAt(0).toUpperCase() + words.slice(1),
    ok: match[2]!.toLowerCase() === 'pass',
    stepIndex: Number(match[1]),
  };
}

/** `Step 5/12 · 1.2 s · node-id · AC-1`, without the parts that are unknown. */
export function screenshotCaptionDetail(caption: ScreenshotCaption): string {
  const { stepIndex, stepTotal, durationMs, nodeId, criteria } = caption;
  return [
    stepIndex === undefined
      ? ''
      : `Step ${stepIndex}${stepTotal === undefined ? '' : `/${stepTotal}`}`,
    durationMs === undefined ? '' : `${(durationMs / 1000).toFixed(1)} s`,
    nodeId && nodeId !== caption.title ? nodeId : '',
    ...(criteria ?? []),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Drops each `agent-previews/*.webp` whose full screenshot is in the same list. */
export function withoutAgentPreviews<T>(items: readonly T[], pathOf: (item: T) => string): T[] {
  const originals = new Set(
    items
      .map(pathOf)
      .filter((file) => !AGENT_PREVIEW.test(file))
      .flatMap((file) => /^(.*)\.(?:png|jpe?g|webp)$/iu.exec(file)?.[1] ?? []),
  );
  return items.filter((item) => {
    const preview = AGENT_PREVIEW.exec(pathOf(item));
    return !preview || !originals.has(`${preview[1] ?? ''}${preview[2]}`);
  });
}

type CaptionedPackage = Pick<RecordedEvidencePackageInput, 'manifest' | 'comparisonDependencies'>;

/** Captions for a package's screenshots, by transport path, retained comparison runs included. */
export function screenshotCaptionReader(
  pkg: CaptionedPackage | undefined,
  prefix = '',
): (artifactPath: string) => ScreenshotCaption | null {
  const recorded = new Map<string, RecipeScreenshotHud>();
  const visit = (source: CaptionedPackage, root: string, depth: number) => {
    if (depth > 16) return; // Canonical validation refuses deeper or cyclic declarations.
    const entries = isRecord(source.manifest) ? source.manifest.artifacts : undefined;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const hud = readScreenshotHud(entry);
      if (hud && typeof entry.path === 'string') recorded.set(`${root}${entry.path}`, hud);
    }
    for (const child of source.comparisonDependencies ?? [])
      visit(child.input, `${root}${child.artifactRoot}/`, depth + 1);
  };
  if (pkg) visit(pkg, prefix, 0);
  return (artifactPath) => screenshotCaption(artifactPath, recorded.get(artifactPath));
}
