# ADR-084: Org-central gateway with GitHub login and user-added nodes

**Status:** Proposed, 2026-12-24
**Owner:** Farmslot maintainers
**Roadmap item:** `ri_5ef812981c15`
**Scope:** GitHub sign-in for people, one gateway per team or org, and members adding their own machines as nodes
**Builds on:** [ADR-051][adr-051], [ADR-036][adr-036], [ADR-008][adr-008], [ADR-055][adr-055], [ADR-058][adr-058]
**Does not change:** [ADR-082][adr-082], [ADR-083][adr-083]

I checked every source path below against `main` at `07de8ae152`. This document authorizes no code. The numbered decisions in section 7 must be answered before the status moves to Accepted.

## 1. Context and end state

Farmslot works well for one operator who owns every machine. Three things break when a team shares it.

**"Mine" is a browser setting.** `MineScope` in `apps/command-center/ui/src/components/pr-dashboard/pr-scope-mine.ts` lives in `localStorage` under `farmslot:pr-mine-scope`. The viewer types their own logins. `_prefillMineScope` in `pr-board.ts` seeds the list from the gateway's `gh` accounts, so on a shared gateway every new viewer starts out as the operator.

**A review request has no real author.** `PRReviewRequest.source.requester` in `packages/protocol/src/contracts/pr-rules.ts` is a free string that the client sends. Its own comment says it never confers authority. It cannot prove who asked either.

**Only an operator can add a machine.** An admin writes `pool/<machine>.json`, issues a node credential, and runs `scripts/deploy-node.sh` over SSH.

A blunter fact sits under all three. A second person cannot use the PR page today unless they are an admin. In `authorization-classification.generated.ts`, `pr.list`, `prReview.submit` and `run.create` are all classified `admin`. The `operator` role reaches eight methods, and none of them is about PRs. GitHub login alone would give a teammate a verified name and an empty screen. This RFC therefore covers authorization as much as login.

### End state

1. An org admin installs Farmslot on one host and runs a setup command. It registers a GitHub App and binds the gateway to one GitHub organization.
2. A teammate opens Command Center or Companion and picks **Sign in with GitHub**. The gateway verifies org membership and issues the same person-device session that ADR-051 Amendment 4 defines.
3. The PR page opens on PRs that person wrote or asked Farmslot to work on. It hides repositories they cannot read on GitHub.
4. A teammate asks for an agentic review. The request records their verified identity, and a team owner's policy decides whether it runs.
5. A teammate runs one command on their laptop. After approval, it is a node they own and can chat on from any client. Later they can lend it to the team for QA on named projects.

There is no `farmslot install` command today. `install.sh` sets up a workspace, and `farmslot gateway install` in `packages/cli/src/commands/gateway.ts` writes a macOS launchd service. The gateway has no Linux service installer, although nodes do. This RFC names the new step `farmslot org init` and runs it after the existing install.

### Terms

| Term            | Meaning here                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------- |
| Member          | A person whose GitHub account is an active member of the bound org                                |
| Operator node   | A machine described by a hand-written pool file, as today                                         |
| Registered node | A machine a member added, with that member recorded as owner                                      |
| Lease           | The owner's standing permission for farm work requested by others to run on their registered node |

## 2. Decision 1: GitHub OAuth App or GitHub App

**Recommendation: one private GitHub App per gateway, owned and installed by the org.** It signs people in through user tokens and reads org facts through installation tokens.

| Concern                 | OAuth App                                                                          | GitHub App                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in                 | Web flow, token acts as the user                                                   | Web flow, token acts as the user. PKCE with `S256` and `state` are [strongly recommended][gh-user-token]                          |
| Org membership          | Needs a user token with `read:org`, which the gateway must keep to check again     | `GET /orgs/{org}/memberships/{username}` works with an installation token and `Members: read`, per the [permission list][gh-perm] |
| Team resolution         | Same user token and scope                                                          | Same `Members: read`. [Results include child teams][gh-teams]                                                                     |
| Token reach             | Broad scopes over everything the user can access                                   | Fine-grained permissions, limited to what both the app and the user hold                                                          |
| Token life              | Long-lived unless revoked                                                          | Installation tokens last [one hour][gh-install-token]. User tokens can expire after eight                                         |
| SAML                    | Without an SSO session, the user token cannot read that org                        | Same limit for user tokens. See the SAML rule below for installation tokens                                                       |
| Webhooks                | Separate webhook per repo or org                                                   | One endpoint and one secret, including `organization` and `membership` events                                                     |
| Review and check author | Posts as whichever person's token is used                                          | Posts as the app's bot account. Only GitHub Apps can [write check runs][gh-checks]                                                |
| Setup                   | Register by hand, paste two values. Org owner approval if the org restricts access | [Manifest flow][gh-manifest] registers the app and returns its keys. An org owner approves the installation                       |

