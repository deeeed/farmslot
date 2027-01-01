# Identity and credentials

| Who             | Kind    | Credential                                | Used for                                                       |
| --------------- | ------- | ----------------------------------------- | -------------------------------------------------------------- |
| A person        | person  | One per device, through login or pairing  | Command Center, Companion, CLI, attestations and publish gates |
| Farm automation | service | One, named `farm-automation`              | Tooling, scheduled jobs, dispatch, merges and deploys          |
| Each machine    | node    | Exactly one active credential per machine | Node agent and gateway-to-node transfer                        |

Only people can attest to publish gates and visual judgments; services run automation. Node credentials work only on the node surface, including node agents and gateway-to-node transfer.

A principal is an identity; its credentials authenticate individual devices or callers.
Roles belong to the principal. Revoking one credential leaves its other devices connected.

## Log in

### Sign in with a password

The first interactive `farmslot up` on a fresh home asks for the owner's password.
`farmslot auth password` does the same while every gateway is stopped: it creates the
owner person (named after `$USER`, or `--principal`), stores a scrypt-v1 hash beside
it, signs this CLI in and writes the local node credential to `<FARMSLOT_HOME>/node.secret`
(0600). Local commands never ask for the password again.

On a running gateway, `farmslot auth password --principal <person-id>` sets another
person's password and `--clear` removes it; pairing and issued credentials keep
working. Pipe a password with `--password-stdin`; the command never takes one in argv.

Command Center and Companion have one field for a password, pairing code or `fs_`
token. A password or code is exchanged once through `auth.session.exchange` for a
device session, and only that session is saved. When more than one person has a
password, the gateway answers `PRINCIPAL_REQUIRED` and the client asks for a username.
A username only names the password's owner: an `fs_` token and a pairing code keep
their own meaning. Passwords are 10 or more characters, not only spaces, never start
with `fs_`, and never take a pairing code's shape (32 letters, digits, `-` or `_`), so
every input has exactly one reading.

A password travels only over a protected connection, checked by the client before it
sends and by the gateway (`AUTH_TRANSPORT_INSECURE`). An address cannot prove a tunnel,
so Tailscale counts only with `wss://`:

| Connection                                                                                                                                 | Protection                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| `wss://` on a LAN or Tailscale address (`farmslot certs setup`, `tailscale serve`, or a TLS proxy with trusted `X-Forwarded-Proto: https`) | TLS                                           |
| `ws://localhost` (when `FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS` is not `1`)                                                                  | Never leaves the machine                      |
| `ws://` to any other address, Tailscale included                                                                                           | None: use `wss://`, a pairing code or a token |

When `FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS=1` is enabled for a reverse proxy, the gateway requires a
verified `X-Forwarded-Proto: https` (or `wss`) header on password sign-in and refuses direct
`ws://localhost` password attempts fail-closed. Sign in through the configured `wss://`
reverse-proxy URL, or use a pairing code or token.

Unauthenticated loopback access remains only for a gateway started directly on
loopback with an unactivated home (development stacks and tests). `farmslot up`
always sets up sign-in first. Setup writes `<FARMSLOT_HOME>/auth-setup.json` before
its first change and removes it after the node credential lands. While that record
exists, rerunning `farmslot auth password` with every gateway stopped resumes setup and
revokes only the credentials the record names. Without it, the command only changes a
password.

### Sign in with GitHub

A gateway can serve one GitHub organization ([ADR-084](../adr/084-org-central-gateway-github-login.md)).
Set `FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID`, stop every gateway on this home and run:

```bash
farmslot org init <organization> --public-url https://<gateway address> \
  [--return-target https://<other Command Center page>/] [--member-team <GitHub team>]
```

The command opens GitHub, where an organization owner confirms a private App with read-only
permissions, then installs it. Running it again reuses that App. The private key, client secret
and webhook secret go into 0600 files beside the store, never into `credentials.json`.

A person who already has an account signs in the way they do today and links GitHub from the
account menu or Settings, confirming their password or credential. After that, **Sign in with GitHub** and `farmslot login --github` work. One GitHub account
belongs to one person, and there is no self-service unlink, because unlinking would escape the
membership check.

| GitHub says                               | The gateway                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Active member                             | Renews the check time. It asks every hour and at refresh                                                                          |
| Not a member                              | Ends every session, whichever way the person signed in, refuses new ones, and pauses their rules, monitors, nodes and queued work |
| Nothing usable, or the App is uninstalled | Changes nothing until 24 hours after the last confirmation, then refuses the person until GitHub confirms them again              |

