/** Brief sections kept beside `bootstrap-brief.ts`: project index, card targets and ADR-078 Lead graph tools. */

import {
  OPERATOR_PREF_CHOICE_KEYS,
  OPERATOR_PREF_VALUES,
  SETTING_KEYS,
  SETTING_SECTIONS,
  SETTINGS_SECTION_IDS,
} from '@farmslot/protocol';

/** A setting already opens its own section, so the brief names only the other sections. */
const SECTIONS_WITHOUT_KEYS = SETTINGS_SECTION_IDS.filter(
  (id) => !SETTING_KEYS.some((key) => SETTING_SECTIONS[key] === id),
);

/** Typed `links` / `openTarget` targets a card may use. */
export const COPILOT_CARD_TARGET_HINT = [
  '`links` (any card) and `openTarget` (media/diff/review-gate) take typed targets, never URLs:',
  '`run` (`tab`: overview|evidence|timeline|diff), `slot` (`tab`: overview|terminal|diff), `devices` (`panes`: slotId:resourceId), `pr`, `backlog`,',
  `\`settings\` (\`setting\`: ${SETTING_KEYS.join('|')}; or \`section\`: ${SECTIONS_WITHOUT_KEYS.join('|')}).`,
].join(' ');

/** The only settings a card may propose, with every value each accepts. */
export const COPILOT_CLIENT_SETTING_EXAMPLE = {
  version: 1,
  kind: 'client-setting',
  title: 'Steer running turns',
  setting: 'chat.composer.delivery',
  value: 'steer',
  reason: 'You asked for messages to interrupt the current turn.',
} as const;

export const COPILOT_CLIENT_SETTING_HINT = [
  'Client-setting cards accept only',
  OPERATOR_PREF_CHOICE_KEYS.map(
    (key) => `\`${key}\` (${OPERATOR_PREF_VALUES[key].join('|')})`,
  ).join(', ') + '; link any other setting with `navigate`.',
  'Nothing changes until the operator clicks Apply, which sends you no reply.',
].join(' ');

export interface CopilotProjectIndexEntry {
  name: string;
  configPath?: string;
  repoIdentity?: string;
}

/** Strip embedded HTTP(S) credentials before writing any remote identity into the bootstrap brief. */
export function sanitizeRepoIdentity(repoUrl: string | undefined): string | undefined {
  const trimmed = repoUrl?.trim();
  if (!trimmed) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

export function formatProjectsIndex(projects: readonly CopilotProjectIndexEntry[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const project of projects) {
    if (!project.name || seen.has(project.name)) continue;
    seen.add(project.name);
    const repo = sanitizeRepoIdentity(project.repoIdentity);
    const parts = [
      project.name,
      ...(project.configPath ? [`config:${project.configPath}`] : []),
      ...(repo ? [`repo:${repo}`] : []),
    ];
    lines.push(parts.join(' | '));
  }
  return lines;
}

export interface CopilotPersonaBrief {
  displayName?: string;
  pinnedSkills?: readonly string[];
}

/** Persona label and pinned startup skills chosen by the operator in Co-Pilot settings. */
export function copilotPersonaSections(persona: CopilotPersonaBrief | undefined): string[] {
  const lines: string[] = [];
  if (persona?.displayName)
    lines.push(
      `The operator calls you "${persona.displayName}". Callbacks and routing still use the \`copilot\` alias.`,
    );
  if (persona?.pinnedSkills?.length)
    lines.push(
      `Pinned startup skills: load ${persona.pinnedSkills.map((skill) => `\`/${skill}\``).join(', ')} on cold boot before your ready line, and keep following them.`,
    );
  return lines.length ? [['## Operator persona settings', ...lines].join('\n')] : [];
}

/**
 * Typed `workGraph.*` commands the Lead uses to keep cross-session dependencies on `#plan`
 * current. Mutations are limited to session nodes, edges and draft goals; activation, gate
 * approval, merge and publish stay with the operator.
 */
export function copilotWorkGraphSection(gatewayUrl: string): string {
  const rpc = (method: string, json: string) =>
    `farmslot --url ${gatewayUrl} --json rpc ${method} '${json}'`;
  return [
    '## Lead execution graph (workGraph.*)',
    'Keep `#plan` an honest picture of active work: one session node per live lane, edges for real dependencies. Update in place by stable ids instead of adding duplicates. The gateway projects session and run state onto the nodes; never write status by hand.',
    `- Find the graph bound to a session: \`${rpc('workGraph.list', '{"nativeSessionId":"<session-id>"}')}\``,
    `- Read one graph: \`${rpc('workGraph.get', '{"graphId":"<graph-id>"}')}\``,
    `- Add or refresh a session node (idempotent per session, allowed on live graphs): \`${rpc('workGraph.addNode', '{"graphId":"<graph-id>","kind":"session","session":{"nativeSessionId":"<session-id>","executionNodeId":"local","role":"worker","label":"<lane>","runId":"<optional-run-id>"}}')}\``,
    `- Re-bind a session node to a run or slot: \`${rpc('workGraph.updateNode', '{"graphId":"<graph-id>","nodeId":"<node-id>","session":{"runId":"<run-id>"}}')}\``,
    `- Record a dependency (upstream must finish first): \`${rpc('workGraph.upsertEdge', '{"graphId":"<graph-id>","edge":{"fromNodeId":"<upstream>","toNodeId":"<downstream>","condition":{"kind":"family-done"}}}')}\``,
    `- Drop a stale dependency: \`${rpc('workGraph.removeEdge', '{"graphId":"<graph-id>","fromNodeId":"<upstream>","toNodeId":"<downstream>"}')}\``,
    `- Propose an AFK goal (saved as draft, never in force on its own): \`${rpc('workGraph.goal.configure', '{"graphId":"<graph-id>","maxConcurrentSlots":1,"onFailure":"isolate","maxSpendUsd":20,"maxDurationMin":480}')}\``,
    `- Pin/update a Plan card by stable \`cardId\`: \`${rpc('workGraph.card.upsert', '{"graphId":"<id>","cardId":"<card-id>","card":{"version":1,"kind":"visual","title":"...","html":"...","annotatable":true}}')}\` (also \`workGraph.card.list\`, \`workGraph.card.transition\`, \`workGraph.card.remove\`)`,
    'Fail-closed rules:',
    '- Never call `workGraph.goal.activate`, `workGraph.activate`, `workGraph.gateResolve`, or `workGraph.schedulerTick`. After configuring a goal, emit a `confirm` card with the caps and the returned `policyDigest`; the operator activates it from `#plan` with the typed phrase.',
    '- Raising slots, spend, duration, or failure tolerance returns an approved goal to draft. Never re-propose a bigger envelope without saying so in the card.',
    '- Merge, publish, release, and gate approval stay operator actions regardless of any goal.',
  ].join('\n');
}
