# Static review workspaces

Configure and launch slot-free PR reviews under [ADR-058](../adr/058-static-review-and-farm-owned-qa.md), with the [WARM/COLD contract](../reference/review-modes-warm-cold.md) from ADR-063. Runtime validation uses the separate [farm QA flow](farm-qa.md).

## Configure the farm

Set each review machine's capacity in its pool configuration:

```json
"review_workspaces": { "max_concurrent": 3 }
```

A project pool without `review_workspaces` gets a host-memory default: 1 review up to 32 GB, otherwise 2 (unknown remote memory counts as 1). `"max_concurrent": 0` disables reviews on that machine. A pool that states its capacity takes precedence over unconfigured pools on the same machine. Setting `0` refuses new reviews only; reviews already admitted keep their task reads and terminal. Command Center pickers list host-default machines as `host default` and hide disabled ones.

The machine must belong to the project, and the authenticated requester must own its native execution node. Select a runner with managed worker and read-only workspace capabilities. A machine can provide review capacity with no device slots.

Pi, OpenCode, Cursor, Claude and Grok use the macOS host sandbox for slotless reviews; Codex enforces the same source/task boundary through its native filesystem policy. Runner profile and session directories stay writable. Pi excludes project-local startup files with `--no-approve`; OpenCode disables project configuration and grants external-directory access to declared source, frozen inputs and task outputs. Unspecified external directories default to denied for static review; explicit account path rules remain in force. Ordinary sessions retain their account policy. Grok requires native transport because its terminal trust prompt cannot be bypassed safely.

Select the project template and frozen skill sources in `project.json`:

```json
{
  "static_review": {
    "template_id": "review-pr/team-static",
    "support": {
      "skills": [
        {
          "name": "team-review",
          "root": { "env": "TEAM_REVIEW_SKILL_ROOT" },
          "entry": "SKILL.md"
        }
      ]
    }
  },
  "workflow_defaults": {
    "review-pr": {
      "execution": {
        "workspacePolicy": {
          "kind": "pool",
          "allowedMachines": ["review-host", "review-other"]
        },
        "transport": "native",
        "models": [
          { "runner": "<native-runner>", "model": "<model>", "effort": "high", "mode": "cold" }
        ]
      },
      "review": {
        "mode": "cold"
      }
    }
  }
}
```

Replace the runner/model placeholders with a supported choice. Both listed machines need their own configured capacity. The template ID must exist in the project's execution-template catalog or its `templates/worker` directory. Template instructions invoke the configured skill and satisfy the gateway task's artifact contract. Workflow instructions remain in the skill.

`CHECKLIST.md` owns skill activation and child-checklist execution. The gateway's `TASK.md` adds frozen input references, the enforced result shape and completion command, and the shared diff-scope rule once. An installed support skill or harness does not by itself instruct the reviewer to invoke it.

Support may also declare libraries, an installed Node runtime and environment bindings. Environment values may use `{{support}}` and `{{<key>_repo}}` for each `reference_repos` key; the gateway resolves a reference beside a project slot on the review machine, records its HEAD and dirty state once per review, mounts it read-only and binds `''` when it is not cloned there. These are frozen files, not installation commands. Reports retain the reviewed commits, template digest and support provenance. Changes to the original support source do not retarget an admitted review.

PR requests inherit complete policies in this order: request, rule, repository, team, farm. Explicit machine, runner, model and effort choices must remain within the selected policy. A supplied template ID must match `static_review.template_id`.

## Launch reviews

In Command Center, open **PRs → Review / QA → Request review / QA**, enter a PR URL, and choose **Review**. A unique matching team is selected automatically. Advanced options expose execution overrides. Enable **Start when the configured resources are available** to queue execution automatically.

From a checkout, use the local CLI in `apps/command-center`:

```bash
yarn farmslot dispatch preview --project example --flow-type review-pr --ticket example/app#42
yarn farmslot run create --project example --flow-type review-pr --ticket example/app#42
yarn farmslot run create --project example --flow-type review-pr --ticket example/app#42 --review-machine review-other --effort high
```

Static requests default to autonomous dispatch and COLD review mode. Preview shows capacity without starting a reviewer. Direct RPC creation refuses a full host; `farmslot run create` then queues the review instead. Queued requests retain their permitted alternatives and wait, and start when a review releases its slot, including when the earlier reviewer becomes idle at its posting decision. PR automation rules use the same admission and ownership checks. COLD starts a fresh reviewer session and reviews the whole PR diff. WARM resumes the identified repository/PR + reviewId session and reviews the delta from its last reviewed head. Missing or ambiguous WARM provenance is refused. The shared picker shows runner, model, effort and mode; retained lineage is request context.

Finished reviews retain their worktree, task artifacts and conversation for the configured `retentionDays`, seven days by default. An idle retained review does not consume concurrent admission capacity, including while its posting decision remains open. Active work and unfinished reviews with unconfirmed cleanup still reserve capacity. Follow-up commands and terminal Enter/newline input reserve capacity before delivery. Draft keys remain raw. A raw submission releases its reservation only after a newer completed turn in that exact conversation; uncertain observations keep it. Existing periodic expiry cleanup and WARM lineage checks apply. No static worker builds, installs dependencies, runs the app or publishes a verdict. This stage retains results in Farmslot; publication policy is a separate capability.

Explicit `run archive` of a terminal review first confirms its owned execution has stopped and releases its source checkout. Task artifacts and conversation files are not purged by this checkout cleanup. Unconfirmed worker stop or checkout ownership refuses archive and leaves the run available for retry. Automatic retention defaults and expiry cleanup are unchanged.

A setup failure before any reviewer launch releases the allocated checkout immediately. The failed run and its error remain recorded and can be archived normally. Existing maintenance also releases an older unstarted failure that was stamped retained.

