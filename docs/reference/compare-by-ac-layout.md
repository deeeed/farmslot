# Compare by AC: row layout and attempt selection

How Command Center and Companion lay out the rows of the
[shared comparison view](recorded-run-evidence.md#shared-comparison-view), and which recipe
attempt they show.

## Rows

`evidenceRowLayout` in the adapter SDK decides how both clients lay a row out:

- Qualified Before and After: the pair.
- Anything less: one proof card with the side, recorded clip or image that exists.
  An absent side takes no placeholder; a Before with no qualified After says so in text.
- Nothing visual: one line with the criterion, its verdict and any pending judgment.

A capture with no recorded role still shows as a criterion's proof when the claim's
`evidence` names that image, or when the run's root `evidence-manifest.json` lists it in
`standalone` with `covers` (`RunRecordedEvidenceReview.captureLinks`, limited to files of
the selected package). An After recorded for one criterion also shows as proof for the others
`covers` lists; a Before never does. That placement is display only: it gives no verdict, role or
eligibility for comparison. While no criterion has any visual, a thumbnail strip shows the
Unassigned media instead of leaving it behind its filter.

## Attempt

A frozen decision read returns `selectedRecipeRunId: null` because its media paths are
relative to the task. Clients keep the package that read served and, with nothing else to go
on, prefer the `promoted` group, which is the attempt `latest-valid-recipe-run.json` names.
Group order carries no meaning. Only an attempt someone asked for outlives a later read; an
automatic choice follows the pointer.