A person who rejoins the organization signs in with GitHub once to lift the suspension.
Keep one admin person with a password or credential who never links GitHub. The gateway refuses a
change that would remove the last one, so a GitHub outage cannot lock everybody out.

#### Members

Anybody else in the organization gets an account, `gh-<GitHub user number>`, at their first
GitHub sign-in, with the `member` role and nothing more. People who already have an account should
link it first. Otherwise their GitHub sign-in makes a second, member-only account.
`--member-team <team>` limits this to people in the named GitHub teams, `--member-team everyone`
lifts the limit, and the gateway refuses to reuse a retired id. An administrator can grant more with
`farmslot principal grant`. Each role records who granted it, so GitHub never removes a manual one.

A member sees three pages in Command Center:

- **PRs**: the pull requests the farm tracks through runs, slots and monitors, limited to
  repositories the person can read on GitHub. The gateway asks GitHub again every 10 minutes.
  Without an answer, a repository disappears after 15 minutes.
- **My requests**: the reviews they asked for. A request waits, outside the rule engine, until an
  administrator with a team for that repository accepts it on the Pull Requests page. Acceptance
  covers the commit and team policy shown there. If either changes before the review starts, it
  does not start. The member's note reaches the reviewer only when the owner ticks it. A
  member can have 10 requests waiting and make 30 in 24 hours.
- **My machines**: machines linked to them, adding their own machine, and pairing for their own
  devices.

Members cannot start runs, list the farm's PRs or pair a device for anybody else.

#### A member's own machine

On **My machines** the person names the machine, lists checkouts if they want, and gets a code that
works once within ten minutes. On the machine, from a Farmslot checkout:

```bash
farmslot node join <wss-url>     # asks for the code
farmslot node leave              # removes the machine again
```

The node lives in `~/.farmslot-member` (`--home` changes it) with its own service, next to any node
or gateway already there. The machine is named after the GitHub login, for example `sam-mbp`. It does
nothing until an administrator approves it on the Fleet page, and its credential ends after 24 hours
without an answer.

Every administrator of the gateway can run commands on an approved machine as the account the node
runs under. Agents working there can read that account's keys, browser profiles and AI logins. Use a
separate OS account if that matters.

An approved machine serves its owner's chats and takes no farm work. The gateway never uses SSH for
it. An administrator refuses or removes a machine on the Fleet page. That revokes its credential, but
cannot delete code already on it.

`org init` moves the store to format 3, which older releases cannot open. Every other store
stays on format 2.

### Pair a device

An admin pairs a device to an existing person principal:

```bash
farmslot pair --principal <person-id>
```

In Companion, open Settings, choose Pair from QR and scan the code. Each device
redeems its own code. For the CLI, add the gateway profile and redeem a fresh code:

```bash
farmslot gateway add personal <ws-url>
farmslot login personal --code <pairing-code>
farmslot --gateway personal auth status personal
```

The authenticated identity must report `subjectKind: person` before human
attestations. Keep automation in a separate CLI home and profile so a scheduled
job cannot use a person's credential.
Set each machine pool's `env.FARMSLOT_HOME` to its service profile home; worker
launches and deployment verification use that existing override. The service
profile must match the exact node gateway URL, including its host and path.

### Helpers a session starts in tmux

tmux gives a pane the tmux server's environment, not the caller's. A helper that a chat session starts
there loses `FARMSLOT_HOME`, and with it the session's sign-in. Pass both variables:

```bash
tmux new-session -d -e FARMSLOT_HOME="$FARMSLOT_HOME" \
  -e FARMSLOT_NATIVE_SESSION_ID="$FARMSLOT_NATIVE_SESSION_ID" ./helper.sh
```

With only the session id, the CLI uses the farm home the native host recorded for that session. It
searches `~/.farmslot*` and the installation's saved home, and refuses the active profile when it
finds no single answer. A checkout's own `.env` still chooses its home. With neither, the pane is an ordinary shell of
this OS user and signs in as one. `FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID` configures the node and never
chooses who the CLI signs in as.

## Device keys

