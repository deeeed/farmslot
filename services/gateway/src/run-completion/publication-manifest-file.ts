// Reads the evidence manifests a publication selects from, on the worker or in the gateway's copy.

import { readFile } from 'node:fs/promises';

import { type EvidenceManifest, validateEvidenceManifest } from './evidence-manifest.js';

export interface PublicationManifestReadIO {
  readText(file: string): Promise<string | null>;
}

export const localPublicationManifestReadIO: PublicationManifestReadIO = {
  async readText(file) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
};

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

export async function readEvidenceManifestFile(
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
