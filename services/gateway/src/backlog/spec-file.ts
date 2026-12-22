import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { BacklogItem, BacklogUpdateParams } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { farmslotRoot } from '../fleet/state.js';

import { extractBacklogAcceptanceCriteria } from './spec.js';

export function normalizeOptionalSpecPath(value: unknown): string | undefined {
  const specPath = typeof value === 'string' ? value.trim() : undefined;
  if (!specPath) return undefined;
  if (specPath.includes('\0')) throw new Error('specPath cannot contain null bytes');
  return specPath;
}

export function resolveSpecPath(specPath: string): string {
  const resolved = path.resolve(farmslotRoot(), specPath);
  const root = path.resolve(currentFarmPaths('gateway').state.backlogSpecs);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('specPath must stay within the configured backlog spec directory');
  }
  return resolved;
}

export async function readBacklogSpecMarkdown(item: BacklogItem): Promise<string | null> {
  if (!item.specPath) return null;
  return readFile(resolveSpecPath(item.specPath), 'utf-8');
}

export async function assertBacklogSpecReady(item: BacklogItem): Promise<void> {
  if (!item.specPath) return;
  // Markdown specs are allowed on any sourceKind (manual, jira, github).
  // Tracker identity (Jira key / GH issue) stays on sourceRef; the markdown
  // file is additive AC/context and is injected into initialContext for all
  // kinds. Structured ticketData remains manual-only so jira/github still
  // fetch live ticket payloads at run time.
  const markdown = await readBacklogSpecMarkdown(item);
  const acceptanceCriteria = extractBacklogAcceptanceCriteria(markdown ?? '');
  if (acceptanceCriteria.length === 0) {
    throw new Error(
      `Markdown-backed backlog specs require a non-empty ## Acceptance Criteria section: ${item.specPath}`,
    );
  }
}

/** What a work graph writes when it places an item in a lane, on any candidate. */
const PLACEMENT_UPDATE_KEYS = new Set(['itemId', 'priority', 'allowedSlots']);

/**
 * Runs before the update touches the live item: the check reads a file, and a
 * persist already in flight would write a half-applied update to disk.
 * Finished items keep accepting edits after their spec file is gone.
 */
export async function assertUpdateKeepsSpecReady(
  item: BacklogItem,
  params: BacklogUpdateParams,
): Promise<void> {
  const specPath =
    params.specPath === undefined ? item.specPath : normalizeOptionalSpecPath(params.specPath);
  const placementOnly = Object.keys(params).every((key) => PLACEMENT_UPDATE_KEYS.has(key));
  if (
    item.status === 'ready' ||
    (item.status === 'candidate' && !placementOnly) ||
    specPath !== item.specPath
  ) {
    await assertBacklogSpecReady({ ...item, specPath });
  }
}
