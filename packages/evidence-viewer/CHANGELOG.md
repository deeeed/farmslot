# Changelog

All notable changes to `@farmslot/evidence-viewer` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.3.0 - 2027-01-01

- `farmslot recipe view` marks each recorded step on the video's scrubber. A click on a mark seeks to it, and lists the steps when several share one spot. Previous step and Next step buttons move between them.
- A subtitle over the video names the running step and its result. The Subtitles button hides it.
- On a wide window the recording no longer slides over the timeline when the page scrolls, and a tall phone recording fits the screen.
- `farmslot recipe view` prints each screenshot's intent, pass or fail, step number and duration below the image, and hides its `agent-previews` copy.

## 0.2.2 - 2026-12-29

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.33.0, @farmslot/protocol@0.100.0 release cohort.

## 0.2.1 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.32.1, @farmslot/protocol@0.99.0 release cohort.

## 0.2.0 - 2026-12-27

- New package: renders recipe run evidence, and publishes a frozen bundle as a static page with no script or form (ADR-082).
- Refuse a sink secret shorter than 8 characters, or with a shorter part between colons, also when the host supplies it without the credential store.
- Publish to AWS S3, Cloudflare R2 or MinIO without an AWS SDK. `createEvidencePublisher` no longer takes an `s3` client from the host (ADR-082).
- Refuse a malformed sink secret before any request, without quoting it.
