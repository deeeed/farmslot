// `## Acceptance Criteria`, optionally qualified (`## Integration Acceptance Criteria`).
const EXACT_AC_HEADING = /^##\s+Acceptance Criteria\s*$/i;
const AC_HEADING = /^##\s+(?:\S.*\s)?Acceptance Criteria\s*$/i;
// `## Notes on the Acceptance Criteria` talks about criteria; it does not list them.
const AC_PROSE_HEADING =
  /^##\s+(?:how|what|why|writing|where\s+to)\b|\s(?:about|an|for|from|no|not|of|on|our|the|these|this|to|with|without|to\s+write|(?:about|for|on|to)\s+writing)\s+Acceptance Criteria\s*$/i;

// A fence can open on a list item's own line ("- ```sh"); its closing line never has a marker.
// Such a fence also ends with its item, at the next line not indented past the item's marker.
// A closing line sits at most 3 spaces past the fence; a deeper one is code.
const FENCE_OPEN = /^(\s*)((?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)*)(`{3,}(?!.*`)|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
// `### Library` groups criteria and `---` or `- - -` separates them; neither is a criterion.
// A heading stays one when it is indented or sits on a list item's line (`- ### Library`).
const AC_STRUCTURE_LINE =
  /^(?:\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?#{2,6}\s+.*| {0,3}([-*_])\s*(?:\1\s*){2,})$/;
// An authored `AC-1:`, `AC1:`, `AC-1.`, `AC-1)`, `AC-1 -` or bold `**AC-1:**` label. Criteria are
// numbered by position, so keeping it renders `AC-2 AC-1: …`. A separator is required: `AC-1 and
// AC-2 agree` is prose. A list number before the label and bold that continues past it are kept.
const AC_ID_LABEL =
  /^((?:\d+[.)]\s+)?)(?:(\*\*|__)AC-?\d+(?:(?::|[.)]|\s+[-–—])\s*\2|\2(?::|(?:[.)]|\s+[-–—])(?=\s|$)))|(\*\*|__)?AC-?\d+(?::|(?:[.)]|\s+[-–—])(?=\s|$)))\s*/i;

/** A criterion without its authored `AC-N` label. */
export function stripCriterionLabel(criterion: string): string {
  return criterion.replace(AC_ID_LABEL, '$1$3');
}

/** Which lines are fenced code, fence lines included, also when a list item's own line opens it. */
export function codeLines(lines: string[]): boolean[] {
  let fence: { marker: string; itemIndent: number; closeIndent: number } | null = null;
  return lines.map((line) => {
    if (fence !== null) {
      const closed =
        line.search(/\S/) <= fence.closeIndent &&
        FENCE_CLOSE.exec(line)?.[1].startsWith(fence.marker);
      const itemEnded = line.trim() !== '' && line.search(/\S/) <= fence.itemIndent;
      if (closed || itemEnded) fence = null;
      if (closed || !itemEnded) return true;
    }
    const opening = FENCE_OPEN.exec(line);
    if (!opening) return false;
    fence = {
      marker: opening[3],
      itemIndent: opening[2] ? opening[1].length : -1,
      closeIndent: opening[1].length + opening[2].length + 3,
    };
    return true;
  });
}

interface AcceptanceCriteriaSection {
  start: number;
  end: number;
  body: string[];
}

/**
 * The first exact section when there is one: roadmap items keep older drafts
 * with their own headings further down. Otherwise every qualified section,
 * because a spec can split its criteria across them.
 * Operator notes follow the spec in a run's context and only count when the
 * spec itself has no section. Fenced code is sample text: its headings are not structure and its
 * lines are left out of `body`.
 * Keep in sync with `.agents/skills/fs-backlog-spec/spec-lint.mjs`.
 */
function acceptanceCriteriaSections(lines: string[]): AcceptanceCriteriaSection[] {
  const sections: AcceptanceCriteriaSection[] = [];
  let open: AcceptanceCriteriaSection | null = null;
  const code = codeLines(lines);
  for (const [i, line] of lines.entries()) {
    if (code[i]) continue;
    if (!/^#{1,2}\s+\S/.test(line) && !/^Backlog (?:notes|source):/i.test(line)) {
      open?.body.push(line);
      continue;
    }
    if (open) open.end = i;
    open = null;
    if (
      sections.length > 0 &&
      /^(?:## Backlog notes\s*$|## Backlog source: |Backlog (?:notes|source):)/i.test(line)
    )
      break;
    if (AC_HEADING.test(line) && !AC_PROSE_HEADING.test(line)) {
      open = { start: i, end: lines.length, body: [] };
      sections.push(open);
    }
  }
  const exact = sections.find(({ start }) => EXACT_AC_HEADING.test(lines[start]));
  return exact ? [exact] : sections;
}

export function extractBacklogAcceptanceCriteria(markdown: string): string[] {
  return acceptanceCriteriaSections(markdown.split(/\r?\n/))
    .flatMap(({ body }) => body)
    .filter((line) => !AC_STRUCTURE_LINE.test(line))
    .map((line) =>
      stripCriterionLabel(
        line
          .trimStart()
          .replace(/^[-*]\s+/, '')
          // Specs often author ACs as markdown checkboxes; the checkbox marker is
          // syntax, not criterion text. Leaving it in re-introduces phantom
          // `[ ]` boxes wherever the AC list is rendered into task markdown.
          // `[x](url)` is a link, not a checkbox.
          .replace(/^((?:\d+[.)]\s+)?)\[(?: |x|X)\](?![([])\s*/, '$1'),
      )
        // A list number with nothing after it is an empty item.
        .replace(/^\d+[.)]\s*$/, '')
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