A device session can be bound to a key that never leaves the device
([ADR-087](../adr/087-device-key-bound-person-sessions.md)). Its access and refresh tokens then open no
WebSocket without that key. Command Center (over HTTPS or on localhost), Desktop and Companion bind a
session when they sign in or next refresh it. The CLI binds at `farmslot login` and keeps the key in
`gateway-keys.json` (0600) beside `gateways.json`; while the gateway's HTTP side fails, that login
stops instead of saving an unbound session. The device list shows `keyBound` for each session.

`FARMSLOT_GATEWAY_DPOP` sets what a gateway accepts from people. Service and node credentials work in
every mode.

| Value                | A client with a key | A client without one                                      |
| -------------------- | ------------------- | --------------------------------------------------------- |
| `optional` (default) | Binds its session   | Signs in as before                                        |
| `required`           | Binds its session   | Refused with `AUTH_DPOP_REQUIRED` and what to do about it |
| `off`                | Signs in unbound    | Signs in as before                                        |

A session that is already bound stays bound in every mode: with `off`, sign in again. Any other value
stops the gateway at startup. Before choosing `required`, check that `farmslot_auth_connects_total` in
`gateway.performance.get` shows no `person-token` sign-ins, and that `farmslot doctor` reports no proxy that forwards only `/ws`: the
sign-in routes are `/api/auth/dpop`, `/api/auth/session/refresh` and `/api/auth/ws-ticket`.

## Issue, rotate and revoke

People use pairing for each device. An admin issues a service or node credential
to a private file rather than printing it:

```bash
farmslot credential issue --principal farm-automation --subject service \
  --role admin --scope global --name farm-automation --secret-file <private-file>
farmslot credential issue --principal <node-id> --subject node \
  --machine <machine> --name <machine> --secret-file <private-node-file>
```

The node must register under exactly that `<machine>`: its `MACHINE_NAME`, or its
hostname when unset. The gateway refuses any other name with `AUTH_FORBIDDEN`.

Install the private node file with `deploy-node.sh --node-token-file <private-node-file>`,
or use the private machine secret for a co-launched development node, as described
in [Worktree operator model](../operations/worktree-operator-model.md). Node requests and remote
file transfer use the authenticated node connection. An HTTP file download still
requires a person or service credential.

`farmslot up` uses the node's installed environment credential before its private
`FARMSLOT_HOME/node.secret` startup cache. A verified replacement refreshes that
cache so the next startup can reuse it without an inherited environment value.

To rotate, issue to the existing principal without `--subject`, install the
replacement in its caller, verify the caller's
identity and operations, then revoke the old credential. For a person, pair that
device again instead of issuing its secret through automation.

```bash
farmslot credential issue --principal <existing-id> --name <device-or-caller> \
  --secret-file <private-file>
farmslot credential list
farmslot credential revoke <old-credential-id>
```

After rotation, each node and `farm-automation` has one active credential.
Revoked records on surviving principals remain as audit history, with their ids
reserved. They cannot authenticate. An audit should flag active credentials
outside the allowed principals, not retained revoked records.

Back up private auth files before removing obsolete copies. Keep the active
person device login, separate automation CLI profiles and the gateway's
hash-only store. A local node reads its credential from the gitignored startup
file, `.env` fallback or private cache; a remote node reads its installed service declaration.
Never embed person or service secrets in tracked samples, build environments or
node startup declarations.

Tests use credentials issued into an isolated test home, never a person's profile.

## Recover admin access

An authenticated person with `admin/global` may view and operate every run and review
workspace, including gates and pinned worker sessions created by automation. The run's
native execution owner, node assignment, session generation and lease stay unchanged;
the gateway routes native operations using that recorded owner. Service, node and
non-admin person credentials do not gain cross-owner access through this rule.

Keep an active admin while changing credentials. If all admin credentials are
lost, stop every gateway sharing that `FARMSLOT_HOME`, then run the supported
offline credential command as the owner of that home:

```bash
farmslot principal grant farm-automation --offline --role admin --scope global
farmslot credential issue --offline --principal farm-automation \
  --name farm-automation --secret-file <private-file>
```

Install the replacement in the automation profile, restart the gateway and
verify its admin identity. The person then pairs their devices again. Offline
writes refuse while any gateway in that identity home is running.

If `farm-automation` does not exist, create it first with
`farmslot principal create --offline --type service --name farm-automation --role admin`.

See [ADR-051](../adr/051-principal-and-credential-model.md) for the authorization
and store invariants.

