# Targets that cannot record video

Part of the [recorded run evidence specification](recorded-run-evidence.md).

A provider MAY set
`recording.unsupportedReason` when the assigned target has no video recorder, such
as a physical iOS device. The run's invocation keeps that declaration as
`recordingUnsupportedReason`, and claim derivation reads it there. A UI recipe then runs without video and its ledger
records `not-required` with a non-empty reason: the caller's own reason for turning
recording off, else the provider's. Explicit full-run video on that target fails.
On such a run a passing visual or mixed claim outside recording is
`awaiting-review` instead of `weak` when its `evidence` holds at least one retained
`screenshot` artifact. Without one it stays `weak`. The screenshot makes the claim
reviewable and never proves it.

These targets have no recorder stills, so the recipe takes the screenshot. Name the
claim on the capture node: `{ "action": "ui.screenshot", "ac": "AC-1" }`. The claim's
`evidence` then lists that file. A capture with
`role: "before"` does not count, nor does a templated `ac` or `role`, which cannot be
checked against the retained recipe.

Everywhere else missing video stays `weak`, whatever screenshots exist:
`explicit-off`, `incomplete` and `failed` recordings, and a recipe without UI nodes,
where any caller can turn recording off and still be `not-required`.

A person, delegated service or pipeline reviewer then confirms or rejects the claim.
The judgment binds the screenshot's path and digest with empty `moments`. A receipt
with neither a moment nor a digested file qualifies nothing, and neither does a
judgment stored in the package itself. Validation refuses a package whose stored
evidence files differ from the ones its execution bound to the claim.
