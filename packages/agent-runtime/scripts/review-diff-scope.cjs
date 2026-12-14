'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { renderApprovalPolicy } = require('@farmslot/protocol/review-approval-policy.cjs');

const sensitivePaths = [
  [
    'CI/workflow',
    /(^|\/)(\.github|\.circleci|\.buildkite)(\/|$)|(^|\/)(\.gitlab-ci[^/]*|Jenkinsfile|azure-pipelines[^/]*)$/i,
  ],
  [
    'agent/editor configuration',
    /(^|\/)(AGENTS\.md|CLAUDE(?:\.[^/]*)?\.md|\.cursorrules|\.cursor|\.claude|\.agents|\.agent|\.codex|\.vscode|\.idea|\.husky|\.githooks)(\/|$)/i,
  ],
  [
    'dependency/lockfile',
    /(^|\/)(package\.json|(?:package-lock|npm-shrinkwrap)\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|Gemfile(?:\.lock)?|Podfile(?:\.lock)?|requirements[^/]*\.txt|poetry\.lock|uv\.lock|pyproject\.toml)$/i,
  ],
  [
    'build/tooling configuration',
    /(^|\/)(?:[^/]*\.config\.[^/]+|tsconfig[^/]*\.json|\.?(?:babelrc|eslintrc|prettierrc)[^/]*|\.tool-versions|Makefile|Dockerfile[^/]*|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties)$/i,
    // A baseline can match a config glob. Review its entries under the diff rule below.
    /(^|\/)\.?(?:oxlint|eslint|eslintrc|tsc|tsconfig|knip)(?:\.config)?[.-](?:suppressions|baseline)\.json$/i,
  ],
];

// Process words reviewers must keep out of published findings. Internal artifacts keep theirs.
const PUBLISHED_WORDING_RULE =
  'Published wording: do not use internal process words in published findings: "frozen", "authorization" or "authorize", "Trigger:", "the task".';

const REVIEW_DIFF_SCOPE_RULE = [
  '## Diff scope',
  '',
  "Apply this rule in every self-review, review and review-pr, including paired reviews. Compare every changed file in the whole current contribution with the scope ticket's description and acceptance criteria. Each file must serve an acceptance criterion or a test it requires.",
  "Warm reviews keep correctness checks on their saved delta, and so does the delta-scoped cold review that runs when a warm reviewer session can't continue; both still list every file of the whole current contribution for scope. An earlier approval does not put extra files in scope. Keep what the ticket explicitly allows; a previous reviewer, a passing test or a helpful change does not put a change in scope.",
  '',
  'Scope ticket: use the dispatch ticket, then the ticket the PR closes or fixes, then tickets listed as Refs, then other linked tickets. A ticket the PR marks as follow-up, related or tracking other work is never the scope ticket. State which ticket you used and where it came from.',
  '',
  "BLOCKER when the scope ticket does not cover the change and the PR title or description does not state it as the PR's purpose (a silent change):",
  ...sensitivePaths.map(([category]) => `- ${category}.`),
  '- Repository-wide formatting churn.',
  "- Behavioral or production-code changes beyond the ticket's root cause (extra features, unsolicited edits to neighboring components or callers, or speculative fixes for unrelated paths not required by the ticket's acceptance criteria).",
  '',
  'Apply these two scope exceptions only after checking the diff.',
  '- Exempt suppression baseline cleanup required by lint or type checks on touched files from build/tooling scope blockers. The diff must only remove entries or strictly decrease individual counts. Review new suppressions, increased counts or wider disables even if the total falls.',
  '- If the PR description or commit history explicitly documents a dependency upgrade to a published release, check package.json and matching lockfile changes for compatibility and correctness. This includes replacing a temporary patch. Missing ticket coverage warrants at most a minor request for a link, never a scope BLOCKER. Unrelated third-party additions and unexplained lockfile churn remain scope blockers.',
  '',
  'QUESTION, not a blocker: when the scope ticket does not cover one of these changes but the PR title or description states it as the PR\'s purpose, report a minor finding that asks "Link the ticket that covers <change>."',
  'Scope unverified: when no scope ticket was found, or several could apply and none is preferred, report a minor finding that says "Scope unverified" and asks for the ticket link. Scope unverified is never a blocker by itself; a silent sensitive change is still a blocker.',
  '',
  'A required test does not by itself put a CI job, agent configuration or dependency change in scope. Check sensitive-path candidates against the actual ticket; a path match is a review prompt, not proof that the ticket covers or waives the change.',
  'SHOULD-FIX: unrelated refactors, renames or dead-code removal outside the touched area, and new abstractions with one caller (a parameter added to an existing function is not one).',
  '',
  'The verdict or self-review report must contain a `## Diff scope` section that first names the scope ticket and where it came from, then lists one row per changed file: `File | Ticket AC or required test | Scope note or finding`. List out-of-scope changes as findings. Any scope BLOCKER requires REQUEST_CHANGES, never APPROVE. For self-review, fix the scope blocker before marking the review complete. Missing ticket scope or an unavailable file list is "Scope unverified", never a clean scope result.',
  'Write scope findings in plain language. Name the ticket key, say what it covers and which files fall outside it, for example: "<KEY> covers <what the ticket asks for>; <files> change <category>, which it does not cover."',
  PUBLISHED_WORDING_RULE,
].join('\n');

