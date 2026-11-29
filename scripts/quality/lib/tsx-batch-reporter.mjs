// node:test reporter for a batched run-tsx-tests invocation: one JSON line when a top-level test
// starts and one when it ends. The runner keeps the lines for each file it started (its name is
// the path it was given).
export default async function* fileResults(source) {
  for await (const event of source) {
    if (event.data?.nesting !== 0) continue;
    const { name, file, details } = event.data;
    if (event.type === 'test:dequeue') yield `${JSON.stringify({ name, file, started: true })}\n`;
    if (event.type !== 'test:complete') continue;
    yield `${JSON.stringify({
      name,
      file,
      ms: details.duration_ms,
      passed: details.passed,
      exitCode: details.error?.exitCode ?? null,
      timedOut: details.error?.failureType === 'testTimeoutFailure',
    })}\n`;
  }
}
