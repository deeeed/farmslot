# ADR-083: Portable proof for external orchestrators

**Status:** Proposed (2026-12-20)
**Owner:** Farmslot maintainers
**Scope:** Proving a change before its pull request, from any Git repository and any agent session, with no Gateway, pool, slot or project registration
**Builds on:** [ADR-034](034-recipe-protocol-v1.md) (Recipe v1), [ADR-062](062-recorded-run-evidence.md) (verdicts and the local viewer), [ADR-082](082-evidence-publication-and-review-surface.md) (`EvidenceReviewBundle` and the static page)

## Context

Developers run coding agents in t3code, Claude Code, Codex and Cursor. Those tools own threads,
worktrees and pull requests. None of them gives a reviewer a per-criterion verdict that the agent
did not write itself. Farmslot does, and the parts that do it never needed a farm: the runner, the
claims ledger, the bundle and its page all work on files.

An audit in a plain repository with no Gateway found three things in the way:

1. `farmslot recipe run` required an action manifest with a schema and an example for every
   action, even for a recipe that only runs commands and checks their output.
2. `farmslot recipe bundle` required the repository name and two full SHAs by hand. An agent could
   type a commit the run never saw.
3. Nothing wrote the pull request text, so the agent restated the verdicts in its own words.

## Decision

Proof is three steps in the user's own checkout. The first two only read and write files. Nothing
listens, registers or signs in.

| Step    | Command                                                                        | Produces                                               |
| ------- | ------------------------------------------------------------------------------ | ------------------------------------------------------ |
| Prove   | `farmslot recipe run proof.recipe.json --project-root . --artifacts-dir <run>` | A Recipe v1 run folder with verdicts                   |
| Freeze  | `farmslot recipe bundle <run> --ask <text> --out <evidence>`                   | The ADR-082 static page, its blobs and `pr-proof.md`   |
| Publish | `gh pr create --body-file <evidence>/pr-proof.md`, or paste it                 | A pull request whose table comes from the bundle alone |

`farmslot recipe view <run>` serves the same run on `127.0.0.1` while the agent iterates.

Rules:

- **Core actions are built in.** With `--project-root` and no `--action-manifest`, a run uses the
  manifest for the runner's core actions. `manual` is not in it: it passes without observing
  anything, and no farm gate follows it here. UI actions still need a project manifest and adapter.
- **The run names its commit.** `bundle` takes the head from the commit the runner observed before
  the first step. It refuses when tracked files were modified then, or when the checkout no longer
  matches that commit, because such a run proves no commit. The repository comes from the checkout's
  `origin`, and the base from the merge base with origin's default branch. The check is `git status` without untracked files, so it misses a new file, a file
  marked `assume-unchanged`, and an edit a step restores. The skill tells agents to commit first. Explicit `--repo`, `--base` and `--head` still win, and an explicit
  `--head` skips these checks.
- **The page and text share one source.** Both render from the frozen `EvidenceReviewBundle`. No
  model writes a verdict. A failed run can be bundled. Its text says the
  run failed, even when every criterion was proven before the failing step.
- **No second format.** External sessions produce the same bundle as a farm run. A team that later
  installs a Gateway keeps its recipes and old pages.

## Building blocks

