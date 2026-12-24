import { isNegatedInstruction } from './artifact-only-guard.js';

/** The one commit rule every blind eval brief, checklist and fix brief states. */
export const BLIND_EVAL_NO_COMMIT_RULE =
  'Do not commit, push, or publish; leave changes as a working-tree diff on the prepared base commit; Farmslot freezes the working diff and validation artifacts as the comparison output.';

const KEEP_UNCOMMITTED = 'leave the change uncommitted';
const GIT_COMMIT = String.raw`\bgit\s+(?:-[cC]\s+\S+\s+)*commit\b(?!-)`;
/** The commit command alone, up to the next shell operator outside quotes. */
const COMMIT_COMMAND = new RegExp(
  String.raw`${GIT_COMMIT}(?:"(?:\\.|[^"\\])*"|'[^']*'|[^&|;"'])*`,
  'i',
);
/**
 * The rest of a commit clause. A step marker such as [PROOF: …], bold text, punctuation or a second
 * instruction ends it; "the fix and tests locally" is still one instruction.
 */
const CLAUSE = String.raw`(?:\x60[^\x60]*\x60|(?!\*\*|[.,;:](?:\s|$|\*\*)|\s+[[(—–]|\s+and\s+(?![^.,;:[]*\b(?:locally|cleanly)\b))[^\x60])*`;
const COMMIT_INSTRUCTIONS = [
  // "commit it", "Commit the fix and tests locally": the verb with its object, never "the commit".
  new RegExp(
    String.raw`(?<!\b(?:the|a|an|this|that|each|per|base|merge|marker|fix|starting|by|of|single|conventional)\s)\bcommit\s+(?:it|them|this|these|those|the|your|all|any|only|locally|cleanly|intentional|changes|fixes|work)\b${CLAUSE}`,
    'gi',
  ),
  // A bare "Commit" that opens a step, a sentence or a clause.
  /(?<=^|[.;,:]\s|\*\*|\d\.\s|\]\s|\b(?:and|then)\s)commit(?=\s*(?:\*\*|[.,;:(—–[]|$)|\s+and\s)/gim,
  new RegExp(
    String.raw`\b(?:make|create|use)\s+(?:an?|one|your|separate|atomic|local)\s+(?:(?!base\b)[\w-]+\s+){0,2}commits?(?:\(s\))?(?![\w-])${CLAUSE}`,
    'gi',
  ),
];

/** Replaces each instruction `pattern` finds; quoted text and prohibitions stay. */
function replaceInstructions(line: string, pattern: RegExp, instruction: string): string {
  return line.replace(pattern, (match: string, ...rest: unknown[]) => {
    const offset = rest.find((value) => typeof value === 'number') ?? 0;
    // Text inside a code span is not an instruction.
    if (line.slice(0, offset).split('`').length % 2 === 0) return match;
    // An aside such as "(never `git add -A`)" does not negate what follows it.
    const before = line.slice(0, offset).replace(/\([^()]*\)/g, '');
    if (isNegatedInstruction(before + line.slice(offset), before.length, match.length))
      return match;
    // A span that also runs something else keeps the rest.
    if (match.endsWith('`') && /&&(?!\s*git\s+(?:add|commit)\b)/.test(match))
      return match.replace(COMMIT_COMMAND, 'true ').replace(/ `$/, '`');
    return /^[A-Z]/.test(match)
      ? `${instruction[0]!.toUpperCase()}${instruction.slice(1)}`
      : instruction;
  });
}

function rewriteProse(source: string): string {
  let line = source
    .replace(/\bclean local commit\b/gi, 'final working tree')
    .replace(/\bto a local commit\b/gi, `and ${KEEP_UNCOMMITTED}`)
    .replace(
      /\bbring the branch up to date(?: with `[^`]+`)?/gi,
      'keep the branch on its prepared base',
    );
  line = replaceInstructions(
    line,
    new RegExp(String.raw`(?:\brun\s+)?\x60[^\x60]*${GIT_COMMIT}[^\x60]*\x60`, 'gi'),
    KEEP_UNCOMMITTED,
  );
  for (const pattern of COMMIT_INSTRUCTIONS)
    line = replaceInstructions(line, pattern, KEEP_UNCOMMITTED);
  return (
    line
      .replace(/(uncommitted) \(dirty=0\)/i, '$1')
      // "**19. Commit** — atomic commit(s) …": the explanation goes with the step it explained.
      .replace(/(uncommitted\*\*)\s+[—–-]\s[^.[]*\bcommits?\b[^.[]*\.?/i, '$1')
  );
}

/** A step that updates the branch from its remote would replace the prepared base commit. */
const MOVES_BASE = /\bgit\s+(?:merge|rebase|pull)\s+(?:--?[\w-]+\s+)*(?:origin|upstream)\b/;
const STEP = /^\s*- \[[ xX]\] /;

function dropBaseUpdates(lines: string[]): string[] {
  const kept: string[] = [];
  for (let at = 0; at < lines.length; ) {
    let end = at + 1;
    if (STEP.test(lines[at]!)) {
      let inFence = false;
      while (end < lines.length && (inFence || !/^(?:#{1,6} |\s*- \[[ xX]\] )/.test(lines[end]!))) {
        if (lines[end]!.trim().startsWith('```')) inFence = !inFence;
        end++;
      }
    }
    const block = lines.slice(at, end);
    if (end > at + 1 && block.some((line) => MOVES_BASE.test(line)))
      kept.push(
        block[0]!,
        '  Blind eval: keep the prepared base commit. Do not fetch, merge or rebase; mark this step done.',
        '',
      );
    else kept.push(...block);
    at = end;
  }
  return kept;
}

/**
 * Adapts a shared checklist to a run whose output is its working tree: no commit steps, no branch
 * updates, and diffs that include uncommitted work. Steps keep their numbers and markers, so
 * `mark N` and the frozen checks still match the template.
 */
export function adaptToUncommittedOutput(markdown: string): string {
  let inFence = false;
  let inRemovedCommand = false;
  const lines: string[] = [];
  for (const source of dropBaseUpdates(markdown.split('\n'))) {
    const line = source.replace(/(\bgit diff\b[^`\n]*?\s)([^\s`]+?)\.{2,3}HEAD\b/g, '$1$2');
    if (line.trim().startsWith('```')) {
      inFence = !inFence;
      inRemovedCommand = false;
      lines.push(line);
    } else if (!inFence) {
      lines.push(rewriteProse(line));
    } else if (inRemovedCommand) {
      inRemovedCommand = line.endsWith('\\');
    } else {
      const command = line.trim().startsWith('#') ? null : COMMIT_COMMAND.exec(line);
      if (!command) {
        lines.push(line);
        continue;
      }
      // `true` keeps the commands and operators around the commit valid.
      inRemovedCommand = command[0].endsWith('\\');
      lines.push(line.replace(command[0], 'true ').trimEnd());
    }
  }
  return lines.join('\n');
}