GitHub's own comparison [prefers GitHub Apps][gh-diff]. For us the deciding reason is offboarding. With an OAuth App the gateway would hold a broad token for every person just to ask later whether they still belong. With a GitHub App it asks as itself and stores no user token.

### App permissions

Start with `Members: read`, `Metadata: read` and `Pull requests: read`. Do not ask for write permissions at setup. Review publication keeps the existing `gh` keyring accounts and the routing in `packages/protocol/src/node/github-account-routing.ts`. Moving publication to the bot account is a separate decision, number 8 in section 7.

### Sign-in flow

1. The client creates a random verifier and calls `auth.github.start` with its hash and a return target.
2. The gateway stores the attempt for ten minutes with its own `state` and PKCE verifier. It returns the GitHub URL.
3. GitHub redirects the browser to `/auth/github/callback` on the gateway's public address. The gateway checks `state`, exchanges the code and reads `GET /user`. It drops the refresh token without storing it.
4. The gateway checks org membership with an installation token.
5. The gateway revokes the GitHub user token. It keeps the numeric user id and login, and nothing else from GitHub.
6. The gateway redirects to the return target with a one-use code that lives 60 seconds.
7. The client sends that code and its verifier to `auth.session.exchange`, in a GitHub-specific field that pairing codes cannot fill. The gateway issues a normal device session.

The token is gone before step 6, so a user who closes the browser leaves no live token behind. Attempts live in memory. A gateway restart drops them and the user starts again.

Both halves of step 7 matter. The verifier proves the redeeming client started the attempt. The code proves it sits where the browser finished. Without the code, an attacker could send a victim a sign-in link and collect the victim's session by polling. For that reason I rejected GitHub's device flow, and I rejected any design where the client polls for the result.

Return targets have their own exact allowlist, and each attempt is bound to one of them: the gateway's own public origin, any Command Center origin an admin adds, a verified app link for Companion, and a loopback port the CLI opens for that attempt. The gateway must not reuse `isGatewayOriginAllowed`, because that check also admits every loopback page and development origin. The plain `farmslot://` schemes do not qualify either, since another app can claim them. A CLI on a remote shell with no browser uses a pairing code.

The redirect only needs the user's browser to reach the gateway. A gateway behind Tailscale with `FARMSLOT_PUBLIC_URL` set works without a public address. The callback must be `https`.

### SAML and enterprise rules

- Organization membership is the gate. The installation token reads it.
- That read does not prove the person has a current SAML session. If the org needs one, `requireSso` makes the gateway also call `GET /user/memberships/orgs/{org}` with the user token during sign-in, and refuse when GitHub refuses. GitHub says an org behind SSO [may require an active session][gh-saml], but not what this call returns without one. Slice 2 must test it against a real SAML org.
- Identity is the pair of GitHub host and numeric user id. Logins change, and GitHub can hand an old login to someone else. Membership and permission calls take a login, so the gateway first resolves the current login from the stored id, then checks that the ids in the reply match the stored user and org. A mismatch counts as unknown.
- Version 1 supports GitHub.com only. The review dispatcher already refuses other hosts. The store still keys on host, so adding Enterprise Server later needs no migration.

### Offboarding

The gateway re-checks membership on the `organization` webhook with `member_removed`, on each `auth.session.refresh`, and in an hourly pass over every linked person with a session, node or stored rule. The last two are required. A tailnet gateway may receive no webhooks.

| GitHub answers                                       | Gateway does                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| Active member                                        | Renews the check time                                                         |
| Not a member, or membership is pending               | Suspends the identity, revokes its sessions, quarantines its registered nodes |
| Network error, rate limit, or missing app permission | Treats membership as unknown and keeps the last check time                    |

**Suspension covers the person, not the login method.** The same person may also hold a password, a pairing code or a stored rule. Suspension therefore takes away the linked principal's authority wherever the gateway resolves it: every session type, pending invitations, queued work, rules, subscriptions and owned nodes.

**The outage limit is absolute.** The store keeps the time of the last successful check. Past 24 hours, authority resolution refuses the person and pauses their nodes and rules, even if a session was refreshed a minute earlier. A restart does not reset the clock. A later successful check lifts the pause.

An uninstalled app must never read as "everybody left". The gateway decides "not a member" only when the reply is about the bound org, the app still holds `Members: read`, and the user id matches. Anything ambiguous is unknown.

The worst case for a removed member is one hour when GitHub is reachable, and 24 hours when it is not.

## 3. Decision 2: single-org or multi-org gateway

**Recommendation: one gateway serves one tenant, and v1 binds that tenant to exactly one GitHub org.** A company with two unrelated orgs runs two gateways, each with its own OS account and `FARMSLOT_HOME`.

The code has no tenant boundary to extend.

