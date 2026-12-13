# Review curation and saved results

**Status:** Accepted under [ADR-062 review curation decision](../adr/062-recorded-run-evidence.md#shared-review-curation-and-saved-results).
**Implementation:** Finding curation and reviewed-line inspection merged in [#963](https://github.com/deeeed/farmslot/pull/963); the saved-result reader merged in [#985](https://github.com/deeeed/farmslot/pull/985).

This delivered contract is separate from the Proposed completed-evidence/storage
work in [#967](https://github.com/deeeed/farmslot/pull/967). It does not accept or
implement that proposal.

## Approval policy

**Status:** Accepted under ADR-058 Amendment 3. Applies to review-pr and paired reviews.

Project `approvalPolicy`, also supported in the existing source runtime settings, overrides the shared defaults: `maxNits: 3`, `minorVerdict: "COMMENT"`, `majorVerdict: "REQUEST_CHANGES"`. `maxNits` MUST be a nonnegative integer; verdict overrides accept APPROVE, COMMENT or REQUEST_CHANGES. Invalid configuration MUST fail closed. The gateway MUST resolve current configuration when producing instructions, accepting results and refreshing a gate; no restart is required.

With defaults, zero blockers, majors or minors and at most three nits permits APPROVE. Any minor or four nits requires COMMENT with concrete asks. A blocker or major requires REQUEST_CHANGES. Blockers always require REQUEST_CHANGES; otherwise the strictest applicable configured verdict wins.

A minor is a real defect or gap: a wrong value, changed behavior without a test, a false PR-description claim or duplication of an existing helper. A nit changes only style or wording, with no behavior impact. Size alone MUST NOT be a finding. Unrelated concerns mixed in a PR are a minor with an ask to split.

`artifacts/review-result.json` MUST record every primary-review finding, including body-only notes with no line or no file, with its recommendation; paired results use their scoped result path. New findings MUST carry severity; legacy findings without it are treated as major. The shared resolver MUST generate reviewer instructions and validate the typed recommendation from the same findings and policy. An inconsistent result MUST NOT reach publication. Refresh MUST recompute the recommendation from revised findings; an invalid refresh MUST invalidate the old approval.

Before a review reaches or refreshes its gate, every inline comment MUST resolve to an added or context line on the RIGHT side of the PR diff at the exact reviewed head. Use the existing diff-line resolver. Deleted lines, unchanged files, lines outside hunks and unavailable source MUST be refused. Out-of-diff findings stay in the review body and authoritative findings, without an invented inline location.

## Skill-backed review rounds

Under [ADR-058 Amendment 4](../adr/058-static-review-and-farm-owned-qa.md#amendment-4-one-checklist-for-skill-backed-reviews-2026-11-26),
a `review-pr` run in the configured installable skill's domain MUST use that skill's round. The gateway MUST install the frozen skill with its repository's `tools/install` and start it in the checkout with `review-task.mjs start <base>..<head> --pr <n>`. A fresh review chain starts cold. The checkout is read-only during review, with `temp/tasks` linked to the workspace's writable round directory.

The skill's harness executable must be on the execution node's PATH. The existing provider CLI health check verifies the configured version on the node and its shells. Other review domains admit their configured static support without the installable skill.

- `task.progress` and the harness watcher read the round's single `CHECKLIST.md` and marks.
- Completion MUST require the recorded round's successful signal, a finished `review.json` matching the recorded head and revision, and the same verdict and head in `artifacts/review.md`.
- The review result uses the report's verdict and Markdown, `artifacts/line-comments.json`, and round number, mode and changed files if present. The gateway retains the skill ledger and learnings with the report. Learning curation reads PASS and FINDING rows by their ledger headings.
- The skill's `finish` checks checklist marks and ledger completeness and supplies the verdict. The static review approval-policy calculation, `review-result.json` and coverage index apply to the static template path.
- Retained reviews reuse the skill's earlier round through its own warm/cold decision and diff inputs. The gateway keeps its admission, budgets and session continuity.

## Publication view

An `engine_review_posting` decision with a review payload exposes all inline
findings, their selection and the saved recommendation. Initial selection is
all findings. An explicit empty `includedIndices` means no inline comments.
Changing selection changes the publication request, not the saved report.
The view explains that the full report remains unchanged. Existing recommendation
and attachment choices are preserved; unavailable evidence controls are omitted.

A fresh explicit Post clears the previous publication error after the report and
account checks pass. It retains the publication receipt and duplicate protection.
Replaying a resolved decision retains the error and does not request another retry.

Inspection labels the reviewed SHA and finding location. Source reads use
`git.show` with that SHA and path, scoped to the review run or existing slot.
The existing native diff/code viewer shows numbered context and the target line.
A missing SHA, unavailable object/file or out-of-range line has an explicit
unavailable state with retry where applicable. Never label mutable workspace
content as reviewed source. Another finding/review/connection invalidates pending
source reads. Loading and errors keep the finding and its selection visible.

Reviewed Git reads MUST drain their output before returning. A source file MUST
not be truncated to the transport pipe buffer, and an unavailable finding line
MUST NOT be clamped to the final source line. The viewer labels the reviewed SHA.

Inspection links retain `commentFile`, `commentLine`, `comment` and `commentHead`.
`comment` is a content-derived finding identity, independent of list order.
Opening a link restores the file, real line and selected finding after the review
and source load. A changed review revision or missing finding is explicit and
never selects a different finding by index. File-tab navigation clears finding
selection. These parameters inspect saved data and never post or curate findings.

The portable fingerprint identifies the reviewed base/head, diff hash and
untracked path/blob/mode identities, original
report, original recommendation and ordered findings. It excludes transient
fetch URLs and capture timestamps. New client Post requests use the shared
builder and carry `selectionData.reviewFingerprint`, `includedIndices` and
existing recommendation/evidence fields. The fingerprint is captured with the curation payload. Gateway validates it
before any restore and again at the final consumption point after awaited
checks; mismatch returns a review-changed error and leaves the gate unresolved. Missing fingerprint preserves legacy
request behavior. A new payload resets native selection and source inspection;
confirmation cannot send an earlier payload's curation for a replacement.
Both clients invalidate an armed confirmation when that fingerprint changes.
Desktop preserves its current identity-based refresh inclusions and evidence
overrides; native resets selection. Curated native Post must use the run resolver
with explicit selection; no fallback to selection-free global decision resolution.

After asynchronous refresh reads, re-read the pending decision. Refuse a
resolved/replaced id or a changed starting fingerprint, before updating its
payload or retained result. This applies to both workspace and slot refresh.

While a refresh is pending, or its latest result is an error, both clients MUST
keep Post disabled. A failed readback keeps the displayed review and an explicit
Refresh review action. Starting refresh invalidates an armed Post confirmation.

Every publication path captures finding list, report, recommendation and reviewed
source from the accepted decision synchronously when the gate await returns.
These fingerprinted fields are immutable; later quality/upload metadata is not
part of that claim. Workspace and slot publication must not
use an earlier closure copy. The slot formal poster consumes a gateway-owned
`--review-input-file` instead of a subsequently edited worker report. Its formal finding section uses only the selected findings, while the original
review report text remains unchanged. Preserve existing selected off-diff report
appendices and evidence overrides.

## Saved view

The saved-result reader renders `reviewResultForRun(run)` after the publication gate
closes, including saved-but-unpublished and automatically finished reviews.
Display raw saved verdict, full reviewed SHA and the complete report through the
existing document viewer. Use the retained result first, then the latest
historical review payload. Load full run detail before declaring trimmed or
missing data absent. Explain missing historical fields. Render publication
status and requested publication recommendation/selected count independently; reading does not publish, resolve or modify anything. A receipt event is
confirmed only when present; requested indices do not prove a provider accepted
each finding. Do not manufacture slot publication receipts or counts.
Use the same native review renderer in read-only mode, without selection or
posting controls. Reopen/reconnect reloads current authorized run detail and
rejects stale responses from another connection or run.

## Public surface

`@farmslot/review-dispatch` exports `reviewGateRefreshBlocksPost` for Command
Center's review workspace and Companion's publication controller. This additive
view-model helper requires a minor package release; it adds no RPC or storage.

`@farmslot/protocol/review-approval-policy.cjs` provides `resolveApprovalPolicy`, `reviewRecommendation`, `assertReviewRecommendation`, `renderApprovalPolicy`, `renderReviewResultInstructions`, `isReviewSeverity`, `normalizeReviewSeverity`, `DEFAULT_APPROVAL_POLICY` and `ReviewApprovalPolicyError`, with typed declarations. This is an additive stable SDK export requiring a minor package release. Gateway result validation and review instructions consume it; harnesses inherit the policy. The shared `review-diff-scope.cjs instructions [project.json]` command also renders project overrides for ad hoc paired reviews; orchestration project entries may supply the same block to the packet renderer. No new gateway command or harness extension is required.

`@farmslot/protocol` exports `savedReviewView` beside `reviewResultForRun` for the
native saved-result reader. Both read existing Run fields and add no storage or RPC.
It owns pure finding/curation models and optional fingerprint
validation for the two clients and gateway. Existing request/response methods,
review result persistence and review-dispatch controls remain the consumers.
Shared comment identity/grouping, recommendation normalization and serialization
belong to the same protocol projection, used by both clients. The existing
`reviewCommentLocation`, `reviewCommentIndex`, `parseReviewCommentLocation` and
`writeReviewCommentLocation` exports own inspection-link selection for Command
Center and future Companion link restoration. Existing `VIEW_QUERY_PARAMETERS`
admits those inspection parameters without accepting credentials or operations.
The existing
ADR-063 dispatch picker remains the owner of review-request choices. The saved
reader retains results after Post, Dismiss or automatic finish.
No new public command, flag, harness extension or result-store version. The
internal post-review snapshot flag is owned by the gateway slot publisher.

## Acceptance

Native proof consumes the Expo adapter's existing selected-device recording
target and Android recorder. Explicit recording target overrides retain precedence.

1. Phone inspection shows the finding beside source from its reviewed SHA even
   when the current checkout differs. Missing source is explicit.
2. Select/deselect and select-none produce exact indices; confirmation sends
   those indices through the production resolver. The outgoing inline payload
   contains only selected findings and preserves the reviewed head on both
   workspace and slot publication. Refresh/reorder proof checks actual outgoing
   finding body, path and line, not merely saved indices. Also assert formal report
   text/recommendation and formal finding selection when worker artifacts change
   after acceptance. A refresh in flight during resolve must preserve the
   accepted persisted payload/selection and outgoing result.
3. Payload replacement and reconnect cannot apply stale curation or source;
   mismatched fingerprints leave the gate pending.
4. Original report/result remain unchanged by curation or posting.
5. Saved published, unpublished and auto-finished reviews remain readable after
   gate closure, with exact verdict/SHA/report and no write action from reading.
6. Unit checks cover shared projections, empty selection, freshness and legacy
   data. Each PR has a connected recipe on the operator's phone platform proving RPC/store effects and HUD
   stills with intents shorter than 80 characters. Browser proof validates any
   changed desktop rendering. Proof uses no external review posting.

Private gateway acceptance MUST exercise the production resolver and verify
persisted selection plus outgoing payload on both workspace and slot paths,
using an isolated provider sink with stubbed reads and writes, without GitHub
mutations. Assert the report/recommendation, finding reorder and refresh in flight
during resolution without altering accepted data.

## Boundaries

Review generation, WARM/COLD dispatch policy, reruns, report rewriting,
publication account policy, gate approvals, evidence-engine changes and HTML
report rendering remain outside this contract. Reuse the existing native review
component/controller, diff/code viewer and document viewer, without another
viewer, picker or report component.
