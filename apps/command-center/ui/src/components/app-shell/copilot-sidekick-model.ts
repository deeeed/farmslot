import {
  copilotDisplayName,
  type CopilotRuntimeSession,
  type NativeSessionCreateParams,
} from '@farmslot/protocol';

/** An ephemeral standalone chat launched from the Co-Pilot drawer; never the primary runtime. */
export interface CopilotSidekickRef {
  sessionId: string;
  executionNodeId: string;
  name: string;
}

export type CopilotDrawerTarget = 'primary' | `sidekick:${string}`;

export function sidekickTargetKey(ref: Pick<CopilotSidekickRef, 'sessionId' | 'executionNodeId'>) {
  return `sidekick:${ref.executionNodeId}:${ref.sessionId}` as const;
}

const SIDEKICK_BASE_NAME = 'Sidekick';

/**
 * A distinct non-Lead label: `Sidekick`, `Sidekick 2`, … — and `Quick sidekick N` if the primary
 * Co-Pilot's persona name itself collides, so a sidekick can never present as the Lead.
 */
export function nextSidekickName(primaryName: string, existing: readonly string[]): string {
  const primary = primaryName.trim().toLowerCase();
  const base = primary.startsWith(SIDEKICK_BASE_NAME.toLowerCase())
    ? 'Quick sidekick'
    : SIDEKICK_BASE_NAME;
  const taken = new Set([primary, ...existing.map((name) => name.trim().toLowerCase())]);
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * `native.session.create` params inheriting the primary Co-Pilot's runner, model, effort, checkout
 * and node. Deliberately a plain standalone chat: no `copilot.*` method, runtime id, bootstrap
 * (MEMORY.md / SOUL.md / HANDOVER.md) or `copilot` alias is involved.
 */
export function quickSidekickCreateParams(
  primary: Pick<
    CopilotRuntimeSession,
    'runner' | 'model' | 'effort' | 'checkout' | 'nativeSession' | 'displayName'
  >,
  existingNames: readonly string[],
): NativeSessionCreateParams {
  const cwd = primary.checkout.path.trim();
  if (!primary.runner || !cwd) {
    throw new Error('The primary Co-Pilot has no runner or checkout to inherit yet.');
  }
  return {
    executionNodeId: primary.nativeSession?.executionNodeId ?? 'local',
    runner: primary.runner,
    cwd,
    ...(primary.model ? { model: primary.model } : {}),
    ...(primary.effort ? { effort: primary.effort } : {}),
    name: nextSidekickName(copilotDisplayName(primary), existingNames),
  };
}

/** Closed or failed sidekicks leave the switcher; one the session list has not caught up to stays. */
export function liveSidekicks(
  sidekicks: readonly CopilotSidekickRef[],
  sessions: ReadonlyMap<string, { state: string }>,
): CopilotSidekickRef[] {
  return sidekicks.filter((ref) => {
    const session = sessions.get(`${ref.executionNodeId}:${ref.sessionId}`);
    return !session || (session.state !== 'closed' && session.state !== 'failed');
  });
}
