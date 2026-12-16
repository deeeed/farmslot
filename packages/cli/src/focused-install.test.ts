import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('@farmslot/cli declares @farmslot/skills, which agent-runtime resolves at runtime', () => {
  // agent-runtime resolves @farmslot/skills without declaring it (that would be a cycle), so a
  // focused `@farmslot/cli` install only contains it when the CLI declares it.
  const manifest: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const dependencies =
    typeof manifest === 'object' && manifest !== null && 'dependencies' in manifest
      ? manifest.dependencies
      : undefined;
  assert.ok(typeof dependencies === 'object' && dependencies !== null);
  assert.ok('@farmslot/agent-runtime' in dependencies);
  assert.ok('@farmslot/skills' in dependencies);
});
