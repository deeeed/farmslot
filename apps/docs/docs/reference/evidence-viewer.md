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
| `off`    | Verdicts and case counts only. No still or clip is encoded or sent.              |

`--evidence off|stills|clips` sets the mode for one pull request, over the project's `evidence.publish.mode` either way. With `off`, `--out` writes `pr-proof.md` alone and `--publish` sends nothing.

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

| sink         | stores in                                                                                  | tiers           |
| ------------ | ------------------------------------------------------------------------------------------ | --------------- |
| `local-drop` | The folder `dir`, or Farmslot Drops when there is no `dir`. Drops takes `org` stills only. | `public`, `org` |
| `http`       | Any service that takes `PUT` and answers `HEAD` with a bearer credential.                  | `public`, `org` |
| `s3`         | AWS S3 by `region`, or Cloudflare R2 and MinIO by `endpoint`.                              | `public`, `org` |

A Farmslot Drops link opens for people who can reach your gateway. For reviewers outside it, use a folder, `http` or `s3`.

`credential` is a name, never a secret. Store the secret once on the machine that publishes, from a file or a pipe. It needs at least 8 characters, and so does each part between colons, or the scrubber could not recognise it. This holds for `http` and `s3` sinks alike, and a publish checks a secret from `FARMSLOT_EVIDENCE_TOKEN_<NAME>` the same way:

```sh
farmslot credential sink evidence-writer < secret.txt
```

It is kept in your Farmslot config folder, readable by you only; `--remove` deletes it. In CI, set `FARMSLOT_EVIDENCE_TOKEN_<NAME>` instead, with the name in capitals and other characters as `_`: `evidence-writer` is `FARMSLOT_EVIDENCE_TOKEN_EVIDENCE_WRITER`. The variable wins over the file.

### S3, R2 and MinIO

```json
{
  "kind": "s3",
  "bucket": "acme-evidence",
  "endpoint": "https://<account>.r2.cloudflarestorage.com",
  "prefix": "pr/",
  "publicUrl": "https://evidence.acme.com"
}
```

- AWS takes `region` and no `endpoint`.
- `publicUrl` is where reviewers open the bucket's root; `prefix` is added to it. Set it for R2, whose S3 address always asks for a key.
- The secret is `ACCESS_KEY_ID:SECRET_ACCESS_KEY`, with `:SESSION_TOKEN` for temporary credentials.
- The key must be able to read, write and list the bucket. Without the list right S3 answers 403 for a missing object, and the command stops.

Publishing the same bundle again uploads only what the sink has lost. Farmslot Drops is the exception: it stores the page again under the same link.

The tier records who may read the page. Farmslot does not check readers; the host you publish to does. A `public` page is opened once without a login, and the command fails if that does not work. For `org`, open the link yourself the first time. A `public` page from a repository that is private, or whose visibility is not stated with `--repo-visibility`, fails unless the project sets `allowPublicFromPrivate: true`.

## In the pull request

The command prints a Markdown section for the pull request, `prSummary` with `--json`: one row per criterion with its verdict and case counts, and a link to the page. The link is left out when a reviewer could not open it: a local file, a private address or a Farmslot Drops link. Mode `off` says media is off and has no link. In `clips` mode with `gifPreview: true`, the section also shows one GIF preview, at most 8 s, 480 px wide and 2 MB, under the same rule as the link.

A farm publishes the same section. When the project declares `evidence.publish`, the publication package names the bundle, built from the selected recipe attempt and its selected captures. The bundle leaves the farm only after the operator approves that package, and the pull request gets its link then. Such a package sends nothing to `artifacts_repo`, and a change to the project's mode or tier after preparation needs a refreshed package.

## Privacy

Every string is scrubbed. A credential, an absolute local path, a gateway URL or the address of a gateway in your CLI profiles refuses the bundle, and known names, emails and machine names are redacted. Images and video are not scanned: a recipe that shows a secret on screen should run with mode `off`, which keeps the table and leaves every image out.

## In code

`@farmslot/evidence-viewer` exports `renderEvidenceReviewPage`, `publishEvidence` and `createEvidencePublisher`. `@farmslot/protocol` exports the `EvidenceReviewBundle` type with `assertEvidenceReviewBundle`, and `@farmslot/adapter-sdk/evidence` exports `buildEvidenceReviewBundle`.
