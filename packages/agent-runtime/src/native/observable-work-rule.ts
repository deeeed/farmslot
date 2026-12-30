import type { NativeSessionCreateParams, NativeSessionInfo } from '@farmslot/protocol';

import { bundledSkillInstructions, type DiscoveredSkill } from './skill-discovery.js';

/**
 * The drop-in rule of the observable-work skill, word for word (a test compares them). The full
 * CLI contract stays in the skill, which the session reads when it needs it.
 */
export const OBSERVABLE_WORK_RULE = `## Observable work

- Start each task with \`farmslot work init --title "<task>" --step "<first>" --step "<second>"\`, at most 20 steps. For more, count them with \`--total <steps>\`.
- In a long-running session, open a new \`farmslot work init\` for each new multi-step task, and skip \`farmslot work\` on quick Q&A turns.
- After each step run the \`step\` command the last write printed.
- For a decision, use \`work put --ask\` with \`--choice key=label\`, then \`work wait <id>\`.
- Prove with \`work prove <id> --if-seq <seq> -- <test command>\` after you commit.
- On exit 3, read the unit again before writing.
- Finish with \`--state done\`, \`failed\` or \`cancelled\`. Say "verified" only when \`work verify\` does.
- Report to the session that started you with \`farmslot chat send --parent --queue --message-file -\`, never with a runner-local \`SendMessage\`.`;

/** A resumed chat keeps the rule it was launched with unless the request says otherwise. */
export function observableWorkGuidance(
  params: Pick<NativeSessionCreateParams, 'observableWork'>,
  previous?: Pick<NativeSessionInfo, 'observableWorkGuidance'>,
): Pick<NativeSessionInfo, 'observableWorkGuidance'> {
  return (params.observableWork ?? previous?.observableWorkGuidance)
    ? { observableWorkGuidance: true }
    : {};
}

/**
 * Everything Farmslot appends to the runner's own instructions at launch: the skills hint, followed
 * by the rule when this session has it. The launch sends this text and the session records it.
 */
export function sessionInstructions(
  skills: readonly DiscoveredSkill[],
  { observableWorkGuidance: guided }: Pick<NativeSessionInfo, 'observableWorkGuidance'>,
): string | undefined {
  return (
    [bundledSkillInstructions(skills), guided && OBSERVABLE_WORK_RULE]
      .filter(Boolean)
      .join('\n\n') || undefined
  );
}
