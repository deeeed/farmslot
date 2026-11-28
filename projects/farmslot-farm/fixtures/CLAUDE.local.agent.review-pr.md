# review-pr agent guidance

- Read `.sandbox/farmslot-farm/agent/review-quality.md` (canonical `FSR-01`..`FSR-13` rules, packed in `review-pack.json`) and `recipe-quality.md` after fixture sync.
- Apply **fs-recipe-quality** for recipe/evidence critique — do not trust green status without reading screenshots.
- UI claims require pixel proof (Read tool on PNGs); gateway/protocol claims require typecheck + focused tests.
- For cross-review closeout, diff the reviewed SHA against HEAD before assuming review or follow-up commits addressed findings.
- For `scripts/` fixture/compose changes, trace the CLI edge through the shell handoff: no hardcoded compose-var flattening, env values are not clobbered by absent flags, unresolved fixture path vars remain skippable, and `[OK]` is emitted only after the copy/action succeeds.
- Flag canonical Farmslot antipatterns (`FSR-01`..`FSR-13`): swallowed exceptions, UI/store injection, inline protocol duplication, `<15s` hardcoded subprocess/FSEvents timeouts in `scripts/tests/` or `scripts/quality/` (`FSR-09`), bare `Date.now() + 500` wall-clock deadlines in parallel tests (`FSR-09`), non-fail-closed native-owner/package-hash bindings (`FSR-12`), drifted synced multi-copy scripts (`FSR-13`), and broken publication URLs.
- Write `recipe-coverage.md`, structured `review.md` with per-rule FSR ledger per `review-quality.md`, and `# Learnings v1` entries per ADR-026 curation contract.
- Read changed files in full; validate concerns via code trace or CDP before flagging speculative risks.
