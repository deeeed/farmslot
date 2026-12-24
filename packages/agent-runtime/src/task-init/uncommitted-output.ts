import { isNegatedInstruction } from './artifact-only-guard.js';

/** The one commit rule every blind eval brief, checklist and fix brief states. */
export const BLIND_EVAL_NO_COMMIT_RULE =
  'Do not commit, push, or publish; leave changes as a working-tree diff on the prepared base commit; Farmslot freezes the working diff and validation artifacts as the comparison output.';

const KEEP_UNCOMMITTED = 'leave the change uncommitted';
const GIT_COMMIT = String.raw`\bgit\s+(?:-[cC]\s+\S+\s+)*commit\b(?!-)`;
/** The rest of a clause: a code span or bold text never ends it, a new instruction does. */
const CLAUSE = String.raw`(?:\x60[^\x60]*\x60|(?!\*\*|[.,;:](?:\s|$|\*\*)|\s+[(—–]|\s+and\s+(?:write|signal|mark|run|verify|update|record|continue|capture|push)\b)[^\x60])*`;
const COMMIT_INSTRUCTIONS = [
  // A code span that commits, with the verb that runs it.
  new RegExp(String.raw`(?:\brun\s+)?\x60[^\x60]*${GIT_COMMIT}[^\x60]*\x60`, 'gi'),
  // "commit it", "Commit the fix and tests locally": the verb with its object, never "the commit".
  new RegExp(
    String.raw`(?<!\b(?:the|a|an|this|that|each|per|base|merge|marker|fix|starting|by|of|single|conventional)\s)\bcommit\s+(?:it|them|this|these|those|the|your|all|any|only|locally|cleanly|intentional|changes|fixes|work)\b${CLAUSE}`,
    'gi',
  ),
  /\bto\s+a\s+local\s+commit\b/gi,
  // A bare "Commit" that opens a step, a sentence or a clause.
  /(?<=^|[.;,:]\s|\*\*|\d\.\s|\]\s|\b(?:and|then)\s)commit(?=\s*(?:\*\*|[.,;:(—–]|$))/gim,
  new RegExp(
    String.raw`\b(?:make|create|use)\s+(?:[\w-]+\s+){0,4}commits?(?:\(s\))?(?![\w-])${CLAUSE}`,
    'gi',
  ),
];

/** `source` with each commit instruction turned into the no-commit one; prohibitions stay. */
function rewriteProse(source: string): string {
  let rewritten = source.replace(/\bclean local commit\b/gi, 'final working tree');
  for (const pattern of COMMIT_INSTRUCTIONS)
    rewritten = rewritten.replace(pattern, (match: string, ...rest: unknown[]) => {
      const offset = rest.find((value) => typeof value === 'number') ?? 0;
      // Text quoted in a code span is not an instruction.
      if (rewritten.slice(0, offset).split('`').length % 2 === 0) return match;
      // An aside such as "(never `git add -A`)" does not negate what follows it.
      const before = rewritten.slice(0, offset).replace(/\([^()]*\)/g, '');
      const line = before + rewritten.slice(offset);
      if (isNegatedInstruction(line, before.length, match.length)) return match;
      return /^[A-Z]/.test(match) ? `L${KEEP_UNCOMMITTED.slice(1)}` : KEEP_UNCOMMITTED;
    });
  if (rewritten === source) return source;
  // "**19. Commit** — atomic commit(s) …": the explanation goes with the step it explained.
  return rewritten.replace(/(uncommitted\*\*)\s+[—–-]\s.*\bcommits?\b.*$/i, '$1');
}

/**
 * Drops the commit steps of a shared checklist for a run whose output is its working tree. Steps keep
 * their numbers and markers, so `mark N` still matches the template.
 */
export function removeCommitInstructions(markdown: string): string {
  const gitCommit = new RegExp(GIT_COMMIT, 'i');
  let inFence = false;
  let inRemovedCommand = false;
  const lines: string[] = [];
  for (const line of markdown.split('\n')) {
    if (line.trim().startsWith('```')) {
      inFence = !inFence;
      inRemovedCommand = false;
      lines.push(line);
    } else if (!inFence) {
      lines.push(rewriteProse(line));
    } else if (inRemovedCommand) {
      inRemovedCommand = line.endsWith('\\');
    } else if (gitCommit.test(line) && !line.trim().startsWith('#')) {
      inRemovedCommand = line.endsWith('\\');
      lines.push(`${line.match(/^\s*/)?.[0] ?? ''}# Blind eval: commit command removed.`);
    } else {
      lines.push(line);
    }
  }
  return lines.join('\n');
}