| Package                          | Role here                                                                                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@farmslot/skills`               | Installs the `proof-before-pr` skill into `.agents`, `.claude`, `.codex` or `.cursor`                                                                                            |
| `@farmslot/recipe-cli`           | The core manifest, the revision read, the bundle and the pull request text, all behind `farmslot recipe`                                                                         |
| `@farmslot/capture-helper@2.0.0` | Optional native window stills. A recipe `command` writes one under `$RECIPE_ARTIFACTS_DIR` and `index_artifacts` adds it to the evidence. The core flow has no native dependency |
| ADR-082 `EvidenceReviewBundle`   | The frozen, content-addressed evidence and its script-free page                                                                                                                  |

## Integration contract

An orchestrator needs to provide a Git checkout with an `origin`, a shell, and `farmslot` on `PATH`.
Farmslot promises in return:

- **Input:** one Recipe v1 file, the task text, and a run folder the caller picks. No Farmslot
  environment variable, config file or state directory.
- **Output:** `<evidence>/pr-proof.md`, `<evidence>/bundles/<hex>/{index.html,bundle.json}` and
  `<evidence>/blobs/sha256/<hex>`. Links are relative, so the folder can be zipped or hosted as is.
- **Exit codes:** `recipe run` exits 1 unless the recipe passes, and that is the gate. `recipe bundle`
  exits 0 once the evidence is written, whatever it says. `criteria[].verdict` in `bundle.json` adds
  detail but does not replace the gate: a run can prove every criterion and then fail a later step.
- **`--json`:** `bundle` returns `bundleId`, `reviewUrl` and `prMarkdown`, the path of the text.
- **No connection:** with `--out`, neither command opens one, beyond what the recipe's own steps do.
  The CLI test refuses sockets in every Node process. Git runs only local reads, though in a partial
  clone Git itself may fetch a missing object.

### t3code

Checked against `pingdotgg/t3code` at `d50e17d4c`. Farmslot needs no t3code plugin or API.

- **Skill:** install with `farmslot-skills install --layouts agents,claude`. t3code threads run the
  user's own agents, which read the repository's skill folders.
- **Checkout:** a thread can work in its own worktree. Run folders live inside it, so parallel
  threads do not share evidence. The commit recorded is that worktree's `HEAD`.
- **Pull request:** the agent runs `gh pr create --body-file`. t3code links a pull request created
  that way to the thread. Its **Git actions** button writes its own text, so paste `pr-proof.md`
  into the description when a person uses the button.
- **Boundary:** t3code owns threads, approvals and watching the pull request. Farmslot owns the
  recipe, the verdicts and the page.

### Claude Code, Codex and Cursor

| Session     | Skill layout         | Notes                                                                |
| ----------- | -------------------- | -------------------------------------------------------------------- |
| Claude Code | `claude`             | The shell tool needs permission for `farmslot`, `git` and `gh`       |
| Codex       | `agents` or `codex`  | Pushing and `gh` need network access, which its sandbox can withhold |
| Cursor      | `cursor` or `agents` | `gh` uses the account signed in on that machine                      |

## Consequences

- A recipe that works in an external session moves to a farm unchanged.
- The core flow covers commands, files, logs and images a command captures. Driving a UI through
  recipe actions still needs a project adapter.
- GitHub cannot host the page. A reviewer gets it as an attached zip or from a static host. The
  table in the pull request stands on its own without it.
- `pr-proof.md` is evidence from the author's machine, not an independent attestation. CI can run
  the same recipe when a team wants that.

## Open

1. **Distribution.** `@farmslot/cli` is private, so `farmslot` comes from a source checkout: clone,
   `yarn install`, link `packages/cli/bin/farmslot.mjs`. Nothing is started. Publishing a `farmslot`
   package to npm would replace that. The retired `farmslot-recipe` executable stays retired
   ([project recipe contract](../reference/project-recipe-contract.md)).
2. **A still under its criterion.** Resolved: an `index_artifacts` node may list claims in
   `proves`. It proves nothing itself. The runner files what it indexes under those claims as
   evidence, so the page shows the still under its criterion. Planning refuses the node unless each
   claim it names, or one of that claim's child claims, has a node with an observation-bound
   expectation. Claim derivation never counts the attachment as a required proof.

## Canary

`yarn e2e:proof-standalone` makes a Git repository outside the Farmslot checkout, as a t3code
thread's worktree holds it, and follows the `proof-before-pr` skill with the commands its
`SKILL.md` prints. No process may open a connection, and no farm state may appear. It freezes the
run with `--evidence off`, `stills` and `clips`, checks that each `bundle.json` and blob is named by
the sha256 of its bytes, and reads each page from disk in headless Chrome with JavaScript off. Mode
`off` writes `pr-proof.md` alone. `pr-proof.md` and hosted publication share one renderer,
`renderEvidencePrSummary`.

## Alternatives considered

- **A t3code plugin or MCP server.** It would tie proof to one orchestrator and add a process. A
  shell command works in all four.
- **A single `proof` command.** It would hide the failing run behind a bundle step, and agents
  iterate on the run many times before they freeze it.
- **Require a Gateway for verdicts.** It is the cost that keeps these users away, and it adds
  nothing to a local verdict.
