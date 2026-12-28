# Grouped fixture spec — criteria under subheadings with authored AC labels

## Problem

Fixture for spec-lint self-tests: 3 subheadings and 14 labelled criteria.

## Non-goals

- No UI changes.

## Acceptance Criteria

### Library

AC-1: `yarn test src/trim` passes.
AC-2: `src/trim.ts` exports `trimAudio`.
AC-3: Invalid ranges reject with `RangeError`.
AC-4: `yarn typecheck` exits 0.
AC-5: `README.md` documents the options.
AC-6: No new dependency in `package.json`.

### End to end (required, on real app builds)

AC-7: The iOS app trims a clip (artifact: `artifacts/ios.mp4`).
AC-8: The Android app trims a clip (artifact: `artifacts/android.mp4`).
AC-9: The web app trims a clip (artifact: `artifacts/web.mp4`).
AC-10: Cancel leaves the source intact (recipe: `cancel.recipe.json`).
AC-11: Progress reaches 100 (recipe: `progress.recipe.json`).
AC-12: Output duration matches the range (artifact: `artifacts/duration.json`).
AC-13: A long file trims without a crash (artifact: `artifacts/long.json`).

### Finish

AC-14: Changelog entry added in `CHANGELOG.md`.
