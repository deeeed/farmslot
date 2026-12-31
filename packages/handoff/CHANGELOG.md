# Changelog

All notable changes to `@farmslot/handoff` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.4.24 - 2027-01-01

- Align workspace dependency ranges with the @farmslot/protocol@0.101.0 release cohort.

## 0.4.23 - 2026-12-29

- Align workspace dependency ranges with the @farmslot/protocol@0.100.0 release cohort.

## 0.4.22 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/protocol@0.99.0 release cohort.

## 0.4.21 - 2026-12-27

- Align workspace dependency ranges with the @farmslot/protocol@0.98.0 release cohort.

## 0.4.20 - 2026-12-18

- Align workspace dependency ranges with the @farmslot/protocol@0.97.0 release cohort.

## 0.4.19 - 2026-12-08

- Active-development baseline; add user-facing changes here before release or package publication.
- Align published workspace dependency range with `@farmslot/protocol@^0.95.0`.

## 0.4.18 - 2026-12-07

- Align workspace dependency range with `@farmslot/protocol@^0.94.0`.

## 0.4.17 - 2026-12-02

- Republish on @farmslot/protocol@0.93.0.

## 0.4.16 - 2026-11-30

- Depend on `@farmslot/protocol` 0.92.6, so consumers resolve one copy of each.

## 0.4.15 - 2026-11-29

- Extract the default Level 2 debrief prompt to `templates/debrief-default.md`, support fail-closed `.md` debrief prompt overrides in collection/validation/CLI, and allow clean-run debrief workflow candidates.

## 0.4.14 - 2026-11-27

- The default task template asks for `learnings.md` in the learnings v1 format.
- Add local task debrief commands to prepare, validate and read a receipt-bound debrief.

## 0.4.13 - 2026-11-25

- `@farmslot/handoff/scrub` no longer exports the publication floor patterns and gitleaks rules: run trace export no longer uses them.

## 0.4.12 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.4.11 - 2026-11-19

- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.4.10 - 2026-11-18

- Align published dependencies with @farmslot/protocol 0.90.0.

## 0.4.9 - 2026-11-18

- Update the exact dependency cohort for prepared recipe trees and overall progress.

## 0.4.8 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.

## 0.4.7 - 2026-11-16

- Align exact package dependencies with the protocol 0.87.0 and adapter SDK 0.28.0 cohort.

## 0.4.6 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.4.5 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.4.4 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.4.3 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.4.2 - 2026-11-13

- Preserve literal finding and evidence text in generated PR descriptions.

## 0.4.1 - 2026-10-20

- Recovery-phrase detection blocks only a BIP-39 phrase whose checksum is valid. Every 12/15/18/21/24-word window inside a run of 12+ wordlist words is checked, contiguous and at strides of two and three, so a valid phrase next to or interleaved with wordlist labels still blocks. In a text that is one JSON document, a string holding several words is now one unit, so a run no longer crosses from one field into the next key or value, in the raw text or in its unescaped views; escaped content inside one string and a word array still compose, and quotes elsewhere stay ordinary separators. Before, any 12-word run of wordlist words blocked. That included recipe intent prose, the `next` key and node ids, which blocked a real publication. Configured secret patterns and every other floor check are unchanged.

## 0.4.0 - 2026-10-19

- The default task template asks for one `learnings.md` bullet per failure in the run that is likely to recur and should change a template, reviewer or engine step, with `- None` as a valid answer (ADR-026 Amendment 1).

## 0.3.2 - 2026-10-17

- Stop treating opaque diagnostic session IDs and separate underscore-bearing recipe identifiers as secrets; retain credential-token, cookie, mnemonic and private-key checks.
- Fix the quality check for closeout fixtures with intentionally ignored task metadata fields.

## 0.3.1 - 2026-07-24

- Expose the Handoff executable through the supported `@farmslot/handoff/cli` subpath.

## 0.3.0 - 2026-07-24

