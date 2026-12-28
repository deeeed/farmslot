---
title: Release workflow
sidebar_label: Release workflow
description: Cut, publish and ship Farmslot from GitHub Actions, with a dry run by default.
---

# Release workflow

The **Release** workflow in GitHub Actions cuts and ships hosted Command Center, the npm packages, Companion and the macOS app. Each action is a dry run until you check **execute**, and it executes only from `main`.

```bash
gh workflow run release.yml -f action=cut                  # dry run
gh workflow run release.yml -f action=cut -f execute=true  # push the release branch
```

| Action             | A dry run shows                                           | Execute does                                                                          |
| ------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `cut`              | Live release suites, then the new versions and changelogs | Pushes a release branch and links the pull request to open                            |
| `cut-companion`    | The next Companion version and changelog                  | The same, for Companion                                                               |
| `npm`              | Versions that are not on npm, and whether they pack       | Publishes them in dependency order, then waits until npm serves them                  |
| `companion-update` | The EAS Update command                                    | Updates iOS and Android over the air                                                  |
| `companion-build`  | The EAS Build command for one platform                    | Builds it. Android also goes to the internal and alpha tracks                         |
| `store-metadata`   | Whether the listing meets the store's limits              | Uploads text and screenshots. Google publishes them after review, Apple keeps a draft |
| `desktop-macos`    | An unsigned build, with its artifacts                     | Signs and notarizes the app, then publishes a `desktop-v<version>` GitHub release     |

## Ship a release

1. Run `cut` with execute. Open the pull request from the link in the run summary. A person has to open it, or CI does not start.
2. Edit the operator notes in the `release-notes.json` files, then merge. Merging deploys hosted Command Center.
3. Run `npm` with execute.

Running `npm` twice is safe. It skips versions that are already published.

`capture-helper` ships a signed macOS binary, so the workflow leaves it alone.

## Ship Companion

- **JavaScript changes only:** run `companion-update`. It reaches installs of the current version. It refuses to run, dry or not, until that version has a `companion-v<version>` tag, or when native inputs changed since the tag.
- **A new version, or native changes:** run `cut-companion`, merge its pull request, then run `companion-build` for each platform. Then tag the commit you built from as `companion-v<version>`, or updates for it stay refused. `publish-apk-release.sh` creates that tag when you publish the APK. Older installs do not get updates made for the new version.

iOS builds are not submitted. Submit the latest one from a checkout:

```bash
bash apps/companion/scripts/release/release.sh --platform ios --skip-build --skip-update --submit --execute
```

## Ship the macOS app

1. Raise `version` in `apps/command-center-desktop/package.json` and merge it. The action refuses a version that already has a `desktop-v<version>` tag.
2. Run `desktop-macos` without execute. It builds the app and checks that `Farmslot.app` bundles a working `capture-helper`.
3. Run `desktop-macos` with execute. The release gets the DMG, the ZIP and `SHA256SUMS`.

## Secrets

An action stops with the name of the missing secret before it changes anything.

| Secret                      | Needed by                                                                  |
| --------------------------- | -------------------------------------------------------------------------- |
| `NPM_FARMSLOT_TOKEN`        | `npm`                                                                      |
| `EXPO_TOKEN`                | `companion-update`, `companion-build`                                      |
| `PLAY_SERVICE_ACCOUNT_KEY`  | `companion-build` and `store-metadata` on Android                          |
| `APP_STORE_CONNECT_API_KEY` | `store-metadata` on iOS                                                    |
| `CSC_LINK`                  | `desktop-macos`: the Developer ID Application certificate, a base64 `.p12` |
| `CSC_KEY_PASSWORD`          | `desktop-macos`: the password of that certificate                          |
| `APPLE_API_KEY`             | `desktop-macos`: the contents of the App Store Connect `.p8` key           |
| `APPLE_API_KEY_ID`          | `desktop-macos`                                                            |
| `APPLE_API_ISSUER`          | `desktop-macos`                                                            |

`PLAY_SERVICE_ACCOUNT_KEY` and `APP_STORE_CONNECT_API_KEY` hold the full JSON key file.
