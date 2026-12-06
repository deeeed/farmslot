import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('./check-companion-structure.mjs', import.meta.url));

function makeLines(count) {
  return `${Array.from({ length: count }, (_, idx) => `export const line${idx} = ${idx};`).join('\n')}\n`;
}

test('current apps/companion passes strict structure check', () => {
  const res = spawnSync(process.execPath, [SCRIPT_PATH, '--strict', '--scope', 'all'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /companion structure \(all, strict\): ok/);
});

test('strict mode blocks new oversized (tabs) and *-panels files and blocks growth of frozen legacy files', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'companion-structure-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const companionSrc = path.join(dir, 'src');
  mkdirSync(path.join(companionSrc, 'app/(tabs)'), { recursive: true });
  mkdirSync(path.join(companionSrc, 'features/demo/components'), { recursive: true });

  const baselinePath = path.join(dir, 'large-files-baseline.json');
  writeFileSync(
    baselinePath,
    JSON.stringify({
      version: 1,
      thresholds: { code: 500, other: 1000 },
      files: {
        'apps/companion/src/app/(tabs)/legacy-tab.tsx': 700,
        'apps/companion/src/features/demo/components/legacy-panels.tsx': 900,
      },
    }),
  );

  writeFileSync(path.join(companionSrc, 'app/(tabs)/legacy-tab.tsx'), makeLines(700));
  writeFileSync(
    path.join(companionSrc, 'features/demo/components/legacy-panels.tsx'),
    makeLines(900),
  );
  writeFileSync(path.join(companionSrc, 'app/(tabs)/small-tab.tsx'), makeLines(499));
  writeFileSync(
    path.join(companionSrc, 'features/demo/components/small-panels.tsx'),
    makeLines(500),
  );

  // At frozen caps: passes with warnings
  const ok = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /WARN \[tab-route\] app\/\(tabs\)\/legacy-tab\.tsx: 700 lines/);
  assert.match(
    ok.stdout,
    /WARN \[panel\] features\/demo\/components\/legacy-panels\.tsx: 900 lines/,
  );

  // New (tabs) file > 500 LOC fails
  writeFileSync(path.join(companionSrc, 'app/(tabs)/new-bloated.tsx'), makeLines(501));
  const newTabFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(newTabFail.status, 1, 'new (tabs)/*.tsx > 500 LOC must fail');
  assert.match(newTabFail.stdout, /FAIL \[tab-route\] app\/\(tabs\)\/new-bloated\.tsx: 501 lines/);
  rmSync(path.join(companionSrc, 'app/(tabs)/new-bloated.tsx'));

  // New *-panels.tsx file > 500 LOC fails
  writeFileSync(path.join(companionSrc, 'features/demo/components/new-panels.tsx'), makeLines(501));
  const newPanelFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(newPanelFail.status, 1, 'new *-panels.tsx > 500 LOC must fail');
  assert.match(
    newPanelFail.stdout,
    /FAIL \[panel\] features\/demo\/components\/new-panels\.tsx: 501 lines/,
  );
  rmSync(path.join(companionSrc, 'features/demo/components/new-panels.tsx'));

  // Frozen legacy tab growing by +1 line fails
  writeFileSync(path.join(companionSrc, 'app/(tabs)/legacy-tab.tsx'), makeLines(701));
  const growTabFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(growTabFail.status, 1, 'frozen legacy tab growing by +1 line must fail');
  assert.match(
    growTabFail.stdout,
    /FAIL \[tab-route\] app\/\(tabs\)\/legacy-tab\.tsx: 701 lines \(frozen legacy cap 700/,
  );
});
