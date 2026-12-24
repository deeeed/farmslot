# Recipe evidence class

Part of the [recorded run evidence specification](recorded-run-evidence.md).

The engine derives an `evidenceClass` for each claim from the assertions that
executed, so a verdict never hides what kind of proof it rests on:

| `evidenceClass`     | The claim's executed assertions observed                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `observed_behavior` | The UI: a `ui.*` action or an app's own `*.ui.*` query                                                |
| `controlled_probe`  | A scripted read: a shell command, a file or log, or another app query                                 |
| `tests_only`        | An automated test run, or a file or log read after any test command ran                               |
| `unverified`        | Nothing that shows the behavior: a required check never ran, or the only observation was `app.status` |

The trace does not record which command wrote a file or log. One read after a test command
therefore counts as test output, even when something else wrote it.

The weakest required check decides, a parent takes the weakest class of its children, and a
QA criterion the weakest of its cases. A shell or test fallback therefore never reads as
`observed_behavior`. `review` claims have no class. `unverified` proof is `missing`, never `proven`; the other classes do not change the verdict.
Runs record `proofInferenceVersion` 4 from this rule on, and must state the derived class.
Older packages keep their verdicts and stay valid without one. A criterion with no class reads
"Proven", not "Proven in app". A run refuses, before it starts, a claim that only `app.status` backs, in any
proof mode. A visual or mixed claim the UI cannot show stays unverified with its real blocker.
