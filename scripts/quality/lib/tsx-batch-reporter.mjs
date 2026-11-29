// node:test reporter for a batched run-tsx-tests invocation: one JSON line per top-level result.
// The runner keeps the line for each file it started (its name is the path it was given).
export default async function* fileResults(source) {
  for await (const event of source) {
    if (event.type !== 'test:complete' || event.data.nesting !== 0) continue;
    const { name, file, details } = event.data;
    yield `${JSON.stringify({
      name,
      file,
      ms: details.duration_ms,
      passed: details.passed,
      exitCode: details.error?.exitCode ?? null,
    })}\n`;
  }
}