On upgrade, the store loader converts historical `env-migrated` origin metadata
to `issued` once under the credential lock. Ids, secret hashes, roles and
revocations stay intact. Existing issued and paired device logins keep working;
raw environment-token logins must pair or select an issued profile. Keep old
credentials until replacement logins are verified, then revoke and retire them
through the commands above.

## Replace a retired identity at its exact id

Revoke the obsolete identity's credentials and retire it first. An admin may
then explicitly create its replacement at that retired id:

```bash
farmslot principal create --reuse-retired-id <retired-id> \
  --type person --name <person-name> --role admin
```

The replacement needs fresh credentials. Old work stays bound to its original
identity generation and cannot adopt replacement authority. Re-author automation
under its service identity; authenticated new queued work receives the current
generation. Old credential ids remain reserved,
old secrets cannot authenticate, and the store records the reuse. Ordinary
creation never reuses a retired id. Offline replacement requires all gateways
sharing the identity home to be stopped.

Before reuse, upgrade every gateway sharing the identity home to the
generation-aware version. A pending pairing invitation from the retired identity
is invalid; create a new invitation for the replacement.

Once a gateway that implements ADR-051 Amendment 5 is rolled out:

- A replacement's fresh PR notifications, watches, teams and rules work. That
  includes runtime QA admitted by its rules or submissions.
- Records the old identity created stay bound to it. They are absent from the
  replacement's views, and actions on them are refused with a message naming the
  replaced identity. The replacement re-creates the configuration it wants.
- Static reviews and review publication run under native execution ownership,
  whether the review is direct or admitted from a rule or submission. Native
  execution ownership never moves to a replacement identity, so keep native
  profiles owned by the automation service and re-point native owner
  configuration before reuse.
- An admin replacement can still start a static review directly, from Command
  Center or the CLI, and publish it. The review runs and publishes as the
  configured native profile owner, normally the automation service, and the run
  records the person as its requester. Publication uses that owner's PR teams and
  GitHub account, so the automation service needs a team that maps the
  repository, and `--review-team` must name one of its teams. A replacement that
  is not an admin cannot do this. A replacement's rules and submissions never
  start a static review, so an admin starts it directly.
- Webhook principals and visual-review delegations in project configuration keep
  naming the original identity. For a source-bound or pack-copied project, the
  delegation is in `$FARMSLOT_HOME/sources/runtime-settings/<project>.json`.
  Re-point them to another service or person. A visual-review delegation can
  instead name the replacement by adding
  `delegatorPrincipalGeneration` with its current generation to
  `visual_claim_review`.
- A team that already lists a reused recipient keeps notifying the old identity.
  To notify the replacement, remove that recipient and save the team, then add
  them back in a second save.

Until that version is deployed, a reused identity cannot use PR features.

## Person-device session contract

[ADR-051 Amendment 4](../adr/051-principal-and-credential-model.md#amendment-4-expiring-person-device-sessions-2026-10-15)
specifies one-hour access and a sliding 30-day refresh lifetime for person logins.
After its coordinated implementation, all three clients retain only a refresh
token and device metadata. They show the device and sign-in expiry, confirm
sign-out and revoke that device at the gateway. Command Center settings list
signed-in devices with per-device revoke. Service profiles and node credentials
keep their existing behavior.

The amendment is accepted; client cutover requires the implementation and
rollout checks below. The
[principal core spec](../plans/principal-core-implementation-spec.md#person-device-sessions)
owns expiry, persistence, revocation and cutover requirements.

## Standalone native sessions as a person admin

Under ADR-051 Amendment 6, a current global-admin person can select an execution
target without becoming its native execution owner. The target keeps its issued
owner and configured runner account; new sessions record the requesting person's
id and generation. Replacement-generation person identities can use this path.
Client launch parameters never supply execution owner or requester attribution.

Catalog execution targets carry real home directories and explicit unavailable
reasons, including an offline node or a native host requiring refresh. Custom
working directories stay on the selected target. Protocol, node and native-host
updates must be deployed together before these targets become available.

Standalone supervision excludes worker-managed sessions. Their existing pinned
run controls remain required. Farm run, review and publication ownership and
accounts do not change. Node owner reassignment and retirement of temporary
person identities are separate operator actions, after active sessions and
owner-scoped configuration have been preserved; no history is migrated by this
feature.

## Evidence sinks

`farmslot credential sink <name>` is different: it stores a secret Farmslot sends, not one it checks.
The [evidence viewer guide](../../apps/docs/docs/reference/evidence-viewer.md#publishing) covers it.
