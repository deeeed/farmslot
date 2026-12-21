# ADR-082: Evidence publication and the PR evidence review site

**Status:** Accepted (2026-12-19). Phases 1 to 3 are in the code; see the notes for [Phase 1](#phase-1-implementation-notes), [Phase 2](#phase-2-implementation-notes) and [Phase 3](#phase-3-implementation-notes), which list what is still open
**Owner:** Farmslot maintainers
**Scope:** Publishing finished run evidence to reviewers who have no gateway account, and reusing the same bytes as eval data
**Builds on:** [ADR-062](062-recorded-run-evidence.md) Amendment 23 (local run evidence viewer), [ADR-039](039-run-portable-bundles.md) Amendment 10 (run traces), [ADR-052](052-recipe-derived-visual-review-boards.md) (visual review boards)
**Uses:** [ADR-051](051-principal-and-credential-model.md) (credential store), [ADR-068](068-project-recipe-binding-and-conformance.md) (project binding in `project.json`)

Source paths cited below were checked against farmslot `main` at `91b443477`.

## Context

A PR reviewer reads evidence today through one path. `uploadArtifacts` in
`services/gateway/src/run-completion/publication-artifacts.ts` copies selected media into a
temp folder and runs `scripts/gh-upload-asset.sh`, which pushes the files into the project's
`artifacts_repo`. The gateway then links `https://raw.githubusercontent.com/<artifacts_repo>/main/<flow>/<id>/<file>`
from the PR body, after `assertUploadedArtifactUrlsReachable` probes each URL with `HEAD`.
A model call (`rewritePRBodyWithLLM`, same file) swaps local paths in the PR prose for those URLs.

That path has five problems we keep paying for:

1. The script header says it plainly: the artifacts repo MUST be public. A private org cannot use it.
2. The artifacts repo grows forever. Git keeps every clip.
3. The PR body becomes the viewer. GitHub does not play MP4 inline, so a reviewer gets a list of
   links and no per-criterion structure.
4. A model rewrites the PR body to place links. Rewrites drift, and a missed path leaks a local
   path into a public PR.
5. The only structured views need more than a browser. `farmslot recipe view` (ADR-062
   Amendment 23) serves `127.0.0.1` only. Command Center's evidence reviewer
   (`apps/command-center/ui/src/components/shared/evidence-reviewer.ts`) needs a live gateway and
   an ADR-051 principal. A reviewer at a partner org, or an OSS maintainer, has neither.

Amendment 23 already proved the useful part. A finished run folder is enough to render Story and
Evidence views through `runEvidenceView` (`packages/adapter-sdk/src/run-evidence-view.ts`) and
`renderRunEvidencePage` (`packages/recipe-cli/src/harness/evidence-view-page.ts`). It also put
hosting and uploading out of scope. This ADR takes that scope.

### Why a new ADR, not ADR-062 Amendment 24

ADR-062 owns capture, claims and verdicts inside one farm. It has 23 amendments. Publication
crosses four other contracts: the portable bundle (ADR-039), review boards (ADR-052), credentials
(ADR-051) and project binding (ADR-068). It also has its own threat model, which ADR-062 never
needed because every reader there is authenticated. A separate ADR keeps that model readable and
lets ADR-062 stay the authority for verdicts.

## Decision

Farmslot publishes evidence as an immutable, content-addressed bundle, through a pluggable sink,
and renders it as a static read-only page. A reviewer needs a URL and a browser. No live gateway,
no Farmslot account, no JavaScript.

We pick this over requiring an org-wide control plane for three reasons. Reviewers outnumber
operators, and most of them will never install anything. A static page can sit behind whatever
access an org already runs (SSO proxy, signed URLs, a public bucket). And the bundle stays valid
when an org later deploys the control plane, so nothing built now becomes migration work.

### Layer 1: `EvidenceReviewBundle`

The bundle is the ADR-062 gate package ("the immutable selected evidence for review and
authorized publication") written as portable JSON plus blobs. It adds no new evidence model. Its
review fields are the Amendment 23 `RunEvidenceView` (version 1), with file paths replaced by blob
digests.

```ts
export const EVIDENCE_REVIEW_BUNDLE_SCHEMA = 'farmslot-evidence-review-bundle-v1';

export type EvidenceVerdict = 'proven' | 'failed' | 'missing' | 'scope-review' | 'untestable';

export interface EvidenceBlobRef {
  sha256: string; // hex; also the object key
  mediaType: 'image/webp' | 'image/png' | 'image/gif' | 'video/mp4' | 'video/webm';
  bytes: number;
}

export interface EvidenceClip {
  video: EvidenceBlobRef; // bounded, re-encoded per AC
  startMs: number; // padded measured range, ADR-062 single padding rule
  endMs: number;
  gifPreview?: EvidenceBlobRef; // optional, for the GitHub comment only
}

export interface EvidenceCase {
  id: string; // QA case or recipe occurrence id
  label: string; // "web 1280", "mobile 375", "read-only share"
  verdict: EvidenceVerdict;
  expectations: Array<{ text: string; ok: boolean; traceIndex: number }>;
  stills: EvidenceBlobRef[];
  clip?: EvidenceClip;
  note?: string;
}

export interface EvidenceCriterion {
  id: string; // AC id as registered, never renumbered
  text: string;
  registration: 'registered' | 'derived';
  verdict: EvidenceVerdict; // aggregate, see rule below
  cases: EvidenceCase[];
  counts: { proven: number; failed: number; missing: number; scopeReview: number };
}

export interface EvidenceReviewBundle {
  schema: typeof EVIDENCE_REVIEW_BUNDLE_SCHEMA;
  task: { initialAsk: string; source?: { kind: 'issue' | 'note'; ref: string } };
  repo: { name: string; baseSha: string; headSha: string; prNumber?: number };
  run: { id: string; recipe: string; endedAt: string; producer: string };
  criteria: EvidenceCriterion[];
  story: RunEvidenceView['steps']; // intents and HUD captions, trace order
  policy: { mode: 'stills' | 'clips'; tier: EvidenceAccessTier };
  redaction: { scrubber: string; version: number };
}
```

**Content addressing.** The bundle id is the sha256 of the canonical JSON (sorted keys, UTF-8, no
whitespace). Blobs live at `blobs/sha256/<hex>`. Any change to a verdict, a still or the head SHA
yields a new id. Two runs that produce the same still share one blob.

**Honest multi-case aggregation.** One reducer, the ADR-062 ledger reducer, sets the aggregate:

- any required case `failed` makes the criterion `failed`;
- else any required case `missing` makes it `missing`;
- else any case `scope-review` makes it `scope-review`;
- else all required cases `proven` makes it `proven`.

No majority vote. `counts` ships beside the aggregate, so "2 of 3 proven, 1 failed" stays visible
instead of collapsing to a single badge. `scope-review` means a case exercised behavior the diff
may not own, and a human decides.

**Media budgets.** `stills` mode ships WebP stills only (ADR-062 Amendment 17). `clips` mode adds
one re-encoded clip per case, bounded at 20 s and 4 MB, H.264 MP4 with an optional WebM. An
optional GIF preview (8 s, 480 px wide, 2 MB) exists only because GitHub renders GIFs inline and
not video. The bundle caps at 40 MB. Over budget, the builder drops clips before stills and
records each drop in the case `note`. It never drops a verdict.

**Eval reuse with zero translation.** ADR-039 Amendment 10 export (`packages/cli/src/traces/export.ts`)
copies `bundle.json` and its blobs verbatim into the run folder and adds the bundle id to the
`index.jsonl` row. A benchmark reads `task.initialAsk`, `repo` and the graded diff as input and
`criteria[].verdict` as label. Same bytes, same digest, so a dataset row points at exactly what
the reviewer saw. Transcripts never enter the bundle; they stay private in the episode store.

**Builder.** `buildEvidenceReviewBundle(view, gatePackage, options)` in
`@farmslot/adapter-sdk/evidence` reads the shared review model, encodes clips on demand (this is
the "on demand" ADR-062 P3 reserves), applies the Amendment 10 text scrubber to every string, and
freezes. CLI: `farmslot recipe bundle <run-dir> --evidence off|stills|clips --out <dir>`.

### Layer 2: `EvidencePublisher`

```ts
export type EvidencePublishMode = 'off' | 'stills' | 'clips';
export type EvidenceAccessTier = 'public' | 'org' | 'signed';

export interface EvidencePublication {
  sink: string;
  bundleId: string;
  reviewUrl: string; // the static page
  bundleUrl: string; // bundle.json
  expiresAt?: string; // signed tier only
}

export interface EvidencePublisher {
  readonly kind: 's3' | 'http' | 'local-drop' | 'github-artifacts-repo';
  readonly tiers: readonly EvidenceAccessTier[];
  has(sha256: string): Promise<boolean>;
  putBlob(ref: EvidenceBlobRef, bytes: ReadableStream<Uint8Array>): Promise<void>;
  putPage(bundleId: string, files: ReadonlyMap<string, Uint8Array>): Promise<void>;
  resolve(bundleId: string): Promise<EvidencePublication>;
}
```

`publishEvidence(bundle, publisher)` uploads missing blobs first, then `bundle.json` and the
rendered page, then probes `reviewUrl`. A reader never sees a page whose blobs are missing. A
repeat publish of the same id uploads nothing.

Sinks:

- **`s3`** covers AWS S3, Cloudflare R2 and MinIO through the S3 API. Write keys come from the
  ADR-051 credential store by name (`evidence.sink.credential`), resolved in the publishing process.
- **`http`** sends `PUT` to an org endpoint with a stored bearer credential. For orgs with their own
  artifact service.
- **`local-drop`** writes to a folder or to `farmslot drop`. Default for solo farms and for tests.
- **`github-artifacts-repo`** wraps today's `uploadArtifacts` and `gh-upload-asset.sh` behind the
  interface so existing projects keep working. It is legacy: public tier only, no page, no dedupe.
  We delete it, the `artifacts_repo` field and `rewritePRBodyWithLLM` once no project config
  names it.

**Policy.** `project.json` gains `evidence.publish`:

```json
{
  "evidence": {
    "publish": {
      "mode": "stills",
      "tier": "org",
      "sink": { "kind": "s3", "bucket": "acme-evidence", "prefix": "pr/" },
      "credential": "evidence-r2"
    }
  }
}
```

A PR overrides `mode` downward or upward with a task flag (`--evidence off|stills|clips`). `off`
still posts the AC table in the PR comment, with no media and no link. A docs-only or
dependency-bump PR stays light that way.

**PR comment.** `renderPrBody` (`services/gateway/src/run-completion/pr-body-render.ts`) receives the
`EvidencePublication` and renders a compact table (AC, verdict, case counts), at most one GIF, and
one link: "Open Evidence Review". No model rewrites links. The pack renderer keeps its prose.

### Layer 3: `@farmslot/evidence-viewer`

A new package that owns the page renderer now inside `packages/recipe-cli/src/harness/evidence-view-page.ts`
(`renderRunEvidencePage`, `DEFAULT_RUN_EVIDENCE_SECTIONS`, the template contract). `recipe-cli`
depends on it, so `farmslot recipe view` and publication render the same HTML from the same
view-model.

At publish time the viewer renders `index.html` next to `bundle.json`. Story and Evidence are the
Amendment 23 views, plus an Eval tab (the bundle as JSON) and a PR comment tab. The page works with
JavaScript off: tabs are CSS, stills are `<img>`, clips are `<video controls preload="none">`. The
Amendment 23 seek script (`data-seek-video`/`data-seek-ms`) is a progressive extra. A project
template from `recipe.viewer.template` applies here too.

The page has no form, no `POST`, no gateway URL and no session id. It cannot change a verdict.

**Upgrade path to the control plane.** When an org deploys a gateway and Command Center, nothing
moves. The bundle id resolves in Command Center's evidence reviewer, which already reads the same
`RunEvidenceView`. The static page gains an "Open in Command Center" link only when the publication
names a gateway the org runs. Gate decisions (ADR-062 Amendments 9 and 10) stay in the control
plane, recorded against the bundle id. Static pages already linked from merged PRs keep working.

## Security and privacy

| Tier     | Who can read                    | Storage                                                                      | Use for                                     |
| -------- | ------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| `public` | anyone with the URL             | public bucket or `local-drop` to a public host                               | OSS repos                                   |
| `org`    | the org's SSO users             | bucket behind the org's access proxy (Cloudflare Access, IAP, internal host) | private repos in orgs that run an SSO proxy |
| `signed` | holders of a link, until expiry | private bucket, presigned page and blob URLs, 7 day default                  | private repos with no SSO host              |

Rules:

- Farmslot never runs reviewer auth. The tier picks a sink setup; the host enforces it.
- Sink write credentials stay in the publishing process, read from the ADR-051 store. They never
  enter the bundle, the page, the PR body or a log line.
- The bundle carries no gateway URL, run token, session id, transcript, environment value or
  absolute local path. The builder fails closed when the scrubber or a path check finds one.
- `public` on a private repo fails unless the project sets `evidence.publish.allowPublicFromPrivate: true`.
- The scrubber reads text only. Stills and clips are pixels, so a recipe that shows secrets on
  screen must run with `mode: off`. The builder cannot catch that.
- Content addresses are not secrets. A `signed` page re-signs on refresh; blobs never change.

## Rollout

1. **Bundle and local viewer.** Schema in `@farmslot/protocol`, builder in adapter-sdk,
   `farmslot recipe bundle`, `local-drop` sink, `@farmslot/evidence-viewer` split out of recipe-cli.
   Canary: one real recipe run, bundle built, page opened with JS off, digest stable across two builds.
2. **S3 sink and PR comment.** R2 and MinIO checked live. `renderPrBody` posts the table and CTA.
   `github-artifacts-repo` moves behind the interface with identical output on one project.
3. **HTTP sink, signed tier, GIF previews, per-PR override.**
4. **Eval reuse.** Traces export copies bundles verbatim; one benchmark ingests them unchanged.
5. **Legacy removal.** Delete `github-artifacts-repo`, `artifacts_repo`, `gh-upload-asset.sh` and
   `rewritePRBodyWithLLM` after the last project moves.
6. **Control plane link.** Command Center opens a bundle by id and records gate decisions against it.

Each phase closes on a real run, not a mocked publisher.

## Open decisions at draft time

Settled in [Locked Decisions](#locked-decisions-2026-12-19).

1. **Default mode** for a project with no `evidence.publish`: `stills` (recommended) or `off`.
2. **Page rendering**: prerender `index.html` per bundle (recommended, works JS-off and on any
   bucket) or one hosted app that fetches `bundle.json` (smaller uploads, needs CORS and JS).
3. **Budgets**: 20 s and 4 MB per clip, 40 MB per bundle. Accept or set others.
4. **GIF in the PR comment**: on by default in `clips` mode, or opt-in.
5. **Public from private**: allow behind the explicit flag above, or forbid outright.
6. **Legacy deadline** for `github-artifacts-repo`: a date, or "when the last project moves".
7. **ADR number**: 082 as assigned.

## Alternatives considered

- **Require the control plane for every reviewer.** Gives gate actions in one place, but each
  reviewer needs an ADR-051 principal and the org needs a reachable gateway. Most PR reviewers
  only read. Rejected as the entry cost; kept as the upgrade.
- **Keep the GitHub artifacts repo and improve the PR body.** Still public only, still unbounded
  Git growth, still no video player. Rejected.
- **GitHub Actions artifacts or release assets.** Need a GitHub login, expire on their own clock,
  and cannot host a page. Rejected.
- **Add Amendment 24 to ADR-062.** See Context.
- **One hosted SPA over bundle JSON.** Settled by locked decision 3.

## Locked Decisions (2026-12-19)

1. **ADR number.** Confirmed as ADR-082. Local `docs/adr/` on `main` currently ends at 079.
2. **Default publication mode.** New projects default to `stills`. `clips` stays opt-in per project or PR.
3. **Static viewer hosting model.** Prerendered static `index.html` per bundle. Zero backend required; works directly from S3, R2, Drops, or local files.
4. **Clip budgets and GIF previews.** `20s / 4MB` per clip, `40MB` per bundle. PR comment GIF previews stay opt-in in `clips` mode.
5. **Public tier from private repos and legacy removal.** Flag public-tier publishing from private repos with explicit operator opt-in rather than forbidding it outright. Set the legacy `github-artifacts-repo`, `artifacts_repo`, and `rewritePRBodyWithLLM` removal deadline after the first org S3 rollout.

## Phase 1 implementation notes

Phase 1 ships the schema and validator in `@farmslot/protocol`, the builder in
`@farmslot/adapter-sdk/evidence`, `farmslot recipe bundle`, and `@farmslot/evidence-viewer` with
the `local-drop` and `http` sinks and the `s3` contract. `yarn e2e:evidence-review` records a real
run, bundles it twice and reads the page in headless Chrome. Where the code settled a detail the
sketches above left open or got wrong, the code is the contract:

- **Story steps carry blob digests.** `RunEvidenceView['steps']` names files and recordings by
  local path, so a bundle step keeps its intent, result, criteria and time, with `stills` as blob
  references.
- **Recorded verdicts map to five.** `awaiting-review`, `weak` and no verdict become `missing`
  with a note. No Phase 1 source produces `scope-review`. A wait that only times out stays
  `missing`, as the run recorded it; `failed` needs an assertion that observed the product.
- **A parent criterion is not double counted.** Its QA checks are its cases. It stays a case of its
  own only when its verdict or proof is not covered by them.
- **A proven case lists the steps that proved it.** An earlier failed try stays in the story. The
  validator refuses a proven case with a failed check.
- **The 40 MB budget** counts `bundle.json` and each blob once. One digest described with two sizes
  or types is refused.
- **Private text.** Ids are redacted like any text, and an error names a position, never the id. The
  repository name is checked and kept. Gateways in the CLI's profiles are refused by address.
- **`EvidencePublisher`** gained `hasPage(bundleId)`, and a repeat publish uploads only what the sink
  has lost. `publishEvidence` enforces the private-repository opt-in itself, and opens a `public`
  page once without a credential. `putBlob` takes bytes, not a stream: a bundle is bounded at 40 MB and every digest is
  checked before the first upload.
- **Credentials.** The ADR-051 store keeps only scrypt hashes, so it can verify a secret but never
  return one to send. `evidence.publish.credential` names the credential, the host resolves it,
  and the CLI reads `FARMSLOT_EVIDENCE_TOKEN_<NAME>`, so a project is only sent the secret it
  names. Where sink secrets are stored is open for Phase 2.
- **S3.** One `s3` kind covers AWS by `region`, and R2 or MinIO by `endpoint`. No S3 client is
  bundled: the host supplies an `EvidenceObjectStore` (`has`, `put`). The CLI has none yet and
  fails with `EVIDENCE_SINK_UNAVAILABLE` before it encodes anything.
- **The `signed` tier** is in the bundle schema, but no sink offers it yet. A signature on the page
  does not cover the media it links, so a private bucket would refuse every still.
- **Farmslot Drops** keeps one self-contained page, so `bundleUrl` is optional. Its content policy
  has no `media-src`, so it takes stills and refuses clips. It offers the `org` tier only. Its link needs access to
  the gateway, so it does not serve the reviewer without an account; a folder or a web host does. A
  second command stores the page again under the same slug.
- **`github-artifacts-repo`** is unchanged and stays selected by `artifacts_repo`. The new config
  refuses it as a sink kind.
- **Repository visibility.** `recipe bundle --repo-visibility` states it. Unknown counts as private.
- **`--out`** follows the project's `mode` and `gifPreview`, so `off` stops it too.

Later phases: the table and link in `renderPrBody`, the per-PR `--evidence` override, traces-export
reuse, a project template on the published page, and the Command Center link.

## Phase 2 implementation notes

`yarn e2e:evidence-s3` records a real run, publishes it twice through the CLI to a local S3 API that
checks every signature, and reads the page from the bucket in headless Chrome with JavaScript off.
With `EVIDENCE_S3_ENDPOINT`, `EVIDENCE_S3_BUCKET` and `EVIDENCE_S3_CREDENTIAL` it runs the same
proof against MinIO or R2 (R2 also needs `EVIDENCE_S3_PUBLIC_URL`, the bucket's public domain);
MinIO passed it on 2026-12-20. These points replace the Phase 1 notes they touch:

- **S3 client.** `@farmslot/evidence-viewer` signs `HEAD` and `PUT` itself (AWS Signature Version 4,
  tested against the examples AWS publishes). No AWS SDK, and no host hook. An `endpoint` takes the
  bucket in the path; AWS takes it in the host, or in the path when the name has a dot. The region
  defaults to `us-east-1`, which R2 and MinIO accept. A redirect is never followed.
- **The key must be able to list the bucket.** Without that right S3 answers 403, not 404, for an
  object that is not there. The publish then stops and says so; it does not upload blind.
- **`publicUrl`** of an `s3` sink is the address of the bucket's root, and `prefix` is added to it.
- **Sink secrets** live in `evidence-<name>.secret` files in the farm's config folder, mode 0600, one
  per credential. `farmslot credential sink <name>` writes one from standard input.
  `FARMSLOT_EVIDENCE_TOKEN_<NAME>` still wins when it is set. They are not in `credentials.json`,
  whose secrets stay one-way. The `.secret` name is the one the blind-trial sandbox already denies.
  An `s3` secret is `ACCESS_KEY_ID:SECRET_ACCESS_KEY`, with `:SESSION_TOKEN` for temporary keys.
- **The scrubber knows them.** A bundle whose text holds a stored or exported sink secret, whole or
  one of its parts, is refused.
- **PR summary.** `renderEvidencePrSummary` in `@farmslot/protocol` writes the table and the link.
  `renderPrBody` appends it when it is given a bundle, and `farmslot recipe bundle` returns it as
  `prSummary`. Criterion text cannot add markup, a mention or a link. A local file, a private address
  or a Farmslot Drops link is never posted; the table then stands alone.
- **`github-artifacts-repo`** is an `EvidencePublisher` in the gateway, chosen by `artifacts_repo` as
  before. Links, commits and pushed files are unchanged. One difference: a failed push is now an
  error where it happens, not a set of dead links.

Open after Phase 2 (Phase 3 closes all but the live R2 and AWS check):

- **The gateway does not publish a bundle at approval yet**, so no gateway caller passes evidence to
  `renderPrBody`. The operator approves selected files and a package hash. A bundle built after that
  would publish stills and text nobody approved, so the package has to carry the bundle id first.
- R2 and AWS have not been tried with a live account.
- The GIF in the PR body, and the table without media for mode `off`, come with the per-PR override.

## Phase 3 implementation notes

The gateway now publishes the bundle the operator approved, the per-PR override exists, and
`yarn e2e:proof-standalone` proves the ADR-083 flow in a checkout outside Farmslot. These points
replace the Phase 2 notes they touch:

- **The package names the bundle.** When the project declares `evidence.publish` and the run's
  retained artifacts hold a selected recipe attempt (`artifacts/latest-valid-recipe-run.json`),
  package preparation builds the bundle from the retained copy and freezes it, with its blobs, in `evidence-review/` beside the task's `artifacts/`. The
  package records `evidenceReview: { bundleId, mode, runPassed }`, which the package hash covers,
  so approving the package approves that bundle. A still or recording the package did not select
  is left out of the bundle with a note. Nothing leaves the farm before approval.
- **Publication follows approval.** After approval the gateway reads the frozen bundle, refuses it
  unless its id and every blob digest match the package, and publishes it to the project's sink.
  The approved body already carries the table; publication swaps that exact table for the same one
  with its link and GIF, and refuses a body that does not carry it. The approval-time freshness
  check renders the body from the frozen bundle, so a refresh is the only way to change it.
- **The bundle replaces the legacy upload.** A package that names a bundle sends nothing to
  `artifacts_repo`, so an org with only an S3 or HTTP sink can publish. A project with mode `off`
  sends nothing there either, bundle or not. The PR body is then sanitized with no evidence
  selection; the approved selection still drives every integrity check.
- **Approval binds the policy.** The package records a digest of the resolved `evidence.publish`
  policy (mode, tier, sink, credential name, GIF opt-in, public opt-in). If it changed after
  preparation, publication refuses and asks for a refreshed package. The sink is written only
  after every local selection and integrity check has passed. The frozen folder must be a real
  folder in the task, not a link.
- **Without a reachable page there is no link.** Mode `off` and Farmslot Drops publish nothing from
  the gateway: the body keeps the table alone. The gateway cannot see repository visibility, so a
  `public` tier still needs `allowPublicFromPrivate`.
- **The gateway scrubber** refuses text holding a stored or exported sink secret, and the whole
  bundle JSON goes through the publication secret scan the PR body already gets before it is
  frozen. It does not yet redact names, emails and machine names, or match exact configured
  secret values, as the CLI's trace scrubber does; sharing that scrubber is open.
- **`--evidence off|stills|clips`** on `farmslot recipe bundle` overrides the project's mode either
  way and replaces `--mode`. The gateway has no per-run override yet: run creation is outside this
  phase, so a farm PR follows `evidence.publish.mode`.
- **Mode `off`** is a bundle mode now: verdicts, cases and notes with no still, clip or story
  image, which the validator enforces. The run folder is still read for its verdicts; no image is
  encoded. `--out` writes `pr-proof.md` alone and refuses a folder that holds an earlier page, and
  `--publish` sends nothing and needs no gateway. The PR section says media is off and has no link.
- **GIF preview.** When the project opts in (`gifPreview`, `clips` only), the PR section shows the
  bundle's one GIF above the link, read from the published blob store beside `bundle.json`, under
  the same rule as the link: HTTPS and not a private address. The 8 s, 480 px and 2 MB budget is
  the builder's, as before.
- **Criterion ids** that the table would print alike, because they differ only in spaces, are one
  id: the validator refuses the bundle.
- **Sink secrets.** The 8-character minimum, for the whole secret and each part between colons, is
  one rule in `@farmslot/protocol`. The store and every publisher check it, including a secret a
  host hands over without the store.

Open after Phase 3:

- A per-run `--evidence` override for gateway dispatches, and an approval surface that shows the
  bundle's stills.
- A package refreshed after its slot and task mirror are gone has no recipe attempt to bundle, so
  it carries no evidence section.
- R2 and AWS have still not been tried with a live account.

## Shared scrubber

The gateway now builds a bundle through the CLI's scrubber with the CLI's host inputs. Both live in
`@farmslot/trace-scrubber`; the trace export uses the same package. This replaces the Phase 3
note on the gateway scrubber:

- **One scrubber.** `hostEvidenceScrubber` reads this host's provider environment, node token (in
  the gateway config folder and the farm home), automation tokens, LiteLLM key, client gateway
  profiles (pairing secrets and person-session refresh tokens), evidence sink secrets, pool machine
  names and SSH users. The CLI's `recipe bundle` and the gateway's package preparation both call
  it, and both bundles name it `traces-export`, version 1.
- **Refused.** An exact configured secret value (a sink secret whole or any part of it included), a
  named token, a private key, a DSN, a secret-named variable, and the address of a client profile's
  gateway. Credentials are judged on the raw text as well, so an image payload cannot hide one. A
  JSON line that repeats a key is refused too: parsing keeps only the last value, so the key rules
  never saw the others.
- **Redacted in place.** Emails, this host's users and pool machine names.
- **Paths and local addresses.** The builder checks each text before the scrubber: an absolute
  local path, home folders included, still refuses the bundle, and a private network URL, with
  any credentials in it, is replaced by `[REDACTED:local-url]`. The scrubber's home-path rule
  covers what that check does not see.
- **Fail closed.** A profiles file or pool file that exists but cannot be read stops the bundle.
  Profiles are validated by the same parser the CLI uses.
- The publication secret scan still reads the whole bundle JSON before it is frozen.
