#!/usr/bin/env node
// Deterministic lint for backlog spec files (.backlog/specs/**). Rules only —
// heuristic judgment lives in SKILL.md. Exit 0 clean, exit 1 with one line per
// violation (`<file>:<line>: <rule>: <excerpt>`), exit 2 on usage error.

import { readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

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

/**
 * Parse the acceptance-criteria sections with the SAME rules as the gateway's
 * extractBacklogAcceptanceCriteria (services/gateway/src/backlog/spec.ts):
 * read the first exact heading outside fenced code, or every qualified one when
 * none is exact, stop at the next `#`/`##` heading or legacy backlog context boundary, skip
 * subheadings, horizontal rules and fenced code, strip a leading `-`/`*` marker, checkbox and
 * authored `AC-N` label, and keep every remaining nonblank line as its own criterion.
 * Parity matters because the filed item's parsed AC must equal what was linted.
 * Returns entries with their 1-based source line for diagnostics.
 */
export function parseAcceptanceCriteria(markdown) {
  const sections = [];
  let open = null;
  let fence = null;
  for (const [i, line] of markdown.split(/\r?\n/).entries()) {
    if (fence !== null) {
      const closed =
        line.search(/\S/) <= fence.closeIndent &&
        FENCE_CLOSE.exec(line)?.[1].startsWith(fence.marker);
      const itemEnded = line.trim() !== '' && line.search(/\S/) <= fence.itemIndent;
      if (closed || itemEnded) fence = null;
      if (closed || !itemEnded) continue;
    }
    const opening = FENCE_OPEN.exec(line);
    if (opening) {
      fence = {
        marker: opening[3],
        itemIndent: opening[2] ? opening[1].length : -1,
        closeIndent: opening[1].length + opening[2].length + 3,
      };
      continue;
    }
    if (/^#{1,2}\s+\S/.test(line) || /^Backlog (?:notes|source):/i.test(line)) {
      open = null;
      if (
        sections.length > 0 &&
        /^(?:## Backlog notes\s*$|## Backlog source: |Backlog (?:notes|source):)/i.test(line)
      )
        break;
      if (AC_HEADING.test(line) && !AC_PROSE_HEADING.test(line)) {
        open = { headingLine: i + 1, exact: EXACT_AC_HEADING.test(line), criteria: [] };
        sections.push(open);
      }
      continue;
    }
    if (!open || AC_STRUCTURE_LINE.test(line)) continue;
    const text = line
      .trimStart()
      .replace(/^[-*]\s+/, '')
      .replace(/^((?:\d+[.)]\s+)?)\[(?: |x|X)\](?![([])\s*/, '$1')
      .replace(AC_ID_LABEL, '$1$3')
      .replace(/^\d+[.)]\s*$/, '')
      .trim();
    if (text) open.criteria.push({ line: i + 1, text });
  }
  const exact = sections.find((section) => section.exact);
  const chosen = exact ? [exact] : sections;
  return {
    headingLine: chosen[0]?.headingLine ?? null,
    criteria: chosen.flatMap((section) => section.criteria),
  };
}

/**
 * A criterion must carry a concrete check: an inline-code command/test/grep/
 * file reference, or an explicit artifact:/recipe: reference. The reference
 * must have real content — empty/whitespace-only code spans, a bare
 * `artifact:`, or one followed only by punctuation prove nothing.
 */
/**
 * CommonMark-style code-span scan: an opening run of N backticks closes at the
 * NEXT run of exactly N backticks; unpaired or unequal runs form no span, so
 * malformed text such as an unbalanced closing run never counts as a reference.
 */
function* codeSpanContents(text) {
  const runs = [...text.matchAll(/`+/g)];
  let i = 0;
  while (i < runs.length) {
    const open = runs[i];
    let close = -1;
    for (let j = i + 1; j < runs.length; j += 1) {
      if (runs[j][0].length === open[0].length) {
        close = j;
        break;
      }
    }
    if (close === -1) {
      i += 1;
      continue;
    }
    yield text.slice(open.index + open[0].length, runs[close].index);
    i = close + 1;
  }
}

export function hasCheckMarker(text) {
  // A code span counts only when its content carries a word or path character —
  // punctuation-only spans like `.` prove nothing.
  for (const content of codeSpanContents(text)) {
    if (/[\w/]/.test(content)) return true;
  }
  for (const m of text.matchAll(/\b(?:artifact|recipe):\s*(\S+)/gi)) {
    if (/[\w/]/.test(m[1].replace(/`/g, ''))) return true;
  }
  return false;
}

