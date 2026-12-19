---
title: Evidence Viewer
---

# Evidence Viewer

`farmslot recipe bundle` freezes one finished recipe run as a static page. From a folder or a web host, a reviewer needs only a browser: no gateway, no account, no JavaScript.

```sh
farmslot recipe bundle <run-dir> \
  --repo acme/notes --pr 412 --base <sha> --head <sha> \
  --ask-file task.md --out ./evidence
```

The page shows each acceptance criterion with its verdict, cases, stills and clips, then the run's steps, the bundle JSON and what a pull request comment would show. One failed case fails its criterion, and the case counts stay beside the verdict.

The output is content-addressed. The same run with the same options gives the same bundle id, and any change to a verdict, an image or the head commit gives a new one.

```text
blobs/sha256/<hex>          stills and clips
bundles/<hex>/bundle.json   the data
bundles/<hex>/index.html    the page
```

## Modes

| mode     | contains                                                                         |
| -------- | -------------------------------------------------------------------------------- |
| `stills` | WebP stills. The default.                                                        |
| `clips`  | Stills, and one H.264 clip per case, at most 20 s and 4 MB each. Needs `ffmpeg`. |
| `off`    | Nothing is bundled or sent. Set it in project config.                            |

Stills come from PNG captures, or from WebP captures without metadata or animation. Anything else is left out and noted.

A bundle holds at most 40 MB, its JSON included. Over that, clips are dropped before stills, and each drop is noted on its case. A verdict is never dropped.

## Publishing

`--publish` sends the page to the sink the project's `project.json` names:

```json
{
  "evidence": {
    "publish": {
      "mode": "stills",
      "tier": "org",
      "sink": { "kind": "http", "url": "https://artifacts.example.com/evidence" },
      "credential": "evidence-writer"
    }
  }
}
```

| sink         | stores in                                                                                   | tiers           |
| ------------ | ------------------------------------------------------------------------------------------- | --------------- |
| `local-drop` | The folder `dir`, or Farmslot Drops when there is no `dir`. Drops takes `org` stills only.  | `public`, `org` |
| `http`       | Any service that takes `PUT` and answers `HEAD` with a bearer credential.                   | `public`, `org` |
| `s3`         | AWS S3, Cloudflare R2 or MinIO. The host program supplies the client; the CLI has none yet. | `public`, `org` |

A Farmslot Drops link opens for people who can reach your gateway. For reviewers outside it, use a folder, `http` or `s3`.

`credential` is a name, never a secret. The CLI reads the secret from `FARMSLOT_EVIDENCE_TOKEN_<NAME>`, with the name in capitals and other characters as `_`: `evidence-writer` is `FARMSLOT_EVIDENCE_TOKEN_EVIDENCE_WRITER`.

Publishing the same bundle again uploads only what the sink has lost. Farmslot Drops is the exception: it stores the page again under the same link.

The tier records who may read the page. Farmslot does not check readers; the host you publish to does. A `public` page is opened once without a login, and the command fails if that does not work. For `org`, open the link yourself the first time. A `public` page from a repository that is private, or whose visibility is not stated with `--repo-visibility`, fails unless the project sets `allowPublicFromPrivate: true`.

## Privacy

Every string is scrubbed. A credential, an absolute local path, a gateway URL or the address of a gateway in your CLI profiles refuses the bundle, and known names, emails and machine names are redacted. Images and video are not scanned: a recipe that shows a secret on screen should run with mode `off`, which also stops `--out`.

## In code

`@farmslot/evidence-viewer` exports `renderEvidenceReviewPage`, `publishEvidence` and `createEvidencePublisher`. `@farmslot/protocol` exports the `EvidenceReviewBundle` type with `assertEvidenceReviewBundle`, and `@farmslot/adapter-sdk/evidence` exports `buildEvidenceReviewBundle`.
