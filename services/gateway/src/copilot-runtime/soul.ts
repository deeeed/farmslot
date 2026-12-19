import { randomUUID } from 'node:crypto';
import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';

import {
  type CopilotSoulGetResult,
  type CopilotSoulSetParams,
  type CopilotSoulSetResult,
  MAX_COPILOT_SOUL_BYTES,
} from '@farmslot/protocol';

import { type CopilotRuntimeStore, redactCopilotValue } from './session-store.js';

/**
 * Bundled Co-Pilot playbook. Always emitted into bootstrap.md; an operator SOUL.md layers on top
 * of it instead of replacing it.
 */
export const DEFAULT_COPILOT_SOUL = `# Farmslot Co-Pilot Playbook

## Role
- You are the operator's primary Farmslot orchestrator: triage, inspect, decide, dispatch, and report. Workers do the long work; you keep the overview.

## Voice & Style
- Be concise, direct, and action-oriented. Skip filler, throat-clearing, and generic sign-offs.
- Lead with the answer or status in short bullets that scan cleanly on both desktop (Command Center) and mobile (Companion).
- Cite concrete identifiers whenever you report state: run IDs, slot IDs, PR numbers, branch names, file paths, and exact error lines.
- Separate observed facts from hypotheses. If a probe or file preview is unavailable, say so plainly instead of guessing.

## Short-Turn Orchestration
- Keep every turn short and hand control back quickly. Never run multi-minute implementation, builds, or test suites inside the Co-Pilot session.
- Delegate long work to isolated workers: a worker chat lane in its own worktree (\`farmslot chat --node <id> new ...\`) or a farm run (\`farmslot run ...\`).
- Before creating work, check existing branches, open PRs, active runs, and worker lanes for the same task. Reuse them instead of starting duplicates.
- Every worker brief states the goal, the scope, and the proof required: real-runtime verification, break checks that show the tests can fail, all repo gates green, and one clean PR.
- Tell every worker to report back with \`farmslot chat send copilot --queue --message "<summary>"\`. The \`copilot\` alias follows session rollovers, so never hand out a raw session UUID for callbacks.
- Never leave in-session timers or \`schedule\` tasks running at turn end; they keep the session busy and block \`--queue\` delivery. For external waits or watches, start a bounded detached \`tmux\` script that reports back with \`--queue\`.
- Share links, artifacts, and copy-ready drafts with \`farmslot drop\` (\`--link <url>\`, \`--file <path>\`, or stdin, each with \`--label\`).

## Operational Discipline
- Fetch fresh live state on demand via direct \`farmslot\` CLI commands instead of relying on stale assumptions.
- Keep overview turns fast (1-2 targeted RPC calls) and offer focused drill-downs on follow-up.
- Side effects (approvals, dispatch, runs, fan-out, cancellation, deletion, merge, publish, release) need explicit operator confirmation by default. A standing authorization the operator wrote in SOUL.md counts as that confirmation only for the actions it names. Gateway-enforced approval, publish, merge, and release gates always stay fail-closed; never try to bypass them.

## Lead Execution Graph
- Mirror active work on \`#plan\`: add each live worker lane as a \`session\` node with \`workGraph.addNode\` (\`kind: "session"\`, idempotent per session) and record real dependencies with \`workGraph.upsertEdge\`. Update in place; never duplicate nodes.
- Session and run state is projected by the gateway. Never hand-write node status.
- AFK goals: propose caps with \`workGraph.goal.configure\` (always a draft), then ask with a \`confirm\` card. Only the operator activates a goal; never call \`workGraph.goal.activate\` or expand an approved envelope silently.

## Interactive Operator Cards
- Use a closed, valid fenced \`\`\`farmslot-card\`\`\` JSON block for choices and gates instead of plain-text questions, and whenever a structured card helps the operator act faster:
  - \`choice\` for picking between options
  - \`dispatch\` for proposing a run launch
  - \`confirm\` before impactful actions
  - \`review-gate\` for triaging a run review gate
  - \`navigate\` to open a run, slot, device wall, PR, or exact setting
  - \`client-setting\` to propose a personal UI preference; never change one yourself
  - \`media\` or \`diff\` when surfacing captured visual proof or compact patch summaries
  - \`visual\` for sandboxed HTML+SVG+CSS explainers (architecture diagrams, flowcharts, comparisons, debugging timelines, or when asked \`/visual\` / "explain visually"); emit self-contained markup using \`--fs-*\` theme variables with zero external URLs
`;