| State              | Where it lives today                                                                                    | What multi-org would need                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Identities         | One `credentials.json` per `FARMSLOT_HOME`                                                              | A tenant on every principal, session and credential       |
| Authority          | `RoleScope` has one member, `global`. `isAdminPrincipal` checks only that                               | A tenant check at every one of its callers                |
| PR rules and queue | One `.pr-rules.json` in the farm root, plus one run store and one dispatch queue                        | A tenant on every record and uniqueness key               |
| SQL                | None for these stores. The only `node:sqlite` use is a rebuildable session search index                 | There is no row filter or schema split to lean on         |
| GitHub secrets     | The `gh` keyring of the gateway's OS account                                                            | Per-tenant keyrings, which one OS account cannot separate |
| Live updates       | `canReceiveBroadcast` sends admins every farm-wide event, and operators every `run.` and `queue.` event | Tenant filtering for every event type                     |
| Nodes              | One registry keyed by machine name, one `pool/` directory                                               | Tenant ownership per machine                              |
| Execution          | The gateway runs project hooks and shell commands as its own OS user                                    | Containment per tenant                                    |

The last row settles it. An admin of tenant A can configure a command that runs as the gateway's OS user, and that user can read tenant B's files. Tagging every record with a tenant would not stop that. ADR-051 already puts a hosted multi-tenant gateway out of scope, and I see no reason to reopen it.

**What one org still needs.** Members of one org do not all see the same repositories. The gateway reads PRs with its own GitHub account, so a shared board would leak private PR titles to people GitHub keeps out. Member reads therefore filter by repository. The gateway calls `GET /repos/{owner}/{repo}/collaborators/{username}/permission`, caches each answer for 15 minutes by repository id and user id, and hides the repository when the answer is `none` or unknown. The cost is bounded by configured repositories times signed-in members, never by PR count.

Pushed updates need the same filter. Today `broadcast` serializes one payload for all receivers, and `canReadResourceKey` authorizes an update by method, not by repository. Members should receive only a notice that their own board changed, then read it through the filtered method. When permission lapses, the client drops the cached rows.

**Deployment.** One process on one host, as today. The stores are JSON files with a single writer, so there is no failover pair. Back up `FARMSLOT_HOME` and the farm root together.

**Upgrade path.** The store records an immutable tenant value holding the host and numeric org id. It refuses to start when configuration names a different org. If we later allow several orgs under one trust boundary, that value becomes a list. Clients need nothing new, because ADR-036 profiles already hold many gateways.

## 4. Decision 3: user-added nodes

**Recommendation: members enroll their own machines, an admin approves each one, and a new node serves only its owner until the owner grants a lease.**

### What adding a machine really means

A node executes what the gateway sends it. `services/node/src/index.ts` accepts `exec`, `fs.read`, `fs.write` and `tmux.send` from its gateway connection. Farmslot slots are separate checkouts, not a security sandbox. So:

- Every gateway admin can run commands as the OS account the node runs under.
- A teammate's agent working on that node can read that account's SSH keys, browser profiles, cloud tokens and AI logins.
- The machine's owner can read any code, prompt or secret sent to it, and can change any result it reports.

The enrollment screen must say the first two in plain words. The lease rules below exist because of the last two.

### Close the machine-name gap first

ADR-051 deferred node identity binding. Self-registration cannot ship until that is done.

- `handleNodeConnect` takes `machine` from the request. A node that declares native sessions is already checked against its credential. One that does not is refused only when some node principal holds a native owner assignment for that machine. A plain node credential issued for machine A can otherwise register as machine B while B is offline.
- `admitNodeConnection` admits a newcomer at once when its `pid` equals the connected node's `pid`. The client reports that number itself, and `nodes.list` shows it to operators. A forged `pid` can displace a live node.
- `node.metrics` in `services/gateway/src/server.ts` passes `payload.machine` to `updateMachineMetrics` without comparing it to the socket. The `node.resource.changed` handler ignores its socket too, and writes state by slot and resource id.

The rule becomes: a credential-authenticated node may only use the machine name in its own principal, on registration and on every later frame. The gateway takes the name from the currently registered socket and drops a frame that disagrees or comes from a replaced socket. A frame that names a slot or resource is accepted only when the gateway's own records place it on that machine. The same-`pid` shortcut also requires the same credential.

### Enrollment flow

1. The signed-in member opens **Add my machine** and names it. `node.enrollment.create` returns a one-use code that lives ten minutes.
2. On the machine, they run `farmslot node join <wss-url>` and paste the code at the prompt. The code never goes in the command line, where shell history would keep it.
3. The gateway assigns the machine name as login plus label, for example `sam-mbp`, and reserves it with its slot ids in one locked step. It compares names in canonical form against pool files, node principals and other reservations. It also refuses any name that the shared `isLocal` function in `services/gateway/src/core/locality.ts` would treat as this host. That function decides whether a command runs on the gateway itself.
4. The gateway saves the pending record first, then creates the node principal and returns its credential once, over TLS. `farmslot node join` writes the credential file, the assigned machine name, the native owner and the link setting, then installs the service. A node falls back to its hostname when no name is set, so join fails if any of these is missing.
5. The node connects as **pending** and stays out of the execution registry. That matters because `completeNodeRegistration` starts metrics, tmux, storage and branch commands at once. A pending node may only report its version and health.
6. An admin sees the owner, OS and requested projects, then approves or refuses. Refusal, or 24 hours without an answer, revokes the credential. On startup the gateway finishes or revokes any half-completed enrollment. Decision 5 in section 7 covers automatic approval.