Workers write only `verdict`, `recommendation` and `issues` in `review-result.json`. Each finding description contains the full problem, evidence and concrete ask. The gateway fills the retained result's schema version, run/workspace/source identities, accepted attempt and report digest from its own frozen task and validated signal. Worker-supplied identity fields are ignored. The gateway derives inline comments from the findings and frozen RIGHT-side diff; findings without an inline location remain in the review body. Workers do not author `line-comments.json`. Retained tasks may still contain an older sidecar, which is ignored as input and replaced in the gateway's artifact view by the derived comments.

Output-contract failures retain the workspace and original reviewer for repair. The gateway allows one correction for invalid structured output or report headers and reports the expected fields. A failed correction remains visible and recoverable. Replay `monitor` to validate the current saved artifacts without starting a reviewer or sending a prompt. Replay `dispatch` to continue the recorded reviewer session with the operator's recovery note; it does not allocate another workspace or review round, and refuses a changed runner/model or missing conversation identity. Explicit cancel stops the retained reviewer and releases its machine capacity. Source, owner, attempt and generation checks still apply.

## Existing runtime reviews

Unstarted `review-pr` requests with `reviewValidationDepth: full-live` normalize to QA using the configured farm profile. Their slot constraints and original settings remain recorded. Missing profiles or ambiguous legacy tier/recipe settings require configuration. New callers should send `flowType: qa` and a profile. New review sequences in dispatch, backlog, queue and ready-gate `reviewSequence` / `reviewRequest.sequence` must be static; a `full-live` loop is refused with `REVIEW_QA_NEEDS_CONFIGURATION`. A queued legacy loop waits with a `Review/QA migration:` reason until the operator requeues it static or runs QA. Started and completed reviews keep their recorded depth.

Already-running work and historical results retain their original contract. Migration does not relabel an old verdict as newly verified QA.

An unstarted static request pinned to a slot requires explicit workspace configuration. The gateway does not interpret a slot pin as permission to use its host. Existing historical records keep their original execution identity.

## PR review publication

PR-intake requests can set `review.publishReview` to true or false. Omission inherits
request/rule, repository, team and farm policy, in that order; the built-in default
keeps results in Farmslot. Publication inherits independently of review mode.
Projects opt in through `workflow_defaults["review-pr"].review.publishReview`.
QA cannot enable static-review publication.

Admission freezes the publication choice, policy source, team and GitHub account.
Completed workspace reviews publish through the gateway after current owner, account,
project policy and PR-head checks. Workers retain read-only workspace permissions and artifact-only completion. Publication is a separate, explicitly requested gateway action after completion.
The body and inline findings are submitted together against the reviewed commit.
A self-authored PR receives a comment event because GitHub forbids self-approval.

The run retains the provider receipt and any publication error, including after
archival. Errors do not erase completed review results or start an endless retry loop.
An authenticated owner can retry a requested publication through
`prReview.publish` with `{ "runId": "..." }`. A lost response is reconciled by the
owned publication marker. If the outcome cannot be established, Farmslot reports
uncertainty and does not post again.

An explicit retry can also register a unique manual review without an engine marker,
after checking its account, frozen head, exact gated body and every inline finding.
This adoption records the receipt without posting or changing GitHub's Viewed state.
A matching manual post blocks automatic posting until explicit reconciliation.

After confirmed publication, the gateway marks the complete reviewed PR diff as
Viewed using the same GitHub credential. `receipt.viewedFiles` records the reviewed
head, account, file paths, confirmed marks, outcome and any failure. Slot posting
records the same diagnostic on its accepted gate payload. Marking is best-effort
and limited to eight seconds; it never changes a successful publication into a
failure. Slot posting freezes its existing default credential when available,
with a five-second limit; failure skips marking and preserves normal posting.

The gateway checks the reviewed head and holds the PR base stable throughout
marking, including between batches. GitHub provides no expected-commit argument for `markFileAsViewed`, so
observed races are recorded rather than presented as complete. Viewed flags are
display hints, not review evidence. Retrying an already published review or
requesting a re-review does not reapply or clear earlier marks; GitHub invalidates
changed files when new commits arrive.

Command Center exposes inheritance and explicit publication choices in PR requests and
policy editors. Run detail shows the account, policy source, receipt link and retry errors.
Direct `run create` also captures publication policy while returning the normal Run result:

```bash
yarn farmslot run create --project example --flow-type review-pr --ticket example/app#42 --publish-review --review-team <team-id>
yarn farmslot run create --project example --flow-type review-pr --ticket example/app#42 --no-publish-review
```

`--no-publish-review` keeps the result in Farmslot only: the run finishes without the publication
gate and releases its review slot. `--team` aliases `--review-team`. A unique owned team mapped to the project/repository
is inferred. Ambiguous configured publication policies require an explicit team;
opt-out needs no account. Omitted publication flags inherit policy. The gateway freezes
the selection, rejects client-forged authority and revalidates it before publication.

A portable farm may use `workspacePolicy: { kind: "pool" }`. Admission binds it to the configured pool registry; an empty registry refuses. Explicit and model machine lists still narrow that registry. Pool files use stable filename order, and an explicit list keeps its declared order.

The CLI accepts lineage context separately from reviewer selection. Use `--review-mode warm --review-context '{"reviewLineages":[{"repository":"example/app","prNumber":42,"reviewId":"<retained-review-id>"}]}'` for a known primary review lineage. `--review-sequence` accepts ordered `{runner, model, effort, mode}` rows; `--review-sequence-context` carries the matching lineage rows. The gateway validates the session and reviewed head before launch. These provenance arguments do not add picker dimensions.
