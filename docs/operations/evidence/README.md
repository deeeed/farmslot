# Operations Evidence Policy

Do not commit transient validation dumps, runner-probe JSON outputs, or PR screenshots to Git. Retain operational proof in CI workflow artifacts, PR descriptions, or local temp directories. This directory is gitignored by default so local probe and harness runs do not dirty working trees.

The two files retained under `adr032/` (`pr81-CROSS-REVIEW-LOOP.json` and `invalid-paths-guard-CROSS-REVIEW-LOOP.json`) serve solely as schema-validation regression fixtures for `scripts/validate-cross-review-loop-json.test.mjs`. Historical ADR-032 and ADR-054 evidence snapshots referenced in frozen ADRs remain accessible in Git history.
