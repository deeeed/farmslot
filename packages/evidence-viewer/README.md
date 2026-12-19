# `@farmslot/evidence-viewer`

Renders recipe run evidence as HTML, and publishes a frozen evidence bundle as a static page
([ADR-082](../../docs/adr/082-evidence-publication-and-review-surface.md)). Guide:
<https://farmslot.io/docs/reference/evidence-viewer>.

Two pages live here:

- `renderEvidenceReviewPage(bundle, { blobUrl })` is the published page for an
  `EvidenceReviewBundle`. It has no script, no form and no address beyond its own blobs, so it
  works with JavaScript off, from a bucket or from a folder.
- `renderRunEvidencePage` and `renderRunHistoryPage` are the local pages `farmslot recipe view`
  serves, with project templates and live updates.

`publishEvidence(bundle, blobs, publisher)` checks every blob's digest, uploads the ones the sink
lacks, then `bundle.json`, then `index.html`. Publishing the same bundle again uploads only what the
sink has lost. A `public` bundle needs `{ repoVisibility: 'public' }` or
`{ allowPublicFromPrivate: true }` as the fourth argument, and its page is opened once without a
credential. Reader access to an `org` page is not checked.

```ts
import { createEvidencePublisher, publishEvidence } from '@farmslot/evidence-viewer';
import { resolveEvidencePublishPolicy } from '@farmslot/protocol';

const policy = resolveEvidencePublishPolicy({
  publish: { sink: { kind: 'local-drop', dir: 'evidence' } },
});
const publisher = await createEvidencePublisher(policy, {
  resolveDir: (dir) => `/srv/${dir}`,
});
const { reviewUrl } = await publishEvidence(bundle, blobs, publisher);
```

## Sinks

| kind         | here                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `local-drop` | A folder, never through a symbolic link. Without `dir`, the host supplies a publisher for Farmslot Drops (`drops`). |
| `http`       | `HEAD` and `PUT` with a bearer credential. A redirect fails, so the credential never follows one.                   |
| `s3`         | AWS, R2 or MinIO. The host supplies the client as an `EvidenceObjectStore` (`s3`).                                  |

No S3 client ships here: `createEvidencePublisher` fails with `EVIDENCE_SINK_UNAVAILABLE` when the
host supplies none.

## Source layout

| path                   | owns                                                                |
| ---------------------- | ------------------------------------------------------------------- |
| `src/review-page.ts`   | The published page                                                  |
| `src/review-styles.ts` | Its stylesheet, including the CSS tabs                              |
| `src/publish.ts`       | Key layout, upload order and the publisher for each sink            |
| `src/object-store.ts`  | The `has`/`put` storage contract, with folder and HTTP stores       |
| `src/run-page.ts`      | The local run and history pages, their sections and template loader |
| `src/escape.ts`        | HTML escaping both pages use                                        |

## Maintenance rules

- The published page stays script-free. A view it cannot do in CSS belongs in Command Center.
- It renders a bundle; it never derives a verdict. The reducer lives in `@farmslot/protocol`.
- Escape every string from a bundle. Links come from `blobUrl` only.
- A credential never reaches an error message, the page or the bundle.

## Local quality

```sh
yarn workspace @farmslot/evidence-viewer quality
yarn e2e:evidence-review # records, bundles and reads a real run in headless Chrome
```
