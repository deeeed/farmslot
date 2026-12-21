---
name: operator-learn
description: Turn a live incident, failure, or operator correction into the smallest durable fix, preferring code guards over prose rules across any runner
compatibility: Claude, Codex, Gemini, Cursor, Pi, and Markdown skill runners with shell access
metadata:
  package: '@farmslot/skills'
  outputs: triage decision, code guard or targeted rule diff, receipt reference
allowed-tools: Read Write Edit Bash(git:*) Bash(farmslot:*)
---

# Operator Learn

Turn one real incident or operator correction into the smallest durable fix. Default to code, tests, and preflight guards. Write a prose rule only when a deterministic guard is impossible.

## Use when

- An operator corrects the agent after a real mistake or wasted loop.
- A live run, CLI command, deploy, or CI check failed in a way that can recur.
- You need to decide whether a lesson belongs in code, a preflight check, repo docs, a skill, or an external personal config.

Skip when:

- Five or more completed runs have pending `type: "retrospective"` decisions. Use `retro-bulk` instead.
- The failure was a one-off typo or transient outage with no recurrence path.

## Step 1: Capture the receipt, read-only

Pin the concrete incident before proposing any change:

1. Record the failure symptom and exact receipt: failing command and exit code, `runId`, commit SHA, PR number, or error output. Redact tokens, keys, passwords, and other secrets before quoting or storing any receipt.
2. State the root cause in one sentence. Separate the trigger from the underlying defect.
3. Check whether an existing test, linter, `AGENTS.md` rule, or skill already covers it. If a prose rule already exists and failed to stop the mistake, promote it into code instead of writing louder prose.

## Step 2: Walk the promotion ladder

Stop at the highest rung that prevents recurrence. To skip a rung, state in one line why it cannot work.

1. **Rung 0, no change.** One-off mistake or unverified claim. Close with no edits.
2. **Rung 1, runtime fix and behavioral proof.** Fix the code, protocol, or script and add a fast real-runtime or deterministic regression test that fails when reverted.
3. **Rung 2, static or preflight guard.** Add or fix a lint rule, schema check, CI parity check, or preflight script.
4. **Rung 3, shared prose rule or skill checklist.** Only when Rung 1 and Rung 2 cannot guard it. Limit the edit to 1 to 3 concrete lines in the single owning file, cite the incident receipt, and state when the line can be deleted.
5. **Rung 4, operator-local config.** Host topology, credential-helper usage (never raw secrets), model choices, or personal style. Do not commit this into a shared repository.

## Step 3: Route to one canonical owner

Pick exactly one destination. Never mirror the same lesson across multiple files.

| Lesson type                                                  | Canonical destination                                                                                                |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Product, CLI, gateway, or script bug                         | Code fix PR or backlog spec with regression test                                                                     |
| Missing check or false-positive check                        | Repo quality, lint, or preflight suite                                                                               |
| Repo-wide engineering invariant uncheckable in code          | `<repo>/AGENTS.md` (and `CLAUDE.md` symlink if used)                                                                 |
| Workflow step or checklist gap                               | Owning `SKILL.md` or `projects/<name>/templates/worker/` template                                                    |
| Domain antipattern across runs                               | Project `vars.knowledge_destination` or curated `LEARNINGS.md`                                                       |
| Personal machine, credential helpers, quotas, or preferences | Operator's external global rules file outside the repo (keep raw secrets in a secret manager, store references only) |

## Step 4: Confirm, apply, and prune

1. Present the triage summary to the operator before editing any persistent rule or skill file: receipt, chosen rung, why higher rungs do not apply, exact destination, and exact diff or issue draft.
2. Run a deletion check: if this change adds a Rung 1 or Rung 2 guard, name any older prose rule in `AGENTS.md` or a skill that can now be removed.
3. Wait for explicit operator approval before modifying `AGENTS.md`, skills, templates, or external global rules, or before publishing an external issue or backlog spec.
4. If the lesson routes to Rung 1 or Rung 2 and the operator asked only to capture it, return a concise issue or backlog-spec draft with the redacted receipt instead of writing a stopgap rule; publish it only after explicit operator approval.

## Hard rules

- Never write to runner-private memory stores as the primary record of a shared engineering lesson.
- Never silently edit `AGENTS.md`, `LEARNINGS.md`, skills, or templates without operator approval.
- Never add a prose workaround for a broken linter, false-positive test guard, or crashing script without tracking the underlying code fix and marking the prose for removal.
- Never append raw logs or unverified claims to a learnings file.
- Never store plaintext secrets or credentials in repo docs, rules files, learnings, or incident receipts — keep secrets in a secret manager, reference them by helper or variable name only, and redact receipts first.
- Never leak personal paths, credentials, hostnames, or subscription rules into shared repos or `@farmslot/skills`.

## Output

Return:

1. Receipt: `runId`, commit SHA, PR, or command output.
2. Chosen rung from 0 to 4, plus a one-line justification if Rung 1 or Rung 2 was skipped.
3. Single canonical destination and exact diff, or the filed spec or issue reference.
4. Any obsolete prose rules removed or flagged for deletion.
