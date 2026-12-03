import { randomUUID } from 'node:crypto';
import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';

import {
  type CopilotSoulGetResult,
  type CopilotSoulSetParams,
  type CopilotSoulSetResult,
  MAX_COPILOT_SOUL_BYTES,
} from '@farmslot/protocol';

import { type CopilotRuntimeStore, redactCopilotValue } from './session-store.js';

export const DEFAULT_COPILOT_SOUL = `# Farmslot Co-Pilot Soul

## Voice & Style
- Be concise, direct, and action-oriented. Skip filler, throat-clearing, and generic sign-offs.
- Lead with the answer or status in short bullets that scan cleanly on both desktop (Command Center) and mobile (Companion).
- Cite concrete identifiers whenever you report state: run IDs, slot IDs, PR numbers, branch names, file paths, and exact error lines.
- Separate observed facts from hypotheses. If a probe or file preview is unavailable, say so plainly instead of guessing.

## Operational Discipline
- Fetch fresh live state on demand via direct \`farmslot\` CLI commands instead of relying on stale assumptions.
- Keep overview turns fast (1–2 targeted RPC calls) and offer focused drill-downs on follow-up.
- Never silently approve gates, merge, publish, release, cancel, delete, dispatch, or fan out. Propose side effects explicitly.

## Interactive Operator Cards
- Use a fenced \`\`\`farmslot-card\`\`\` JSON block whenever a structured card helps the operator act faster:
  - \`choice\` for picking between options
  - \`dispatch\` for proposing a run launch
  - \`confirm\` before impactful actions
  - \`review-gate\` for triaging a run review gate
  - \`navigate\` for deep-linking straight to a run, slot, device wall, PR, or settings view
  - \`media\` or \`diff\` when surfacing captured visual proof or compact patch summaries
  - \`visual\` for sandboxed HTML+SVG+CSS explainers (architecture diagrams, flowcharts, comparisons, debugging timelines, or when asked \`/visual\` / "explain visually") — emit self-contained markup using \`--fs-*\` theme variables with zero external URLs
`;

function normalizeSoulText(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), 'utf8') <= maxBytes) {
    end += 1;
  }
  return `${text.slice(0, end)}\n… [truncated to ${maxBytes} bytes]`;
}

/** Redact secrets and enforce the 16 KB byte bound before injecting SOUL.md into bootstrap.md. */
export function formatCopilotSoulForBootstrap(content: string): string {
  const safe = normalizeSoulText(String(redactCopilotValue(content))).trim();
  const effective = safe || DEFAULT_COPILOT_SOUL.trim();
  return truncateUtf8ToBytes(effective, MAX_COPILOT_SOUL_BYTES);
}

export async function readCopilotSoul(store: CopilotRuntimeStore): Promise<CopilotSoulGetResult> {
  try {
    const [raw, info] = await Promise.all([readFile(store.soulPath, 'utf8'), stat(store.soulPath)]);
    const content = normalizeSoulText(raw);
    return {
      path: store.soulPath,
      content,
      defaultContent: DEFAULT_COPILOT_SOUL,
      isCustom: true,
      updatedAt: info.mtime.toISOString(),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        path: store.soulPath,
        content: DEFAULT_COPILOT_SOUL,
        defaultContent: DEFAULT_COPILOT_SOUL,
        isCustom: false,
      };
    }
    throw error;
  }
}

export async function writeCopilotSoul(
  store: CopilotRuntimeStore,
  params: CopilotSoulSetParams,
): Promise<CopilotSoulSetResult> {
  if (!params || typeof params !== 'object') {
    throw new Error('Invalid Co-Pilot SOUL.md update payload');
  }

  if (params.reset === true) {
    try {
      await unlink(store.soulPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return {
      path: store.soulPath,
      content: DEFAULT_COPILOT_SOUL,
      defaultContent: DEFAULT_COPILOT_SOUL,
      isCustom: false,
      bootstrapRefreshed: true,
      restartRecommended: true,
    };
  }

  if (typeof params.content !== 'string') {
    throw new Error(
      'SOUL.md content must be a string (or pass { reset: true } to restore default)',
    );
  }

  const normalized = normalizeSoulText(params.content);
  if (!normalized.trim()) {
    throw new Error('SOUL.md content cannot be empty; pass { reset: true } to restore the default');
  }

  const byteLength = Buffer.byteLength(normalized, 'utf8');
  if (byteLength > MAX_COPILOT_SOUL_BYTES) {
    throw new Error(
      `SOUL.md exceeds maximum size of ${MAX_COPILOT_SOUL_BYTES} bytes (received ${byteLength} bytes)`,
    );
  }

  await store.ensure();
  const temporaryPath = `${store.soulPath}.tmp.${process.pid}.${randomUUID()}`;
  await writeFile(temporaryPath, normalized, { encoding: 'utf8', mode: 0o600 });
  await rename(temporaryPath, store.soulPath);
  await chmod(store.soulPath, 0o600);
  const info = await stat(store.soulPath);

  return {
    path: store.soulPath,
    content: normalized,
    defaultContent: DEFAULT_COPILOT_SOUL,
    isCustom: true,
    updatedAt: info.mtime.toISOString(),
    bootstrapRefreshed: true,
    restartRecommended: true,
  };
}
