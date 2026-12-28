# Farmslot release process

Manual release cuts for operator-facing surfaces. Continuous merges still deploy hosted Command Center, but **version bumps and What's New notes** happen only when an operator runs the release tooling.

## Daily development

1. Change code in a workspace (`apps/command-center/ui`, `services/gateway`, `packages/protocol`, …).
2. Add the release note as a file of its own: `<workspace>/.changes/<branch-name>.md` with each `/` as `-` (`fix/foo` → `fix-foo.md`), holding one or more `- ` bullets (a bullet may wrap onto indented lines). Parallel PRs never edit the same lines, so release notes no longer conflict. A bullet added straight to `CHANGELOG.md` → `## Unreleased` still counts. The release cut and `yarn release:fold` move fragments into `CHANGELOG.md`; the guard fails a release PR that loses a fragment's bullet on the way.
3. Open a PR. CI runs `yarn quality:changelogs:pr` and requires a fragment or a non-placeholder bullet when workspace code changed. A fragment that is empty or holds anything but bullets fails the guard.

Placeholder lines (ignored by guards) mention "active-development baseline" or "add user-facing changes here".

## Should we cut a release?

```bash
yarn release:status
```

Or invoke the **`fs-release-cut`** agent skill for a succinct NO / SOON / YES signal and next commands.

## Release groups

| Group       | Workspaces                                                                                                        | Typical ship path                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `hosted-cc` | `command-center-ui`, `command-center`, `gateway`, `protocol`                                                      | Merge → GitHub Pages (`farmslot.io/cc`)                            |
| `companion` | `companion`                                                                                                       | EAS update / build via `apps/companion/scripts/release/release.sh` |
| `npm`       | `protocol`, `agent-runtime`, `recipe-runner`, `recipe-cli`, `adapter-sdk`, `adapter-node`, `adapter-rn`, `skills` | Manual `yarn npm publish` after strict checks                      |

## Release test suites

Before cutting, run `yarn test:release-live` on the commit you cut from. Don't cut if it fails. It runs the suites listed in that script. When the 5 s test rule moves a test out of the default and CI suites, add the test's suite to that script.

## Cut workflow

### 1. Propose

```bash
yarn release:cut --group hosted-cc --assist
```

Writes `.release-cut/proposal.json` with `include`, `defer`, and `operatorSummary` per workspace. Every shipped changelog bullet is included by default; `operatorSummary` is the curated user-facing subset. Consolidate duplicates and tighten operator wording before executing the cut.

When both `hosted-cc` and `npm` need the shared protocol package, cut `hosted-cc` first. The npm cut refuses to consume protocol bullets while hosted workspaces are still pending.

### 2. Execute

```bash
yarn release:cut --group hosted-cc --from-proposal .release-cut/proposal.json --execute
```

Effects:

- Bumps `package.json` versions (patch by default; pass `--bump minor|major` to `--assist`)
- Reads each workspace's `.changes/` fragments as part of `## Unreleased`, writes them into the changelog and deletes the fragment files
- A release cut by hand (editing `package.json` and `CHANGELOG.md` directly) runs `yarn release:fold <workspace>...` first, so the fragments move into `## Unreleased` and are not shipped again in the next release
- Moves included bullets verbatim into `## X.Y.Z - YYYY-MM-DD`
- For `npm` cuts, automatically propagates lockstep `patch` bumps (preserving any explicit `minor`/`major` bump) to transitive publishable (`!private`) `workspace:*` dependents with an alignment changelog note, and prints `yarn workspace <pkg> npm publish` commands in topological dependency order
- Writes `release-notes.json` for UI surfaces
- Syncs `PROTOCOL_VERSION` when `packages/protocol` is in the group, and the protocol version line of `apps/docs/docs/reference/gateway-api.generated.md` with it (the changelog guard counts that file as release-only)

### 3. Commit

```bash
git add -A
git commit -m "chore(release): cut command-center-ui@0.1.1, gateway@0.1.1"
```

Open a PR. Release-only commits skip the PR changelog delta guard.

## What's New UI

| Surface        | Notes source                                                                  | Trigger                                                                 |
| -------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Command Center | `apps/command-center/ui/src/generated/release-notes.json` (build-time inject) | App version newer than `localStorage` `farmslot:whats-new-seen-version` |
| Companion      | `apps/companion/src/generated/release-notes.json`                             | Same pattern via AsyncStorage                                           |
| Gateway RPC    | `services/gateway/release-notes.json`                                         | `gateway.status.releaseNotes`                                           |

Gateway `releaseNotes` load at gateway process start — restart `farmdev` / `farmslot up` after a gateway release cut.

This is separate from the git **update banner** (`commitsBehind` → `farmslot update`).

## Gateway, CLI and node rollout

Deploy from the merged release commit in a dedicated worktree. Keep live gateway
and slot checkouts on their operator branches; never switch them to a release
branch. Merge required installation fixes before installing the release.

1. Finish the hosted and npm cuts, run the package-readiness checks, and publish
   approved npm versions in [dependency order](package-publishing.md). Keep
   `workspace:*` in source manifests; packing writes the released dependency ranges.
