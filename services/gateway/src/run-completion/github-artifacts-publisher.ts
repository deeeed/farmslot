// The legacy evidence sink (ADR-082): files pushed to the project's public `artifacts_repo` and
// linked one by one. It has no review page and shares nothing between publications. ADR-082
// Phase 5 deletes it with `artifacts_repo`.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { EvidencePublisher, FlowType } from '@farmslot/protocol';

import { assertHeavyWriteRoom } from '../core/heavy-write-room.js';
import { execLocal, farmslotRoot } from '../core/index.js';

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

export interface GithubArtifactsPublication {
  artifactsRepo: string;
  flowType: FlowType;
  runId: string;
  prNumber: number;
  /** Every file to link, by the sha256 of its bytes. */
  files: ReadonlyMap<string, readonly string[]>;
  /** A folder to push whole. Without it, only the blobs put here are staged and pushed. */
  sourceDir?: string;
}

export interface GithubArtifactsPublisher extends EvidencePublisher {
  /** This publication's id; a new one each time, so a posted body never loses its media. */
  readonly id: string;
  /** Where the repository keeps it, `<flow>/<id>`. */
  readonly folder: string;
  fileUrl(file: string, sha256: string): string;
  /** Remove what was staged. */
  close(): Promise<void>;
}

export function githubArtifactsRepoPublisher(
  options: GithubArtifactsPublication,
): GithubArtifactsPublisher {
  const { artifactsRepo, flowType, files, sourceDir } = options;
  const flow = flowType === 'review-pr' ? 'review' : flowType === 'dev' ? 'feature' : 'fix';
  // Never replace media linked by a previous body before the new body is posted.
  const id = `${options.prNumber}-evidence/${randomUUID()}`;
  const folder = `${flow === 'fix' ? 'fixes' : `${flow}s`}/${id}`;
  const staging = path.join(
    '/tmp',
    `farmslot-selected-artifacts-${options.runId.slice(0, 8)}-${randomUUID()}`,
  );
  const staged = new Set<string>();
  let pushed = false;
  return {
    kind: 'github-artifacts-repo',
    tiers: ['public'],
    id,
    folder,
    has: async (sha256) => staged.has(sha256) || (sourceDir !== undefined && files.has(sha256)),
    async putBlob({ sha256 }, bytes) {
      const paths = files.get(sha256);
      if (!paths) throw new Error(`Blob ${sha256} names no file of this publication.`);
      if (!staged.size) await assertHeavyWriteRoom(staging);
      for (const file of paths) {
        const target = path.join(staging, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      staged.add(sha256);
    },
    hasPage: async (publicationId) => pushed && publicationId === id,
    /** One push delivers everything staged. There is no page, so `pages` is empty. */
    async putPage(publicationId, pages) {
      if (publicationId !== id || pages.size)
        throw new Error('The artifacts repo sink stores files, not a review page.');
      const script = path.join(farmslotRoot(), 'scripts', 'gh-upload-asset.sh');
      const result = await execLocal(
        `bash '${script}' --dir '${sourceDir ?? staging}' --artifacts-repo '${artifactsRepo}' --flow '${flow}' --id '${id}'`,
      );
      if (result.exitCode !== 0)
        throw new Error(
          `gh-upload-asset.sh exited ${result.exitCode}: ${result.stderr.trim().split('\n').at(-1) ?? ''}`,
        );
      pushed = true;
    },
    resolve: async (publicationId) => ({
      sink: 'github-artifacts-repo',
      bundleId: publicationId,
      reviewUrl: `https://github.com/${artifactsRepo}/tree/main/${folder}`,
    }),
    fileUrl: (file, sha256) =>
      uploadedArtifactUrl(
        `https://raw.githubusercontent.com/${artifactsRepo}/main/${folder}`,
        file,
        sha256.slice(0, 16),
      ),
    close: () => rm(staging, { recursive: true, force: true }),
  };
}