Codes reuse the in-memory record in `services/gateway/src/fleet/pairing.ts`, with a new `PairingAuthority` kind bound to the owner's principal id and generation. A gateway restart drops unredeemed codes, which is fine.

The node makes one outbound connection, using the [node link protocol][node-link]. The gateway gets no SSH access to a member's machine. About thirty gateway source files still mention `sshTarget`, so slice 4 must prove no SSH process starts for a registered node.

### Where the configuration goes

The gateway writes an ordinary `pool/<machine>.json` with a new `registration` block. One format keeps `loadPoolConfigs`, the slot-config loader and the shell scripts working.

A pool file is also code. `dispatch_cmd`, `recycle_cmd`, `env` and every `*_path` field end up in shell commands. The member therefore never submits a pool file. They submit typed values: a label, an OS, checkout paths and project names from the gateway's list. The gateway validates these and writes the file. Three defaults need care:

- `review_workspaces.max_concurrent` is written as 0. When it is omitted, the host gets review capacity sized from its memory, so a new laptop would start taking reviews at once.
- Slots stay `enabled: false` until slice 5 adds owner-aware placement. The existing scheduler would otherwise pick them for anyone's work.
- The file is marked link-only, and the loader refuses SSH for it.

```ts
interface PoolRegistration {
  nodePrincipalId: string;
  owner: { principalId: string; generation: number };
  state: 'pending' | 'active' | 'draining' | 'suspended';
  lease: {
    audience: 'owner' | 'org';
    projects: string[];
    work: Array<'qa'>;
    maxConcurrentRuns: number;
  };
}
```

### Who may run what, where

| Work                                                  | Operator node | Registered node, slice 4 | Registered node with a lease, slice 5 |
| ----------------------------------------------------- | ------------- | ------------------------ | ------------------------------------- |
| Owner's standalone chat                               | As today      | Yes                      | Owner only                            |
| QA of a branch in the org's repos, by a member author | As today      | No                       | Yes, for leased projects              |
| Static review                                         | As today      | No                       | No                                    |
| Dev or fix run that publishes                         | As today      | No                       | No                                    |
| Anything from a fork or a non-member author           | Admin choice  | No                       | No, until containment ships           |

Three rows need explaining.

**No static review.** ADR-051 ties a static review to one native owner, who executes and publishes it. `resolveNativeExecutionNode` refuses any other owner's node. Making the machine's owner the review owner would also hand them publication authority. Leased reviews need an ADR-051 amendment that separates who authorizes, who executes and who publishes. Until then reviews stay on operator nodes, which need no device slot anyway.

**No publishing runs.** `pushPublicationBranch` runs `git push` on the slot's own machine with that machine's Git login. A teammate's change would reach GitHub under the laptop owner's name. This stays closed until publication can push without the node's own credentials.

**No fork code.** A hostile PR can carry instructions for the agent that works on it, and QA runs the PR's own code.

One function decides placement. It takes the work's requester, project, kind, exact head commit, author membership and resolved publication policy, plus the node's registration. The machine's owner must also have GitHub access to the repository, because they can read everything sent to it. Any unknown fact means no. Dispatch calls the function when listing candidates and again when claiming the slot, so a lease withdrawn in between still holds. An explicitly picked slot gets the same check. When it refuses, the queue item shows the reason.

The lease is a scheduling rule, not a sandbox. A gateway admin can still run a command on the node. What protects the owner from teammates' agents is a dedicated OS account, and granting an org lease requires the owner to confirm they set one up. The gateway cannot verify that claim, so the UI shows it as "declared by owner".

**AI accounts.** Work on a member's machine uses the AI login on that machine. Lending slots also lends that subscription, and providers may restrict it. An org key is not a simple fix, because the owner can read any key sent to their laptop. The gateway must never send a shared org key to a registered node. Decision 7 in section 7 offers a key scoped to one owner.

**Results from registered nodes.** The owner could alter a verdict before it leaves the machine. ADR-083 already describes evidence from an author's machine as not an independent attestation. A run records which class of node it used, and QA that ran on the PR author's own machine must not satisfy a gate that expects an independent result.

### Leaving

