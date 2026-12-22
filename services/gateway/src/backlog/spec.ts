// `## Acceptance Criteria`, optionally qualified (`## Integration Acceptance Criteria`).
const EXACT_AC_HEADING = /^##\s+Acceptance Criteria\s*$/i;
const AC_HEADING = /^##\s+(?:\S.*\s)?Acceptance Criteria\s*$/i;
// `## Notes on the Acceptance Criteria` talks about criteria; it does not list them.
const AC_PROSE_HEADING =
  /^##\s+(?:how|what|why|writing|where\s+to)\b|\s(?:about|an|for|from|no|not|of|on|our|the|these|this|to|with|without|to\s+write|(?:about|for|on|to)\s+writing)\s+Acceptance Criteria\s*$/i;

/**
 * The first exact section when there is one: roadmap items keep older drafts
 * with their own headings further down. Otherwise every qualified section,
 * because a spec can split its criteria across them.
 * Operator notes follow the spec in a run's context and only count when the
 * spec itself has no section. Headings inside fenced code are sample text, not structure.
 * Keep in sync with `.agents/skills/fs-backlog-spec/spec-lint.mjs`.
 */
function acceptanceCriteriaSections(lines: string[]): { start: number; end: number }[] {
  const sections: { start: number; end: number }[] = [];
  let open: { start: number; end: number } | null = null;
  let fence: string | null = null;
  for (const [i, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (!/^#{1,2}\s+\S/.test(line) && !/^Backlog (?:notes|source):/i.test(line)) continue;
    if (open) open.end = i;
    open = null;
    if (
      sections.length > 0 &&
      /^(?:## Backlog notes\s*$|## Backlog source: |Backlog (?:notes|source):)/i.test(line)
    )
      break;
    if (AC_HEADING.test(line) && !AC_PROSE_HEADING.test(line)) {
      open = { start: i, end: lines.length };
      sections.push(open);
    }
  }
  const exact = sections.find(({ start }) => EXACT_AC_HEADING.test(lines[start]));
  return exact ? [exact] : sections;
}

export function extractBacklogAcceptanceCriteria(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  return acceptanceCriteriaSections(lines)
    .flatMap(({ start, end }) => lines.slice(start + 1, end))
    .map((line) =>
      line
        .replace(/^\s*[-*]\s+/, '')
        // Specs often author ACs as markdown checkboxes; the checkbox marker is
        // syntax, not criterion text. Leaving it in re-introduces phantom
        // `[ ]` boxes wherever the AC list is rendered into task markdown.
        .replace(/^\[(?: |x|X)\]\s*/, '')
        .trim(),
    )
    .filter(Boolean);
}

/**
 * Remove the acceptance-criteria sections from a spec body. Used when the
 * ACs are extracted and rendered separately, so the same list is not duplicated
 * (once as checkboxes, once as text) in generated task markdown.
 */
export function stripBacklogAcceptanceCriteriaSection(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const sections = acceptanceCriteriaSections(lines);
  if (sections.length === 0) return markdown;
  return lines
    .filter((_, i) => !sections.some(({ start, end }) => i >= start && i < end))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
