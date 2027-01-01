import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import {
  BUILD_MAX_OLD_SPACE_ENV,
  buildNodeOptions,
  DEFAULT_BUILD_MAX_OLD_SPACE_MB,
} from '../lib/node-heap-options.mjs';

test('defaults to 3072 MB when NODE_OPTIONS is unset or empty', () => {
  assert.equal(buildNodeOptions({}), `--max-old-space-size=${DEFAULT_BUILD_MAX_OLD_SPACE_MB}`);
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '   ' }),
    `--max-old-space-size=${DEFAULT_BUILD_MAX_OLD_SPACE_MB}`,
  );
});

test('upgrades lower inherited --max-old-space-size forms while preserving unrelated flags and Node quoting', () => {
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-old-space-size=2048 --trace-warnings' }),
    '--trace-warnings --max-old-space-size=3072',
  );
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-old-space-size 2048 --require="/tmp/a b.js"' }),
    '--require="/tmp/a b.js" --max-old-space-size=3072',
  );
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max_old_space_size=1024' }),
    '--max-old-space-size=3072',
  );
  assert.equal(
    buildNodeOptions({
      NODE_OPTIONS: '--max-old-space-size="4096" --require=/tmp/O\'Brien.cjs',
    }),
    "--require=/tmp/O'Brien.cjs --max-old-space-size=4096",
  );
  assert.equal(
    buildNodeOptions({
      NODE_OPTIONS: '--require=/tmp/a\u00a0b.cjs --max-old-space-size=2048',
    }),
    '--require=/tmp/a\u00a0b.cjs --max-old-space-size=3072',
  );
});

test('preserves a higher inherited --max-old-space-size and resolves repeated flags by last value', () => {
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-old-space-size=4096 --trace-warnings' }),
    '--trace-warnings --max-old-space-size=4096',
  );
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-old-space-size=4096 --max-old-space-size=2048' }),
    '--max-old-space-size=3072',
  );
});

test('normalizes --max-heap-size with --max-semi-space-size and keeps explicit old-space priority in either order', () => {
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-heap-size=4096 --max-semi-space-size=16' }),
    '--max-semi-space-size=16 --max-old-space-size=4096',
  );
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-heap-size=2048 --max-semi-space-size=16' }),
    '--max-semi-space-size=16 --max-old-space-size=3072',
  );
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-old-space-size=4096 --max-heap-size=4352' }),
    '--max-old-space-size=4096',
  );
  assert.equal(
    buildNodeOptions({ NODE_OPTIONS: '--max-heap-size=4352 --max-old-space-size=4096' }),
    '--max-old-space-size=4096',
  );
});

test('normalizes --max-old-space-size-percentage against cgroup-constrained memory when bounded', () => {
  const fourGiB = 4 * 1024 * 1024 * 1024;
  const eightGiB = 8 * 1024 * 1024 * 1024;
  const sixtyFourGiB = 64 * 1024 * 1024 * 1024;
  assert.equal(
    buildNodeOptions(
      { NODE_OPTIONS: '--max-old-space-size-percentage=50' },
      { totalMemoryBytes: fourGiB, constrainedMemoryBytes: 0 },
    ),
    '--max-old-space-size=3072',
  );
  assert.equal(
    buildNodeOptions(
      { NODE_OPTIONS: '--max-old-space-size-percentage=50' },
      { totalMemoryBytes: sixtyFourGiB, constrainedMemoryBytes: 0 },
    ),
    '--max-old-space-size=32768',
  );
  assert.equal(
    buildNodeOptions(
      { NODE_OPTIONS: '--max-old-space-size-percentage=50' },
      { totalMemoryBytes: sixtyFourGiB, constrainedMemoryBytes: eightGiB },
    ),
    '--max-old-space-size=4096',
  );
  assert.equal(
    buildNodeOptions(
      {
        NODE_OPTIONS: '--max-old-space-size-percentage=50',
        [BUILD_MAX_OLD_SPACE_ENV]: '3584',
      },
      { totalMemoryBytes: fourGiB, constrainedMemoryBytes: 0 },
    ),
    '--max-old-space-size=3584',
  );
});

test('honors FARMSLOT_BUILD_MAX_OLD_SPACE_MB explicit override and rejects invalid values', () => {
  assert.equal(
    buildNodeOptions({
      NODE_OPTIONS: '--max-old-space-size=4096 --trace-warnings',
      [BUILD_MAX_OLD_SPACE_ENV]: '2560',
    }),
    '--trace-warnings --max-old-space-size=2560',
  );
  assert.equal(
    buildNodeOptions({
      NODE_OPTIONS: '--max-old-space-size=2048',
      [BUILD_MAX_OLD_SPACE_ENV]: '   ',
    }),
    '--max-old-space-size=3072',
  );
  for (const invalid of ['0', '-512', '3G', '3072M', 'abc']) {
    assert.throws(
      () => buildNodeOptions({ [BUILD_MAX_OLD_SPACE_ENV]: invalid }),
      /Invalid FARMSLOT_BUILD_MAX_OLD_SPACE_MB/,
      invalid,
    );
  }
});

test('child Node process enforces normalized heap limits without V8 conflicts', () => {
  const probe = (nodeOptions) =>
    Number(
      execFileSync(
        process.execPath,
        [
          '-e',
          'console.log(Math.round(require("node:v8").getHeapStatistics().heap_size_limit / 1048576))',
        ],
        {
          env: { ...process.env, NODE_OPTIONS: nodeOptions },
          encoding: 'utf8',
        },
      ).trim(),
    );

  const overrideOptions = buildNodeOptions({
    NODE_OPTIONS:
      '--max-old-space-size-percentage=50 --max-heap-size=4096 --max-semi-space-size=16',
    [BUILD_MAX_OLD_SPACE_ENV]: '3584',
  });
  const limitMb = probe(overrideOptions);
  assert.ok(
    limitMb >= 3584 && limitMb <= 3900,
    `expected effective heap_size_limit near 3584 MB, got ${limitMb} MB (${overrideOptions})`,
  );
});