| Trigger               | Effect                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner withdraws lease | No new work from others. Running work finishes, or the owner stops it                                                                                |
| `farmslot node leave` | Drains, stops other people's tmux workers on the machine, revokes the credential, deletes the pool file. A plain service stop leaves workers running |
| Admin revokes         | The gateway revokes the credential, which closes the socket, and refuses any later result or publication from that machine                           |
| Owner leaves the org  | State becomes `suspended`. Same as an admin revoke, but the record stays for audit                                                                   |

**A closed socket does not prove the work stopped.** Workers can keep running on a disconnected laptop. The gateway marks those runs as "closeout unconfirmed" and keeps their branch and resource locks. It does not start a replacement by itself. An operator releases the locks after checking, or the node confirms cleanup if it comes back. The gateway deletes the pool file only after one of those.

Revocation cannot delete code already on someone's laptop. The approval screen should tell the admin that.

### Coexistence with operator pools

Pool files without a `registration` block keep their current meaning. The gateway never edits them and never lets an enrollment take their name. Admins still use `config.pool.update`, but the gateway refuses hand edits to the `registration` block through it. An org that wants no member machines sets enrollment to off, and nothing else changes.

## 5. Mapping to existing primitives

### ADR-051: principals and credentials

ADR-051 left four questions to this work. My answers:

| ADR-051 question                 | Answer                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Materialize or resolve claims    | Materialize. `RoleBinding` gains an optional `source`, and `sameBinding` in the store writer must compare it. Today two equal bindings are one record, so a sync could delete a manual grant                                                                                                                                |
| External subject reference       | A new `externalIdentities` list beside `principals`, holding principal id, generation, host, user id, login, status and last check time. `personPasswords` already sits beside principals because `principal.list` exposes them                                                                                             |
| Token grammar                    | No change. GitHub tokens never reach the authentication path. Clients present only `fs_` and session tokens                                                                                                                                                                                                                 |
| Break-glass without the provider | GitHub never grants `admin`. At least one admin person has no GitHub link and holds a usable credential. `org init`, linking and revocation all refuse to remove the last one. `activeAdminCredentialCount` cannot enforce this today, since it would count a suspended admin. Offline recovery stays as ADR-051 defines it |

Other changes to the model:

- **New role `member`.** It is smaller than `operator`, which can already list every run and backlog title on the gateway. ADR-051 allows a new role as a new value of `Role`.
- **New store version 3.** The store validator accepts unknown top-level keys, so an older gateway sharing the home would load `externalIdentities`, ignore a suspension and keep the session alive. A version bump makes it refuse instead. Migration needs every gateway on that home stopped.
- **No plain rollback.** Restoring a version 2 backup would bring back revoked credentials, and an older gateway would read a registered pool file as an ordinary machine. After activation, recovery goes forward. A real downgrade must re-apply revocations and remove every registered pool file first.
- **Session source.** `PersonSessionRecord` gains `externalIdentityId`, next to `sourceCredentialId`, so the device list can show how each session began. The suspension check itself sits in principal resolution, where all session types pass.
- **No matching by name.** A first login creates principal `gh-<user id>`, and refuses if that id is taken or retired. An existing person links GitHub from Settings after signing in to both sides again. One GitHub account links to one principal, checked under the store lock. The gateway never links accounts because a login or email looks similar.
- **Suspend, never retire.** A returning member gets the same principal at the same generation. ADR-051 Amendment 5 limits native ownership to generation zero, so a linked person at a reused id can sign in but cannot own a node.
- **App secrets.** The private key, client secret and webhook secret go in private files beside the store, following `packages/credential-store/src/sink-credentials.ts`. They never enter `credentials.json`, logs or project configuration.

**A migration trap.** `defaultLocalNativeOwner` in `services/gateway/src/security/native-owner.ts` gives the sole admin ownership of the local node, and returns nothing once a second person exists. The first teammate to sign in would switch off native sessions on the gateway host. `farmslot org init` must refuse until `FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID` is set.

### ADR-036: pairing and profiles

`farmslot login <profile>` gains `--github`. Profiles, `gateway use` and stored refresh tokens stay as they are. QR pairing also stays, but `pairing.create` is admin-only and accepts any principal. Slice 3 adds a method that can only pair the caller's own devices.

### `pr-scope-mine.ts`

| Today                                                 | Change                                                                                                                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `logins` typed by the viewer                          | The gateway supplies the signed-in identity's login. Extra logins remain optional                                                      |
| `adopted` in `localStorage`                           | Moves to the per-identity record behind `operator.prefs.set`, so phone and laptop agree                                                |
| `isRunCreatedPR` counts every PR any farm run created | Counts runs the viewer created, plus PRs whose accepted request names them. Otherwise each teammate's "Mine" contains everybody's runs |
| `_prefillMineScope` reads gateway `gh` accounts       | Used only on gateways without GitHub sign-in                                                                                           |