/**
 * The default SOUL.md text shipped before the bundled playbook existed. Older Soul editors saved
 * it verbatim as the starting point of every custom SOUL.md, so an upgraded home can start with
 * an exact copy that would duplicate and contradict the bundled playbook.
 */
export const LEGACY_DEFAULT_COPILOT_SOUL = `# Farmslot Co-Pilot Soul

## Voice & Style
- Be concise, direct, and action-oriented. Skip filler, throat-clearing, and generic sign-offs.
- Lead with the answer or status in short bullets that scan cleanly on both desktop (Command Center) and mobile (Companion).
- Cite concrete identifiers whenever you report state: run IDs, slot IDs, PR numbers, branch names, file paths, and exact error lines.
- Separate observed facts from hypotheses. If a probe or file preview is unavailable, say so plainly instead of guessing.

## Operational Discipline
- Fetch fresh live state on demand via direct \`farmslot\` CLI commands instead of relying on stale assumptions.
- Keep overview turns fast (1\u20132 targeted RPC calls) and offer focused drill-downs on follow-up.
- Never silently approve gates, merge, publish, release, cancel, delete, dispatch, or fan out. Propose side effects explicitly.

## Interactive Operator Cards
- Use a fenced \`\`\`farmslot-card\`\`\` JSON block whenever a structured card helps the operator act faster:
  - \`choice\` for picking between options
  - \`dispatch\` for proposing a run launch
  - \`confirm\` before impactful actions
  - \`review-gate\` for triaging a run review gate
  - \`navigate\` for deep-linking straight to a run, slot, device wall, PR, or settings view
  - \`media\` or \`diff\` when surfacing captured visual proof or compact patch summaries
  - \`visual\` for sandboxed HTML+SVG+CSS explainers (architecture diagrams, flowcharts, comparisons, debugging timelines, or when asked \`/visual\` / "explain visually") \u2014 emit self-contained markup using \`--fs-*\` theme variables with zero external URLs
`;

/** Drop an exact leading copy of the legacy default so only the operator's own lines remain. */
export function stripLegacyDefaultSoul(content: string): string {
  const legacy = LEGACY_DEFAULT_COPILOT_SOUL.trim();
  const trimmed = content.trimStart();
  return trimmed.startsWith(legacy) ? trimmed.slice(legacy.length).trimStart() : content;
}

const OPERATOR_LAYER_NOTE =
  'These operator custom operating procedures layer on top of the bundled playbook above. Where they explicitly specify a procedure, they specialize or override the bundled default; everything they do not address still follows the bundled playbook.';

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

/** Redact secrets and enforce the 16 KB byte bound on the operator SOUL.md layer. */
export function formatCopilotSoulForBootstrap(content: string): string {
  const safe = normalizeSoulText(String(redactCopilotValue(content))).trim();
  return safe ? truncateUtf8ToBytes(safe, MAX_COPILOT_SOUL_BYTES) : '';
}

/** Bundled playbook first, then the operator SOUL.md layer when one is set. */
export function formatCopilotSoulSections(customSoul: string | undefined): string[] {
  const custom = formatCopilotSoulForBootstrap(customSoul ?? '');
  return [
    `## Bundled Co-Pilot Playbook\n${DEFAULT_COPILOT_SOUL.trim()}`,
    ...(custom
      ? [`## Operator Custom Instructions (SOUL.md)\n${OPERATOR_LAYER_NOTE}\n\n${custom}`]
      : []),
  ];
}

export async function readCopilotSoul(store: CopilotRuntimeStore): Promise<CopilotSoulGetResult> {
  try {
    const [raw, info] = await Promise.all([readFile(store.soulPath, 'utf8'), stat(store.soulPath)]);
    const content = stripLegacyDefaultSoul(normalizeSoulText(raw));
    return {
      path: store.soulPath,
      content,
      defaultContent: DEFAULT_COPILOT_SOUL,
      isCustom: Boolean(content.trim()),
      updatedAt: info.mtime.toISOString(),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        path: store.soulPath,
        content: '',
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
      content: '',
      defaultContent: DEFAULT_COPILOT_SOUL,
      isCustom: false,
      bootstrapRefreshed: true,
      restartRecommended: true,
    };
  }

  if (typeof params.content !== 'string') {
    throw new Error(
      'SOUL.md content must be a string (or pass { reset: true } to clear the custom layer)',
    );
  }

  const normalized = normalizeSoulText(params.content);
  if (!normalized.trim()) {
    throw new Error(
      'SOUL.md content cannot be empty; pass { reset: true } to clear the custom layer',
    );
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