2. Pause new native admissions and finish/close native sessions. Stop each selected
   node service so it cannot recreate an old host during the upgrade. For every
   configured native state directory, verify that the PID in `lock/owner.json`
   belongs to its native supervisor and that its argv names that directory. Send
   `SIGTERM` to that verified supervisor:

   ```bash
   kill -TERM <verified-supervisor-pid>
   ```

   Wait for its recorded host PID in `worker.json` to exit, `cleanup.json` to
   report `state: "complete"`, and the ownership lock to disappear. Stop if cleanup
   remains unknown; never delete locks or session journals to force an upgrade.
   Nodes use a `nodes/<encoded-machine>` subdirectory beneath their configured
   native root. Preserve those state directories and native-owner settings.

3. Upgrade the private CLI and execution nodes before restarting the gateway.
   Stage pool configuration from the canonical gateway configuration only. The
   deploy copies those file contents to nodes; a node checkout is never a pool
   authority or a fallback. Do not relink deployed pools to a node-local checkout.
   From the release worktree, deploy each remote machine and configured instance
   with its machine-scoped credential file:

   ```bash
   bash scripts/deploy-node.sh <machine> <gateway-host> --instance dev --node-token-file <machine-credential-file>
   ```

   For detached deploys, run a script file with stdin redirected from `/dev/null`.
   In wrappers that pipe commands into Bash, use `ssh -n` for probes that need no
   input, including any credential lookup before the deploy. Otherwise SSH can
   consume the deploy command and the wrapper can exit successfully with an empty
   log. Check for `[deploy] starting deploy-node.sh` to confirm the script started.

   Repeat for `--instance prod` when configured. Remote deploys refresh the CLI
   automatically. To refresh only a machine's CLI, the local one included, use
   `--cli-only`: it refreshes the CLI without syncing, rewriting or restarting a node
   service. A full deploy keeps the node token the existing service definition
   carries, and refuses when there is none and no `--node-token-file` was given. Verify the immutable
   CLI snapshot's `DEPLOYED-REVISION.json` names the merged release SHA. Dev and
   prod share one CLI per machine, so deploy both from that revision. Preserve
   credential-file inputs; service and preflight checks must use matching
   environment roots.

4. Stop the gateway's existing watch/supervisor before updating its live checkout,
   since source changes can otherwise restart it before the node upgrades finish.
   Advance the clean operator branch to the merged release SHA through its normal
   update procedure, verify `git rev-parse HEAD`, and install immutable dependencies.
   Restart through its existing supervisor so the new checkout supplies the gateway
   version, protocol and release notes. Restarting an unchanged checkout keeps the
   old gateway. A gateway restart refreshes its local native host only when no live session
   is busy; see [native host refresh](native-host-refresh.md).
   The shared `farmdev` UI disables automatic source/reconnect reloads so open
   review actions survive a stack restart. Reload the browser manually to load new
   UI code. Isolated stacks with watchers (`FARMSLOT_DEV_WATCH=1` for slot sandboxes) retain HMR; `FARMSLOT_DEV_UI_HMR=1` explicitly enables
   it, and `0` disables it for a directly started UI dev server.
5. Using each deployment's configured CLI/profile, check `gateway.status` and
   `farmslot node status --json`: gateway version and release-note version must
   match the cut. For each dev/prod profile, `gatewayProtocolVersion` must equal
   the cut protocol, and every expected node must report that `protocolVersion`
   with `versionMatch: true`. A deploy's gateway-unreachable warning still needs
   a successful RPC check. On the first controlled native request, verify fresh
   supervisor/host identities from the upgraded node installation and the expected
   state directory; node protocol and CLI SHA checks alone cannot detect a reused host.
   Node startup now compares its runtime with the version loaded by the detached
   native supervisor, before registering with the gateway. A mismatched idle host
   refreshes after its own atomic admission fence confirms no pending starts or live
   sessions, through verified supervisor shutdown and confirmed cleanup. A busy or
   unconfirmed host keeps its sessions and remains readable; new launches, resumes
   and transfers fail with `NATIVE_HOST_VERSION_SKEW`. Finish/close that work and redeploy
   the node to retry the refresh, or follow [native host refresh](native-host-refresh.md).
   A node's legacy host without the upgrade-fence capability cannot certify quiescence:
   use the controlled drain and verified native supervisor shutdown in step 2 once. The
   gateway's local host needs no drain: the gateway stops it once its sessions are idle,
   unless an active run's worker, CI fix or static review workspace keeps it.
   Subsequent versioned hosts support automatic idle refresh. Session journals and
   credentials stay in place.
6. Resume native admissions and refresh downstream farm configurations only after
   these checks pass. Retain the previous CLI link and deployment revision for
   rollback. If checks fail, repeat the drain, node-service stop, verified native
   supervisor stop and cleanup wait before restoring the matching gateway/node/CLI
   cohort. Verify fresh hosts after rollback too; preserve credentials and run state.

## Companion EAS release

The Companion version can move ahead of its cut, when `main` needs its own runtime version. While
that version has no `CHANGELOG.md` section and no `companion-v<version>` tag, the cut counts the bump
from the last released version, so a minor cut keeps it. It also keeps the `release-notes.json` items
already written for that version.

After a `companion` group cut:

```bash
bash apps/companion/scripts/release/release.sh --variant preview --execute
```

Use `--cut-release` to regenerate the companion proposal before update (dry-run by default).

## npm packages

After an `npm` group cut, run:

```bash
yarn packages:publish:check:strict
```

Then publish from each package directory. See [package-publishing.md](package-publishing.md).

## Commands reference

```bash
yarn release:status
yarn release:cut --group <id> --assist
yarn release:cut --group <id> --from-proposal .release-cut/proposal.json --execute
yarn quality:changelogs
yarn quality:changelogs:pr
```