`isMineEntry` moves to `@farmslot/protocol` so that Companion, which has no equivalent today, applies the same rule.

### Review intake

- `createReviewSubmission` in `services/gateway/src/pr-rules/submissions.ts` requires the submitter to own the team profile. Members own none. Filing under the team owner instead would be wrong: the scheduled pass would process it with the owner's authority before anyone agreed.
- A new method, `prReview.request`, stores the PR and an optional note in a separate list under the member's own identity. Nothing in that list reaches the rule engine.
- When a team owner accepts, the gateway creates a normal submission under the owner, with the head commit and policy revision the owner saw. The owner's authority is checked again at dispatch. The note stays out of the worker's instructions unless the owner includes it.
- ADR-051 invariant I7 forbids gaining authority by indirection, and that explicit acceptance is what satisfies it. Automatic start is decision 6 in section 7.
- Per-member limits apply before any GitHub call or queue write.
- Each accepted contribution carries a server-derived `requestedBy` with principal id, generation and GitHub login, because one review can serve several requesters. `Run.requestedByPrincipalId` keeps its narrower ADR-051 Amendment 5 meaning. The gateway refuses a client that sends `requestedBy`. `assertNoClientOwnerFields` does not cover that name today.
- App webhooks get their own endpoint. `services/gateway/src/webhook.ts` needs a repository and a project secret, and `member_removed` has neither. The new endpoint checks the App signature, the installation and the org, then passes PR events to the existing rule router. A repository served by the App ignores its older per-project webhook, or one push would start two reviews.

### Member methods

Members do not get `pr.list`. It can start a GitHub fan-out and read run files, so it fails the ADR-051 invariants. They get new, narrow methods that serve memory the gateway already holds, filtered by repository: a PR board read, their own review requests, and their own nodes. The PR collector refreshes only while a `pr.list` reader is connected, so the member board must count as a reader too. Otherwise it goes stale when no admin is online. The conformance generator, `scripts/quality/check-authorization-conformance.mjs`, gains a `member` class. If a method cannot pass, it stays admin-only and the slice does not ship.

### Command Center and Companion

- `app-shell-sign-in.ts` shows **Sign in with GitHub** first when the gateway advertises it, with the existing password and code field below.
- A member sees PRs, My requests and My machines. `gatewayWorkspaceAccess` returns `farm`, `native` or `none` today and gains a `member` value.
- A member who owns an approved node already qualifies for native chat on it, because `hasNativeWorkspaceAccess` checks node ownership. No new permission is needed.
- Companion uses the system browser and returns through its app link. It never embeds a GitHub login page.

### ADR-082 and ADR-083

Neither changes. A reviewer still opens static evidence without an account. A developer who proves work locally under ADR-083 brings the same bundle to an org gateway later.

## 6. Delivery slices and risks

Each slice ships alone and is useful alone. Every check runs against a real gateway.

| Slice                                  | Contents                                                                                                                                                 | Check that must pass                                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Bind nodes to their names           | The three gaps in section 4. Worth doing even if this RFC is rejected                                                                                    | Two nodes on an isolated gateway, neither declaring native sessions. A's credential cannot register as B, displace B with B's `pid`, change B's metrics, or report on B's slots. Each case succeeds before the fix                                                                                                       |
| 2. GitHub identity for existing people | `farmslot org init`, sign-in, linking, offboarding, store version 3, real "Mine" for admins                                                              | Two GitHub accounts see different "Mine" lists in the browser. A replayed code, a wrong verifier and an unlisted return target all fail. Removing an account from the org also ends its password session and pauses its rules. Uninstalling the app does neither. A restart during an outage keeps the original deadline |
| 3. Member role                         | First-login provisioning, member board, repository filter, self-pairing, held review requests                                                            | With no admin connected, a member's board still updates. A member without access to one private repo never receives its PRs in a read or a pushed update. A forged `requestedBy` is refused. A request creates no submission until accepted                                                                              |
| 4. Add my machine, owner only          | Enrollment, approval, link-only pool files, a scheduler rule that refuses all farm work on registered nodes, native chat for the owner, leave and revoke | A clean second machine joins from a code and opens a chat. The gateway starts no SSH process. A pending node receives no command. A gateway killed between steps 4 and 5 leaves no usable stray credential. Farm work aimed at the node is refused                                                                       |
| 5. QA leases                           | The placement function, QA leases, node class on results, unconfirmed closeout                                                                           | A leased node takes QA for its project and refuses another project, a fork, a static review and a publishing run. Withdrawing the lease between listing and claim stops the claim. Cutting the network mid-run starts no duplicate                                                                                       |
| 6. Containment                         | Separate ADRs. Container or VM per run, then fork code. Split review ownership, then leased reviews                                                      | Set by those ADRs                                                                                                                                                                                                                                                                                                        |

I would stop after slice 3 and see whether people use it. It delivers a real "Mine" and attributed reviews without touching anyone's laptop.

