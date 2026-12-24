/**
 * A test runner as its own word (not jest.config.ts), a `test` script of a package manager or
 * build tool such as `yarn test:unit` (not `testing`), or Node's own `--test` flag. Quotes count
 * as word boundaries, so `bash -lc "yarn jest"` matches.
 */
const TEST_COMMAND_RE = new RegExp(
  [
    String.raw`(?:^|[\s;&|(/"'\x60])(?:jest|vitest|mocha|ava|cypress|pytest|unittest|rspec|phpunit)(?:\.[cm]?js)?(?=$|[\s;&|)"'\x60])`,
    String.raw`\b(?:yarn|npm|pnpm|npx|bun|deno|node|turbo|nx|make|playwright|detox|go|cargo|swift|dotnet|flutter|dart|mvnw?|gradlew?|xcodebuild)\b[^|;&\n]*\s(?:--)?test(?:[:.-][\w:.-]*)?(?=$|[\s;&|)"'\x60=])`,
    String.raw`\btsx\b[^|;&\n]*\s--test(?=$|[\s"'\x60])`,
  ].join('|'),
  'u',
);

/** Whether a shell command runs an automated test suite rather than the product itself. */
export function isTestCommand(command: string): boolean {
  return TEST_COMMAND_RE.test(command);
}
