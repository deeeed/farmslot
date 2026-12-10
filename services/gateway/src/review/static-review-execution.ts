/** Shared visual-evidence scoping rule for base code-review prompts. */
export const REVIEW_EVIDENCE_MANIFEST_SCOPE_RULE =
  "When inspecting visual/screenshot evidence, read only the selected run's artifacts referenced by the active evidence manifest — do not open screenshots from superseded or retained historical runs unless explicitly investigating a regression across runs.";

/** Shared by slot reviewers and slot-free static workspaces. */
export const STATIC_REVIEW_EXECUTION_RULE =
  'Static-code review reads the diff, source, recorded evidence, CI results and CI receipts only. ' +
  'Tests and code validation belong to CI. Do not run tests, builds, recipes, installs, probes or ad hoc validation scripts. ' +
  'Do not change source or dependency state. Write only the required review artifacts and checklist progress. ' +
  'Read recorded deterministic-check receipts and their logs; do not execute their commands or mark their worker steps. ' +
  'A claim without recorded evidence is a finding or must be marked unverified. Never present inspection as execution. ' +
  REVIEW_EVIDENCE_MANIFEST_SCOPE_RULE;