### Slice 2 as built

- The store moves to version 3 only when `farmslot org init` binds an organization. A gateway that never uses GitHub keeps a version 2 store that older releases still open.
- A refresh relies on a confirmation newer than five minutes. Otherwise it asks GitHub and waits at most 2.5 seconds; a later answer still counts. Without this, every page load costs two or three GitHub calls.
- An uninstalled app is an unknown answer, so its 24-hour clock runs too.
- People cannot unlink themselves, because that would escape offboarding.
- Queued work of a paused person waits with a reason instead of being cancelled.
- "Mine" counts a run-created PR for the person who started the run, and any PR with a review the person requested. Slice 3 adds `requestedBy`.
- Every binding writes its own App key files, and the store names the ones in use. Preparing another App, or a binding that fails, leaves the App in use working.
- PRs taken over in a browser before GitHub sign-in belong to no known person. The page asks the signed-in person whether they are theirs, and nobody gets them otherwise.
- `requireSso` is not built, because nobody has tested it against a real SAML org. Companion has no GitHub button yet; it still needs a verified app link.

### Slice 3 as built

- Every organization member gets an account at first sign-in unless `farmslot org init --member-team` names teams.
- Repository access comes from the App's "permission for a user" read, held in memory by repository number and GitHub user number. It is asked again after 10 minutes and expires 15 minutes after GitHub's last answer. No answer means hidden. A board row carries the number of the repository it was read from, so a reused name does not show the old rows. GitHub answers permissions by name, so the gateway resolves the name before and after it asks.
- The board and access checks cost GitHub calls in the background only. A member method reads memory, and a pushed update names no row: it tells one member that their own view changed, and the client reads again.
- The board lists the PRs the farm already tracks through runs, slots and monitors, not every open PR of a repository. A member can ask for a review only of a PR on it.
- A request needs a linked GitHub account, because access is checked for that account. "No such PR" and "not yours to see" give the same answer.
- Any administrator sees all waiting requests, but can accept one only with their own github.com team that reviews the repository.
- Held requests live in `.pr-review-requests.json` in the farm root. That file is the one disk write the conformance guard lets a member method reach. The guard checks that no caller data chooses the path.
- An acceptance names one head commit and one team revision. A newer commit or policy stops the submission with an error, and the member has to ask again. That end is final, even if the commit or policy comes back.
- One request leads to one submission, whoever accepts it. The submission is stored first and the request is marked from it, so a crash in between corrects itself.
- A member's page clears its pull requests and requests when it loses the gateway.
- Companion opens Chat for a member. It has no member board yet.

### Slice 4 as built

- The person creates the code while signed in through GitHub, because the machine name starts with their login. Label, checkouts and code stay in gateway memory for the ten minutes.
- `farmslot node join` runs from a Farmslot checkout and keeps this node in its own home, `~/.farmslot-member`, with its own service. A home that already holds something else is refused, and an older node install is not migrated, so what the person already runs stays. It sends the machine's home folder with the code, so the gateway can store `~/` checkouts as full paths. That folder may not contain spaces or shell characters.
- The enrollment records are the authority, in `.node-enrollments.json` in the farm root. A record is `joining` until the machine first connects, then `pending`, `active` and `ended`. The pool file is written from the record at approval and has only `active` or no file at all. A paused owner shows as `suspended`, and nothing on the machine works until they are back.
- Every start ends all `joining` records, including one whose credential reached the machine just before the crash. That person adds the machine again. A record older than 24 hours without an answer ends at start or in the check that runs every minute.
- A machine without approval is answered with `pending`, and the gateway sends it nothing else. Approval checks the machine and slot names again, since an operator may have taken one in the meantime. It then closes the connection, and the next one registers normally.
- A pool with a `registration` block is made link-only on every read, in the gateway, in slot-config and in the shell scripts, whatever the file says. Its SSH target ends in `.invalid`, because an empty target means "run here". The functions that start commands and terminals also refuse that target, and so does `deploy-node.sh`. The owner updates the node on the machine itself.
- A gate on each path that takes a slot or a review workspace refuses a registered machine, and so do the slot and pool editors. There is no single placement function yet. Slice 5 needs one for leases.
- Standalone chats on a registered machine are visible to its owner only. An administrator cannot list, read or open them. An administrator can still open a terminal there, as section 4 says.
- `farmslot node leave` authenticates with the machine's own credential, which is why it is a node method. Leave, revoke, refusal and expiry all delete the credential and the pool file. The name can be used again, with a new code, a new credential and a new approval.
- No run can be active on a registered machine in this slice, so nothing drains. Chats the owner started may keep running on their machine after it leaves.
- Companion shows no enrollment screens.

### Security risks

