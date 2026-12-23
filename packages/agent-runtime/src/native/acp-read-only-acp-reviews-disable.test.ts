import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createAcpAdapter } from './acp.js';
import { setup, until } from './acp.test-support.js';
import { antigravityNativeAdapter } from './antigravity.js';
import { cursorNativeAdapter } from './cursor.js';
import type { NativeEventInput } from './types.js';

test('read-only ACP reviews start sandboxed with only the declared writable roots', async (t) => {
  for (const [adapter, existingLogin, sandbox] of [
    [antigravityNativeAdapter, '1', ['--sandbox']],
    [cursorNativeAdapter, '0', ['--trust', '--sandbox', 'enabled']],
  ] as const) {
    for (const review of [true, false]) {
      const f = setup();
      t.after(f.cleanup);
      const session = await adapter.start(
        {
          ...f,
          env: { ...process.env, ACP_FIXTURE_EXISTING_LOGIN: existingLogin },
          ...(review
            ? { filesystemPolicy: { readOnlyRoots: [f.cwd], writableRoots: ['/task', '/out'] } }
            : { approvalMode: 'ask' as const }),
        },
        () => {},
      );
      try {
        const argv: string[] = JSON.parse(readFileSync(join(f.cwd, 'argv'), 'utf8'));
        const writable = argv.filter((_, index) => argv[index - 1] === '--add-dir');
        assert.deepEqual(writable, review ? ['/task', '/out'] : []);
        for (const flag of sandbox) assert.equal(argv.includes(flag), review, flag);
      } finally {
        await session.close();
      }
    }
  }
});

test('ACP journals a final file diff arriving after the tool completed', async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const events: NativeEventInput[] = [];
  const session = await createAcpAdapter({
    args: () => [],
    authMethod: 'cursor_login',
    modes: ['default'],
  }).start(f, (event) => events.push(event));
  try {
    await session.send('late-file-diff', 'late');
    await until(() => events.some((event) => event.type === 'turn.completed'));
    assert.deepEqual(
      events.filter((event) => event.type === 'tool.completed').at(-1)?.tool?.diffs,
      [{ path: '/work/existing.txt', oldText: 'whole before\n', newText: 'whole after\n' }],
    );
  } finally {
    await session.close();
  }
});