const BANNED_PUBLISHED_WORDS =
  /\bfrozen\b|\bauthori[sz](?:e[sd]?|ing|ations?)\b|\bTrigger:|\bthe task\b/gi;

/** Banned process words in text a reviewer may copy into published findings. */
function publishedWordingViolations(text) {
  return text
    .split('\n')
    .filter((line) => line !== PUBLISHED_WORDING_RULE)
    .flatMap((line) => line.match(BANNED_PUBLISHED_WORDS) ?? []);
}

function diffScopeCandidates(files) {
  return [...new Set(files)].flatMap((file) =>
    sensitivePaths
      .filter(([, pattern, exclude]) => pattern.test(file) && !exclude?.test(file))
      .map(([category]) => ({ file, category })),
  );
}

function buildDiffScopePacket(files, unavailable, approvalPolicy) {
  const unique = [...new Set(files)].sort();
  const candidates = diffScopeCandidates(unique);
  return [
    REVIEW_DIFF_SCOPE_RULE,
    '',
    renderApprovalPolicy(approvalPolicy),
    '',
    '### Whole-contribution path inventory',
    unavailable ? `Scope unverified: ${unavailable}` : JSON.stringify(unique),
    '',
    '### Sensitive-path candidates to check against the scope rules',
    unavailable ? 'Scope unverified' : JSON.stringify(candidates),
    "The path scan cannot detect changes beyond the ticket's root cause, unrelated refactors, formatting churn or single-caller abstractions. Review the diff for those as well.",
  ].join('\n');
}

function gitDiffScopeFiles(repo, base, head) {
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const commit = (ref) =>
    git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
  const baseCommit = commit(base);
  const headCommit = commit(head);
  const mergeBase = git(['merge-base', baseCommit, headCommit]).trim();
  // Disable rename detection so both the removed and added paths are reviewed.
  return git([
    'diff',
    '--no-ext-diff',
    '--no-renames',
    '--name-only',
    '-z',
    mergeBase,
    headCommit,
    '--',
  ])
    .split('\0')
    .filter(Boolean);
}

module.exports = {
  REVIEW_DIFF_SCOPE_RULE,
  publishedWordingViolations,
  diffScopeCandidates,
  buildDiffScopePacket,
  gitDiffScopeFiles,
};

if (require.main === module) {
  const [command, repo, base, head, policyJson] = process.argv.slice(2);
  if (command === 'instructions') {
    const policy = repo ? JSON.parse(readFileSync(repo, 'utf8')).approvalPolicy : undefined;
    process.stdout.write(`${REVIEW_DIFF_SCOPE_RULE}\n\n${renderApprovalPolicy(policy)}\n`);
  } else if (command === 'packet' && repo && base && head) {
    let files = [];
    let unavailable;
    try {
      files = gitDiffScopeFiles(repo, base, head);
    } catch (error) {
      // Missing source is recorded in the packet; it never becomes a clean scan.
      unavailable = error instanceof Error ? error.message.split('\n')[0] : String(error);
    }
    process.stdout.write(
      `${buildDiffScopePacket(files, unavailable, policyJson ? JSON.parse(policyJson) : undefined)}\n`,
    );
  } else
    throw new Error(
      'Usage: review-diff-scope.cjs instructions [project.json] | packet <repo> <publication-base> <head> [approval-policy-json]',
    );
}