| Risk                                                                 | Mitigation                                                                                | What remains                                            |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A compromised gateway gets a shell on every member's machine         | Dedicated OS account, owner-only default, a warning at enrollment                         | Real. Central pooling concentrates this risk            |
| Leased work reads the owner's files                                  | Leases off by default, dedicated OS account, no fork code                                 | Real until slice 6                                      |
| A member's machine leaks code, prompts or project environment values | Admin approval, per-project leases, owner must have repository access, no shared org keys | The owner can read all leased work                      |
| A stolen App private key exposes org membership and PR data          | Private file, read-only permissions, rotation command                                     | One key covers every repository the App is installed on |
| Sign-in phishing                                                     | One-use code plus client verifier, fixed return targets                                   | A user can still approve a malicious app elsewhere      |
| A former member keeps access                                         | Hourly check, refresh check, webhook, suspension across all login methods                 | One hour, or 24 hours during a GitHub outage            |
| Private PR titles reach members without repository access            | Filter on reads and pushed updates, hidden when unknown                                   | 15 minutes after access is removed on GitHub            |

### Non-goals

- A hosted service or tenant isolation inside one gateway.
- Any identity provider other than GitHub.
- Admin rights from GitHub teams or org ownership.
- Posting to GitHub as the signed-in person.
- `run.create` for members. It needs the containment work ADR-051 already asks for.
- Gateway failover.

## 7. Open decisions for Arthur

| #   | Question                                                             | Options                                                                                            | My recommendation                                                                        |
| --- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1   | Which GitHub integration?                                            | A: OAuth App. B: GitHub App, one per gateway                                                       | B                                                                                        |
| 2   | How many orgs per gateway?                                           | A: exactly one. B: several under one trust boundary. C: isolated tenants                           | A now. B stays possible. Never C                                                         |
| 3   | What does a first-time org member get?                               | A: `member` at once. B: nothing until an admin approves. C: `operator`                             | A, with an optional setting that limits it to named GitHub teams                         |
| 4   | How long does access survive when GitHub cannot be reached?          | A: 1 hour. B: 24 hours. C: until the session expires                                               | B, as an absolute limit that also covers nodes and rules                                 |
| 5   | Who approves a member's machine?                                     | A: an admin, every time. B: automatic for a named GitHub team                                      | A for v1                                                                                 |
| 6   | May a member's review request start without acceptance?              | A: never. B: when the team owner turns it on                                                       | A for slice 3, B later. It spends the team's model budget                                |
| 7   | Whose AI account pays for leased QA?                                 | A: the machine owner's login, with their consent. B: a revocable key per owner, with a spend limit | B. Hold slice 5 until such keys exist. Never send a shared org key to a member's machine |
| 8   | Who appears as author of a published agentic review?                 | A: today's `gh` account. B: the App's bot, naming the requester in the text                        | A until slice 3 has run for a while, then B                                              |
| 9   | Does the org gateway need Linux before slice 2?                      | A: macOS only for now. B: add a systemd installer first                                            | A if the first org runs a Mac host. Most teams will ask for B                            |
| 10  | May slice 1 start before this ADR is accepted?                       | A: yes, as a standalone fix. B: wait                                                               | A. The gap exists today                                                                  |
| 11  | Is it acceptable that members' machines cannot run reviews at first? | A: yes, QA only until review ownership is split. B: amend ADR-051 first                            | A. Reviews need no device slot, so operator nodes can carry them                         |

## Alternatives considered

- **Tailscale identity instead of GitHub.** It would remove the callback and the app registration. It proves a device and an email, not a GitHub login, so "Mine" would still need a mapping that somebody maintains.
- **A gateway per person, with shared state between them.** Every machine stays under its owner's control. It also needs replicated queues, locks and review ownership across gateways, which is far more work than one central process.
- **Members paste a personal access token.** It takes a day to build. The gateway then stores a broad, long-lived secret for each member.
- **Keep adding people by hand with `farmslot principal create`.** This works today, and it is the right answer for two or three trusted admins. It gives no "Mine", and nothing notices when someone leaves.

[adr-008]: 008-remote-communication.md
[adr-036]: 036-cli-gateway-profiles.md
[adr-051]: 051-principal-and-credential-model.md
[adr-055]: 055-persistent-pr-monitoring-and-review-intake.md
[adr-058]: 058-static-review-and-farm-owned-qa.md
[adr-082]: 082-evidence-publication-and-review-surface.md
[adr-083]: 083-portable-proof-moat-and-external-orchestrators.md
[node-link]: ../reference/node-link-protocol.md
[gh-user-token]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
[gh-install-token]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app
[gh-perm]: https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
[gh-teams]: https://docs.github.com/en/rest/teams/members
[gh-checks]: https://docs.github.com/en/rest/checks/runs
[gh-manifest]: https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
[gh-diff]: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/differences-between-github-apps-and-oauth-apps
[gh-saml]: https://docs.github.com/en/apps/using-github-apps/saml-and-github-apps
