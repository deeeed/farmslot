# ADR-086: Retire SSH from live operations

**Status:** Accepted
**Date:** 2026-12-31
**Owner:** Arthur / Farmslot
**Delivery:** Phase 1 shipped in [#3439](https://github.com/deeeed/farmslot/pull/3439). Phase 2 shipped in [#3447](https://github.com/deeeed/farmslot/pull/3447). Phase 3 ships with this record.
**Extends:** [ADR-008 Amendment 4](008-remote-communication.md#amendment-4-the-node-link-is-the-default-2026-12-30), which made the node link the default
**Specification:** [Node link protocol](../reference/node-link-protocol.md)

## Decision

Live operations on a remote machine run only over its node's persistent `node-link` WebSocket. That covers slot checks, prepare, dispatch, fixtures, task files, terminals and teardown. The gateway never tries SSH first and never falls back to it. When a node is offline, its work fails with an error that names the node and how to start it.

SSH stays out of band, for:

- `scripts/deploy-node.sh`
- the first bootstrap of a node
- break-glass recovery, when a node's daemon cannot reconnect
- Git remotes that use SSH
- commit signing with `gpg.format=ssh`

## Context

ADR-008 chose a WebSocket that the node opens to the gateway. SSH remained beside it as a second path, with its own credentials, timeouts, `PATH` and error messages. A request could move from one path to the other depending on which answered, so an offline node looked like a slow or misconfigured one. Machines behind NAT have no SSH path at all.

## Phases

| Phase | Scope                                                                                                                                                                                                     | Status                                                           |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1     | Node link by default, no SSH probe or fallback, fixture sync over the link, typed offline errors                                                                                                          | Shipped in [#3439](https://github.com/deeeed/farmslot/pull/3439) |
| 2     | The program check before a dispatch (`remote-probes.ts`) drops its older node `exec` request. `slot check` and prepare report `node-link` instead of `ssh`                                                | Shipped in [#3447](https://github.com/deeeed/farmslot/pull/3447) |
| 3     | Remove the SSH terminal transport: remote attach, session creation and copy-mode scroll in `pty-stream.ts`, `pty-tmux-bootstrap.ts` and `terminal-scroll.ts`, with their helpers in `core/ssh-options.ts` | Ships with this record                                           |

## Consequences

- A pool that sets `FARMSLOT_NODE_LINK_ENABLED` to `"0"` can no longer prepare a slot for a run, because the program check before that step needs the link. Runs that skip prepare don't make the check. Its remote terminals no longer open, scroll or reinitialize either: they fail with `NODE_LINK_DISABLED`, which names the setting to remove. Terminal snapshots and `terminal.send` use the node's own connection and still work.
- Some non-terminal operations still use SSH, and this record does not remove them. With the link set to `"0"`: copying task files (`dispatch/execute.ts`, `task-sync.ts`, `sidecars.ts`), session usage (`finalize-step.ts`) and the OpenClaw account import (`auth-resolve.ts`). Whatever the setting: task-pin retention on remote nodes (`node-task-pins.ts`) and the subscription status command for a remote machine (`status-provider.ts`). `core/ssh-options.ts` keeps only the options they share.
- The connection step in `slot.check` and `slot.prepare` is named `node-link`. The health field stays `health.ssh`, with the values `LOCAL`, `OK`, `FAIL` and `-`. Companion 0.20.0 reads that key to tell local slots from remote ones, and Command Center and the CLI read it too. Renaming it needs a protocol change with a compatibility window.
- Operator scripts such as `scripts/audit-remote-path.sh` and `scripts/preflight-slot.sh` still use SSH. They are run by hand and are not part of a live operation.

## Proof

`services/gateway/src/methods/node-link-zero-ssh.test.ts` runs a slot's lifecycle against a real node daemon with logging stand-ins for `ssh`, `scp` and `rsync` first on every `PATH`. It covers slot check, the program check, prepare, fixture sync, dispatch, slot terminals (attach, scroll, input, reinit), worker terminals (attach, scroll) and teardown. It also covers the checks and terminals of a node that is offline, and of one whose link is turned off. It fails if any step starts one of the three. Git's own SSH calls are excluded.