- Allow approved closeout sharing to receive a local destination directly, without a config file.

## 0.2.0 - 2026-07-23

- Make local closeout zero-config; use Git commit metadata for publication identity instead of duplicating it in manifests and indexes.
- Add `handoff closeout`: deterministic local capture for completed tasks, with scrub/validation, idempotent append-only sharing, and explicit per-write approval.
- Make write a FULL scrub-gate re-assertion, not a trust of the manifest's claim: writeLearningPackage now floor-scans EVERY eligible text file (markdown + JSON, same allowlist as assemble) in the validated snapshot through the same unescape pipeline before publishing. A package tampered post-assemble (secret added to a text file, its manifest hash updated to match, scrubbing.status left "pass") is refused with a teaching error naming the file - schema+hash validation alone can no longer let unscrubbed content through.
- Remove the unused `ArtifactPaths.evidenceManifest` input (dead surface - never consumed; evidence-manifest selection is not wired into the fleet-layout assembler).
- Strip the trailing blank line from the pinned gitleaks ruleset fixture so `git diff --check` is clean; the reproducibility gate is unaffected (rule parsing ignores trailing whitespace).
- Close the second half of the write-path TOCTOU: writeLearningPackage refuses on ANY drift between the manifest it validated up front and the SNAPSHOT manifest actually committed (byte compare), so a manifest swapped mid-write can never commit an index row/package path inconsistent with the committed manifest. Plus a write-side floor re-assertion on the snapshot manifest metadata (title/description/extensions) - a hand-built or swapped manifest carrying a secret in a metadata field the snapshot validator does not rescan is refused.
- Keep the fully-degraded quarantine manifest schema-conformant: the wholesale-redaction placeholders (and a final coercion pass) produce schema-valid identity fields - packageId keeps the run-slug shape, surface/project/domain/flow/taskKey keep their safe-segment/taskKey patterns - so a blocked package's audit record still validates against the manifest schema.
- Close a TOCTOU in the write path: writeLearningPackage now copies the inventoried files into a PRIVATE staging snapshot inside the destination lock, validates THAT exact snapshot, and publishes only from it - the source package dir is never read again after the snapshot copy, so a concurrent mutation of the source between validation and publish can no longer commit unverified/unscrubbed bytes.
- Make the identity/path fields schema-normative: surface/project and run.flow carry the safe-segment pattern `^[A-Za-z0-9][A-Za-z0-9._-]*$` (domain allows empty too) in manifest.schema.json and index-row.schema.json, matching the writer's assertSafePathSegment acceptance exactly; the writer additionally enforces path containment (noted in the field descriptions).
- Add a generator-reproducibility gate: the pinned gitleaks ruleset (test/fixtures/gitleaks.toml.pinned @ 09242ce9) regenerates the committed src/scrub/data/gitleaks-rules.ts byte-for-byte (test enforces it; the generator pins the prettier config so out-of-tree regeneration is identical), killing silent drift.
- Port the gitleaks vendor detector ruleset into the scrub floor to kill the format-by-format gap class structurally: 219 vendor rules (GitHub, GitLab, Slack, Stripe, AWS, GCP, Azure, OpenAI, Anthropic, HuggingFace, Twilio, SendGrid, npm legacy+modern, private-key blocks, JWT, and ~200 more) ported from gitleaks' default ruleset (config/gitleaks.toml @ 09242ce9, MIT) as a generated data file (`src/scrub/data/gitleaks-rules.ts`) via a reproducible conversion script (`scripts/generate-gitleaks-rules.mjs`). Rules run THROUGH the existing JSON-unescape pipeline and are UNION-only additions - they widen coverage, never narrow the hand-authored floor (BIP-39 mnemonic runs incl. array/cross-column composition, structured unbounded separators, cookie header/jar parsing all retained; hand-authored kinds stay authoritative on overlapping matches via first-wins dedup). Gitleaks' generic high-entropy rules are excluded (they false-positive on hashes/uuids); the generator also drops any rule that fails JS conversion or trips the clean-prose corpus (2 dropped: generic-api-key by policy, sourcegraph-access-token as a clean-prose tripper). SCRUB_FLOOR_VERSION 2 to 3. MIT attribution recorded in the data file header and README.
- Detect legacy npm registry credentials: the canonical `.npmrc` line (`//registry.../:_authToken=<token>`) is a floor hit in raw and JSON-escaped forms (underscore-tolerant label, structured separator, token-shaped value); prose naming the setting stays clean.
- Encode the taskKey shape in the schemas as the normative contract: `manifest.schema.json` and `index-row.schema.json` now carry the pattern (normalized-ticket form or task-<16hex>, exactly what derivation emits), so schema-valid packages can no longer diverge from the reference validator. Ticket-correspondence remains a validator-enforced cross-field rule (documented in the schema descriptions - JSON Schema cannot express it).
- Detect JWTs with any payload shape: only the header segment is eyJ-anchored (the payload can be any base64url - e30, an empty-claims payload, is valid), with minimum header/signature lengths so short dotted identifiers and prose fragments never match.
- Runtime-require explicit per-call approval for a real write; Git records publisher identity and time.
- Unify broken-override handling per the clarified unhappy-path contract: parse-broken content of a selected candidate now warns, records the candidate in shadows/provenance, and CONTINUES the tier walk exactly like stat-broken candidates - the next tier's valid candidate wins and the shipped default is the terminal fallback only (one rule for all broken shapes).
- Resolution candidate discovery is lstat-aware: a DANGLING symlink override is classified as a broken override (warned, skipped, recorded in shadows) instead of silently vanishing behind existsSync's link-following.
- Linked git worktrees are valid write destinations: the destination lock now lives in the RESOLVED git dir (`.git` may be a file carrying a `gitdir:` pointer), with a teaching error for unrecognized `.git` entries.
- Resolution candidates must be regular, readable FILES (lstat - symlinks excluded consistently with the rest of the gate): a directory, symlink, special, or unreadable candidate is a BROKEN override - warned with escape guidance and skipped, continuing the tier walk to the next candidate and ultimately the shipped default. A broken shipped default remains a packaging-bug throw.
- Detect column-aligned and multiline labeled assignments: the labeled-value separator is now an actual assignment operator with UNBOUNDED quote/backslash/whitespace decoration on both sides (private_key/authorization-bearer/access-refresh/session-token patterns), so aligned config/env dumps match while prose stays clean (the operator requirement tightened the false-positive guard).
- Rescan the quarantine wholesale fallback's preserved fixed fields: schema-valid segments can still compose a phrase across values (hyphenated wordlist segments in taskKey/surface/project/domain/flow), so a residual hit now degrades the audit manifest to fully generic placeholders - only timestamps and closed enums remain.
- Serialize destination writes with an exclusive lock file in the destination's .git dir, held across check -> copy -> append -> commit (and any rollback); a held lock refuses with a stale-lock teaching escape, and the lock is released on success and failure alike.
- Complete date-time validation with RFC 3339 offset semantics: impossible offsets (+99:99, +24:00) now fail validation alongside impossible calendar dates; real offsets (+09:00, -05:30, Z) pass.
- Sanitize the blocked scrub report ONCE and share the object: the quarantine file on disk and the returned `AssembleResult.scrubReport` are the same sanitized report, so a caller logging or persisting the in-memory result can never see the raw secret either.
- Extend the joined-value backstop to the quarantine SCRUB REPORT: string values are joined overall AND per same-field column (blocked/redactions files, omitted paths, attestation files/attestedBy), so a mnemonic split across sibling records is wholesale-redacted from the audit trail - the blocked-output barrier holds on every quarantine file.
- The validator requires every required file (manifest.json aside) to carry a manifest.files inventory entry - an unhashed required document is unverifiable and invalid.
- Detect quoted cookie values: `Cookie: sid="<token>"` and quoted Set-Cookie pairs (raw and JSON-escaped) are floor hits; quote/backslash decoration is stripped before the value-length check.
- Stale-pass barrier: when a reassembly at the same id blocks, any earlier pass-status staging dir for that id is removed before returning - the blocked result never leaves a publishable stale package behind.
- Validate taskKey in the validator: format must be the normalized-ticket shape or task-<16hex>, and when manifest.task.ticket is present the taskKey must equal its normalized form. Hash-form keys are accepted as producer-derived (taskKey derivation is the producer's per spec section 1; the validator enforces safety, format, and ticket-correspondence, not hash provenance).
- Optional content must be valid or absent: a present but malformed grade.json now refuses assembly with a teaching error (same strictness as required documents) instead of assembling a package the validator would reject.
- Document the override boundary (README): an explicitly configured path pointing at a missing file warns as a broken override; a merely absent tier file falls through silently by design.
- Never follow in-package symlinks: the validator lstat-gates every read (a symlink or non-regular file is a collected error, never read or hashed), and the writer refuses irregular entries BEFORE any file in the package - including manifest.json - is read or validated.
- Enforce spec 3.6 in the validator: an included media file whose visual-pass finding is "redacted" is invalid (redacted means excluded/replaced; only "clear" permits inclusion).
- Quarantine audit hardening: string VALUES are additionally joined (keys excluded) and floor-scanned, so a mnemonic split across separate metadata fields is wholesale-redacted from the audit trail; a slug carrying token-shaped material never becomes the quarantine DIRECTORY NAME (generic deterministic fallback). Cross-field DETECTION remains scope-capped per the cooperative model (documented in README known limits).
- Fail fast on mismatched attestations: a media input whose visualPass.file differs from its packagePath refuses assembly instead of producing a package the validator would reject.
- Bump SCRUB_FLOOR_VERSION to 2: the floor grew substantially since v1 (cookie headers/jars, OAuth bearer/access/refresh tokens, session tokens, JSON-escape passes, metadata/caller-string gating).
- Make the validator itself traversal-safe and total: `manifest.files` inventory keys are untrusted JSON, so path-shaped keys are collected errors and never read (the validator cannot be pointed outside the package dir); directory/unreadable targets and unreadable required markdown are collected errors instead of throws.
- Cross-check `artifacts/index.json` in the validator: every record needs a safe path, a matching `manifest.files` inventory entry, and hash agreement with both the inventory and the file on disk - fabricated artifact records no longer validate.
- Post-assembly conformance check: an `ok` assembly proves all eight MUST files were staged; a required document the gate classified unscannable (e.g. binary/NUL content) is a hard teaching-error failure instead of a silent 7-file "pass".
- Document deliberate detection choices as known limits (README + floor.ts): >=12-word runs block (not only exact mnemonic lengths, a fail-closed trade), cookie-jar detection matches the adjacent-ordered name/value shape, and escape handling covers up to double-stringified JSON per the cooperative model.
- Floor-gate every caller-provided string that lands in written files: package-relative paths and visual-pass attestation fields are scanned before staging (a secret in a FILENAME or attestation blocks assembly), and the quarantined scrub report is redacted so it never echoes a secret-bearing path.
- Deepen quarantine redaction: object KEYS are redacted and arrays whose joined string members carry a floor hit (mnemonic-as-word-array, the realistic wallet-fixture form) are redacted wholesale instead of per element.
- Recognize structured cookie-jar objects ({"name":...,"value":...}, single or in arrays, through the unescape passes) with a token-shaped value requirement so prose-ish name/value data never false-blocks.
- Validate date-times semantically (calendar-real months/days/times; leap years honored) and guard the write path so a NaN date segment can never be derived.
- Required documents (task.md/report.md/learnings.md) are read eagerly at assembly: a read failure is a hard teaching-error failure instead of a silent unscannable omission of a MUST file.
- Align publishPrEvidence with writeLearningPackage: dryRun previews the upload plan without consent (no approver = preview, not an error); a real publish still requires both explicit grants.
- Close the symlink gap in the share gate: the write-time walk now classifies every dirent type and refuses non-regular-file entries (symlinks are invisible to hash inventories yet carry content), and the destination copy is strictly per-inventory-file instead of a blind tree copy.
- Gate manifest metadata through the floor: the composed manifest core (title, description, run fields, extensions) is scanned before anything is staged - a secret in task.title blocks assembly like any file, and the quarantine manifest is string-level redacted so the block audit never reproduces the raw secret.
- Derive the task family key before ticket validation and DROP a ticket that hyphen-normalizes to nothing (ticket is optional), so punctuation-only tickets assemble and write under the content-hash family end to end. Tickets are hyphen-normalized wherever they become index filenames.
- Detect cookie headers inside JSON-object forms ("Cookie":"...", escaped or not) through the existing unescape passes.
- Assert symlink-aware containment on the staging and quarantine dirs BEFORE their destructive rm/recreate, so a symlinked staging ancestor cannot redirect removal or writes.
- Rollback failures now throw a distinct partial-state error with recovery guidance instead of falsely claiming a clean rollback; `WriteResult` gains `pushError` so a failed push is distinguishable from a missing remote.
- Warn when an EXPLICITLY configured `templateRef` points at a nonexistent file (a broken override) before degrading through the resolution chain; merely absent tier files still fall through silently per the unhappy-path contract.
- Normalize non-global farm deny patterns (re-created with /g) instead of throwing mid-scan.
- Verify package integrity end to end: `validateLearningPackage` now checks every file in the `manifest.files` inventory exists with its recorded post-scrub sha256 (unknown extra files stay tolerated per the forward-compat consumer rule), and `writeLearningPackage` additionally refuses any on-disk file the assembler did not inventory - nothing that skipped the scrub gate can ride into the shared repo.
- Assemble into a fresh staging dir every time (stale files from an earlier attempt can no longer survive into a pass-status package) and rebuild the quarantine dir fresh so it only ever contains manifest.json + scrub-report.json.
- Refuse duplicate package-relative paths across assembly inputs so a second, unapproved input can never replace already-approved bytes.
- Extend the floor for common accidental encodings: scan up to two JSON-unescape passes (single/double-stringified blobs), widen labeled-value separators to cover escaped quotes, parse cookie headers pair-by-pair (a benign first cookie no longer shields later session values), and add Authorization-Bearer / access_token / refresh_token detection.
- Make containment symlink-aware: the deepest existing ancestor of every computed write path is realpath-checked against the real root, so a pre-existing symlinked directory cannot redirect staging or destination writes outside their roots.
- Validate all repo-path key fields (surface/project/flow/domain/ticket) at assembly time too, so producers get the teaching error immediately instead of at the share step.
- `deriveTaskKey`: a punctuation-only ticket now falls back to the content-hash family key instead of producing an empty (unwritable) key.
- Fix path-traversal exposure in filesystem IO: every schema-unconstrained manifest/run field used as a path segment (surface, project, domain, flow, taskKey, ticket, packageId, harness names) is now validated by a safe-segment guard, and all computed staging/destination paths carry a containment assertion. Path-shaped values refuse write/assembly with teaching guidance and perform no IO.
- Apply resolved scrub configuration during assembly: `LearningPackageInput.scrub` plumbs farm/personal `extraDenyPatterns` and `allowWalletAddresses` into the gate (UNION-only - the floor cannot be loosened).
- Close a media-mislabel gap: inputs flagged media only take the attestation-gated path for actual media formats; text-eligible or unknown extensions flagged media are refused (`disallowed-type`) instead of bypassing the byte-level floor scan.
- Make repo writes recoverable: `writeLearningPackage` now requires a clean destination tree, rolls back the package copy and index appends on any mid-write failure (wrapped error with recovery guidance), and respects destination-repo git hooks (dropped `--no-verify` - a rejecting hook surfaces as a rolled-back failure).
- Add optional `grade.json` support (spec 2026-07-13 additive): `ArtifactPaths.gradeJson` copies the run's canonical human grade verbatim (post-scrub) into the package, a new `grade.schema.json` validates it when present (tolerant of unknown fields), and index rows gain `hasGrade` + `gradeSemantic` so consumers can filter graded runs straight from the index. Absent grade = still a valid package; the scrub gate applies to grade content like any file. No schemaVersion bump.
- Add `taskKey` (cross-attempt task-family key) to `manifest.json` and the index-row schema, `deriveTaskKey` (normalized ticket, else content hash), automatic stamping during assembly (including quarantine manifests), and the `indexes/by-task/` family index. Additive per the spec changelog - no schemaVersion bump.
- Add `writeLearningPackage`: append-only git write of an assembled package plus one JSONL row per index dimension (project/domain/flow/ticket/task). A real write requires explicit per-call human approval (`consent.humanApproval: true` - manual approval forever, never sticky, never file-resolved); `dryRun: true` computes the would-write path and index rows with no destination IO. Rewrites of an existing package path are refused.
- Add the `resolve/` override engine: `resolveFile`/`resolveContent` walk `personal > domain > farm > default` first-match with full shadow recording and non-silent logging. Broken overrides warn and degrade to the shipped default (recorded in provenance), never throw - the binding unhappy-path contract.
- Add `task-io`: `extractTaskDocument` (allowlist-only normalization to `source.json`; zero-config for text/file/github sources; Jira strictly opt-in via caller field map - no Jira defaults ship) and `renderTaskMarkdown` (template resolution through the override chain with a shipped generic default template).
- Add `pr-publish`: `buildPrPackage` (pure/local PR body + evidence composition) and `publishPrEvidence` (explicit per-call consent guard enforced; dry-run upload plan; the remote transport is an honest v1 stub).
- Extend the scrub floor with cookie-header, OAuth-token, and session-token patterns; detect recovery phrases inside JSON-stringified blobs (literal `\n` separators); add UNION-only `extraDenyPatterns` (overrides can only add, never loosen) and `[REDACTED:<kind>:sha256:<12>]` in-file redaction of non-blocking secrets (emails, wallet addresses - the latter farm-configurable as public test addresses).
- Expand the adversarial scrub fixture suite (wallet fixtures, `.env` blobs, JSON-escaped SRPs, cookie/OAuth/session tokens, UNION-only assertions, redaction round-trips) and add write-IO, resolution, task-io, pr-publish, and task-key suites, including a compile-time test that a blocked `AssembleResult` cannot reach `writeLearningPackage`.
- Scaffold `@farmslot/handoff` with the Learning Package Format v1 JSON Schemas shipped as package assets and matching TypeScript types.
- Add `validateLearningPackage(dir)`: validates a package directory against the format spec — required file set, per-file schema conformance including if/then co-constraints, and the run-slug grammar.
- Add the fail-closed scrubber: positive-identification secret detection (BIP-39 recovery phrases, private keys, tokens, JWTs), file-type allowlist with omit-by-default for unscannable inputs, and `scrub-report.json` generation.
- Add `assembleLearningPackage` for the fleet layout with a single blocked-return contract and local-only quarantine of blocked assemblies.
- Fix `scrubFiles` public API: `retainedText` and `retainedMedia` are now empty on `blocked` status so raw content is never returned from a blocked outcome.
- Simplify scrubber floor to a light heuristic backstop targeting accidental secret inclusion by a cooperative producing agent; remove over-engineered decode/normalization layers; document producer-instruction contract and human approval gate as the primary controls in README.
