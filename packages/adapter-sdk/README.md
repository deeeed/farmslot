# @farmslot/adapter-sdk

The platform adapter contract for recipe harnesses. A platform adapter owns everything one
target kind needs (ports, readiness, logs, the action set, install/verify/cleanup, recording and
diagnostics), so the commands that drive it never compare adapter ids.

```ts
import { createAdapterRegistry, defineAdapter } from '@farmslot/adapter-sdk';

const web = defineAdapter({ id: 'web', sdkVersion: 1, headless: false /* … */ });
const registry = createAdapterRegistry();
registry.register(web);
registry.get('web');
```

A host extends `ProjectRuntime` with its own members and types its registry with that:
`createAdapterRegistry<HostAdapter>()`. A registry refuses a duplicate id and any adapter whose
`sdkVersion` differs from `ADAPTER_SDK_VERSION`.

Docs: https://farmslot.io/docs/reference/adapter-sdk

## Recorded evidence

`createDefaultRecipeEngine` owns recording, claim derivation and cleanup for both SDK hosts and
the recipe CLI. A provider supplies `recording.target` and an optional platform `videoRecorder`;
recipes declare expectations through `proofTargets` and node `proves`. UI recipes record by
default. State-only headless recipes acquire no recorder. Explicit recording off requires a reason.
A provider whose assigned target has no video recorder (a physical iOS device) sets
`recording.unsupportedReason`: UI recipes then run without video, their package records
`not-required` with that reason, and an explicit full-run request fails.

Hosted callers supply `recordingAdmission` once to the factory. The public
`createRuntimeCapabilityRecordingAdmission(authority, owner)` delegates to the existing runtime
capability acquire/release RPCs. The runner validates and freezes the provider target before
acquisition, then passes that same identity to capture. It releases its owned lease on stop,
cancellation or failed start, and preserves an idempotently reused lease.

`validateRecordedEvidencePackage` from `@farmslot/adapter-sdk/evidence` is portable. Readers supply
the retained recipe, execution inputs, trace, summary, claims, resolved dependencies, timelines and
actual-byte media digests. An invalid package cannot supply proof. A valid legacy package remains
explicitly untimed; validation does not invent a verdict or certify that a gate is satisfied.

Breaking migration: the engine factory/options move from `@farmslot/recipe-cli/harness` to this
package. Other supported harness exports remain. Recorder results contain ordered original
`segments`; string-prefixed device targets and the separate framed lifecycle are removed. Adopt
the typed target and shared lifecycle in one coordinated release, with no compatibility aliases.
See [ADR-062](../../docs/adr/062-recorded-run-evidence.md) and its
[specification](../../docs/reference/recorded-run-evidence.md).

## Evidence flow projection

`runEvidenceView(model, run?)` from `@farmslot/adapter-sdk/evidence` preserves the chronological
steps, criteria and player data. Its optional `flow` adds the prepared invocation tree,
execution-qualified occurrences, branch status, breadcrumbs and supplied progress. A missing or
incompatible prepared source gives `flow: null`. Unknown totals remain null. Invocation timing is absent.

Pending hosts pass the producer's existing `{tree, update}` through
`EvidenceReviewInput.pendingFlow` alongside `pendingTrace`. Completed-folder readers already
supply the retained resolution, summary and trace. Readers without producer flow data keep the
legacy evidence view.

Use `(recipeRunId, invocationId)` for tree rows and `(recipeRunId, traceIndex)` for occurrences.
Criterion occurrence bindings preserve retained-source execution identity; legacy `traceIndexes`
remain unchanged. Qualified cues use existing recording checks, and an untimed recording remains
playable without a seek cue. `updateId` is opaque snapshot equality across displayed facts, not a
cursor or evidence digest. Selection alone does not change it; changed evidence at the same trace
length does. Each source snapshot is projected once and repeated reads return detached JSON.
An idle HUD update has no terminal verdict; the root stays unknown until the summary supplies one.
Pending occurrences use only the current trace; before its first write they stay empty.
Mismatched recordings supply no cues and leave the prepared flow visible. Flow and coverage joins
are computed on demand and reused for each immutable source snapshot.

## Source layout

| path                         | owns                                                         |
| ---------------------------- | ------------------------------------------------------------ |
| `src/types.ts`               | `ProjectRuntime`, its member types and `ADAPTER_SDK_VERSION` |
| `src/registry.ts`            | `defineAdapter` and `createAdapterRegistry`                  |
| `src/engine.ts`              | Shared recipe engine factory and executable host contracts   |
| `src/recording-admission.ts` | Bridge to the existing lease authority                       |
| `src/evidence.ts`            | Portable retained-package validation                         |

## Maintenance rules

- Keep capture and verdict derivation in the shared runner; the SDK composes providers and hosts.
- No platform or product names. A behavior one platform needs becomes an optional member.
- Removing or renaming a member is a breaking change: bump `ADAPTER_SDK_VERSION`.

## Local quality

```sh
yarn workspace @farmslot/adapter-sdk quality
```

### Evidence review

The experimental `@farmslot/adapter-sdk/evidence` entry exports
`createEvidenceReviewModel`, `loadRecordingEvidenceReview` and
`readEvidenceReviewReport`, with their request/result types. Web and native review
clients use this model for claims, recipe occurrences, captions, original-media
clips, stills and bounded playback effects. They implement only transport and
rendering. `selectClaim` and `selectOccurrence` preserve missing or untimed proof;
they never write a verdict. Original `videoPath` identifies playback independently
of its digest, so equal-byte segments retain their own clocks.

The existing Node entry exports `readRecordedEvidencePackage` and its read types.
Its optional `RecordedEvidencePackageReadIO` lets a trusted host supply contained
JSON reads, a file inventory and actual-byte digests for one retained root. The
default filesystem reader and its diagnostics remain the same. Always reject
failed read checks and run `validateRecordedEvidencePackage`; a metadata snapshot
alone is not approval or publication authority.

A report model takes the existing output manifest and `OutputReviewPayload`.
`readEvidenceReviewReport` verifies the selected report bytes against that manifest
before returning text. Reviewers can open its case/check claims through the same
model. No separate QA verdict reducer or player is needed.

### Evidence bundles

`buildEvidenceReviewBundle(view, gate, options)` freezes a finished run's `RunEvidenceView` as the
portable ADR-082 bundle. It is pure: the host reads and encodes media first
(`evidenceReviewStillPaths` and `planEvidenceReviewCases` say which), and passes a text scrubber.
It refuses an unfinished run and any text that holds a credential, an absolute local path or a
gateway URL.

### Invocation timing

`runEvidenceView(model, run?)` keeps its existing evidence export and version. Prepared flow rows add optional `timing: RunEvidenceInvocationTiming`; flow also supplies `claimTimings` and `unassignedTiming` from the shared recipe-runner projection. Display each metric's qualification and preserve null unknowns. An inclusive measurement does not imply a measured self duration. Shared AC work is not split equally or charged twice within a rollup. Retained source executions keep their own identity.

The same values serve the viewer and run report. A timing-only change changes `updateId` even at unchanged trace length. Legacy Story, media files and seek cues keep their existing behavior. Hosts format the supplied projection without using media length, trace order or the current clock to guess elapsed durations.