// Conditions no worker or reviewer can verify inside one run.
const FORBIDDEN = [
  [/\bafter merge\b/i, 'after-merge condition'],
  [/\bpost-merge\b/i, 'post-merge condition'],
  [/\b\d+-day\b/i, 'multi-day duration'],
  [/\boperator enables\b/i, 'operator-enable condition'],
  [/\bmonitor(ing)?\s+(for|over)\b/i, 'open-ended monitoring'],
  [/\bsoak\b/i, 'soak-period dependence'],
];

export function lintSpecText(markdown) {
  const violations = [];
  const { headingLine, criteria } = parseAcceptanceCriteria(markdown);
  if (headingLine === null) {
    violations.push({
      line: 1,
      rule: 'missing-acceptance-criteria',
      excerpt: 'no `## Acceptance Criteria` heading',
    });
  } else if (criteria.length === 0) {
    violations.push({
      line: headingLine,
      rule: 'empty-acceptance-criteria',
      excerpt: 'no criteria lines under the heading',
    });
  }
  for (const { line, text } of criteria) {
    if (!hasCheckMarker(text)) {
      violations.push({ line, rule: 'no-check-marker', excerpt: text.slice(0, 80) });
    }
    for (const [pattern, label] of FORBIDDEN) {
      if (pattern.test(text)) violations.push({ line, rule: label, excerpt: text.slice(0, 80) });
    }
  }
  const lines = markdown.split(/\r?\n/);
  const ngIndex = lines.findIndex((line) => /^##\s+Non-goals\s*$/i.test(line));
  if (ngIndex < 0) {
    violations.push({ line: 1, rule: 'missing-non-goals', excerpt: 'no `## Non-goals` section' });
  } else {
    const body = [];
    for (let i = ngIndex + 1; i < lines.length; i += 1) {
      if (/^#{1,2}\s+\S/.test(lines[i])) break;
      if (lines[i].trim()) body.push(lines[i]);
    }
    if (body.length === 0) {
      violations.push({
        line: ngIndex + 1,
        rule: 'empty-non-goals',
        excerpt: '`## Non-goals` has no content',
      });
    }
  }
  return violations;
}

// Exact resolved-path equality: importing this module (e.g. from the test
// file) must never trigger the CLI, and an inherited env var must never
// silently disable linting.
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    // Canonicalize BOTH sides: --preserve-symlinks-main leaves import.meta.url
    // at the symlink path while argv resolves, and vice versa.
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    // argv[1] does not resolve to a real file — not this module.
    return false;
  }
})();
if (isMain) {
  const args = process.argv.slice(2);
  const printAc = args.includes('--print-ac');
  const files = args.filter((a) => a !== '--print-ac');
  if (files.length === 0) {
    console.error('usage: spec-lint.mjs [--print-ac] <spec.md> [more.md ...]');
    process.exit(2);
  }
  let failed = false;
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf-8');
    } catch (err) {
      // One unreadable file must not hide violations in the rest of the batch.
      console.error(`${file}:0: unreadable: ${err.message}`);
      failed = true;
      continue;
    }
    if (printAc) {
      for (const { text: t } of parseAcceptanceCriteria(text).criteria) console.log(t);
      continue;
    }
    const violations = lintSpecText(text);
    for (const v of violations) console.error(`${file}:${v.line}: ${v.rule}: ${v.excerpt}`);
    if (violations.length > 0) failed = true;
    else
      console.log(
        `PASS ${file}: ${parseAcceptanceCriteria(text).criteria.length} acceptance criteria`,
      );
  }
  process.exit(failed ? 1 : 0);
}
