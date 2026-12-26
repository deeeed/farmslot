import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadOtaChanges } from './load-ota-changes.cjs';
import {
  buildManualWhatsNewPayload,
  evaluateWhatsNewPrompt,
  extractOtaReleaseNotes,
  type WhatsNewPersistedState,
  type WhatsNewRuntimeContext,
} from './release-notes';

const NATIVE_NOTES = { version: '0.17.0', date: '2026-12-20', items: ['Native highlight'] };

function withChangesDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-ota-delta-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFragment(dir: string, name: string, bullets: string[], epochSeconds: number): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bullets.map((bullet) => `- ${bullet}\n`).join(''));
  fs.utimesSync(file, epochSeconds, epochSeconds);
}

function otaRuntime(changesDir: string, updateId: string): WhatsNewRuntimeContext {
  return {
    appVersion: '0.17.0',
    isEmbeddedLaunch: false,
    currentUpdateId: updateId,
    createdAt: '2026-12-26T07:53:57.743Z',
    otaReleaseNotes: loadOtaChanges(changesDir),
    nativeReleaseNotes: NATIVE_NOTES,
  };
}

test('three OTAs over a 200+ item bundle show only new items, newest first, with no evicted repeats', () => {
  withChangesDir((dir) => {
    for (let i = 0; i < 110; i += 1) {
      const name = `feat-${String(i).padStart(3, '0')}.md`;
      writeFragment(dir, name, [`Feature ${i} first`, `Feature ${i} second`], 1_000 + i);
    }

    let persisted: WhatsNewPersistedState = {
      seenVersion: '0.17.0',
      seenUpdateId: null,
      seenOtaItemIds: [],
      lastOtaItemIds: [],
    };
    const launch = (updateId: string): string[] => {
      const runtime = otaRuntime(dir, updateId);
      const result = evaluateWhatsNewPrompt(persisted, runtime);
      assert.equal(result.action, 'show');
      persisted = result.onDismissState;
      assert.deepEqual(evaluateWhatsNewPrompt(persisted, runtime), { action: 'none' });
      return result.payload.items;
    };

    assert.equal(launch('ota-1').length, 220);

    // Names sort before and after the existing fragments; only the time decides the order.
    writeFragment(dir, 'aaa-second.md', ['Second OTA older'], 5_000);
    writeFragment(dir, 'zzz-second.md', ['Second OTA newer'], 5_001);
    assert.deepEqual(launch('ota-2'), ['Second OTA newer', 'Second OTA older']);

    // Settings then opens on that same delta.
    const manual = buildManualWhatsNewPayload(otaRuntime(dir, 'ota-2'), persisted);
    assert.deepEqual(manual?.sections?.[0], {
      title: 'Latest OTA update',
      items: ['Second OTA newer', 'Second OTA older'],
    });

    // A removed fragment leaves the bundle, so its IDs are pruned from storage.
    fs.rmSync(path.join(dir, 'feat-000.md'));
    writeFragment(dir, 'mmm-third.md', ['Third OTA'], 6_000);
    assert.deepEqual(launch('ota-3'), ['Third OTA']);
    assert.deepEqual(
      [...persisted.seenOtaItemIds].sort(),
      loadOtaChanges(dir)
        .map((item) => item.id)
        .sort(),
    );
  });
});

test('an install that already lost seen IDs to the old 100-item limit does not replay old notes', () => {
  withChangesDir((dir) => {
    for (let i = 0; i < 100; i += 1) {
      const name = `feat-${String(i).padStart(3, '0')}.md`;
      // Scattered times: the evicted names are not simply the oldest notes.
      writeFragment(dir, name, [`Feature ${i} a`, `Feature ${i} b`], 1_000 + ((i * 37) % 100));
    }
    // The old version listed the notes by file name and kept the last 100 IDs.
    const byName = loadOtaChanges(dir).sort((a, b) =>
      a.text.localeCompare(b.text, 'en', { numeric: true }),
    );
    const persisted: WhatsNewPersistedState = {
      seenVersion: '0.17.0',
      seenUpdateId: 'ota-old',
      seenOtaItemIds: byName.slice(-100).map((item) => item.id),
      lastOtaItemIds: [],
    };
    const old = new Set(byName.map((item) => item.id));

    writeFragment(dir, 'aaa-new.md', ['New note'], 5_000);
    const result = evaluateWhatsNewPrompt(persisted, otaRuntime(dir, 'ota-new'));
    assert.equal(result.action, 'show');
    assert.equal(result.payload.items[0], 'New note');
    assert.ok(result.payload.otaItemIds.filter((id) => old.has(id)).length <= 4);
    assert.equal(result.onDismissState.seenOtaItemIds.length, 201);
  });
});

test('loadOtaChanges sorts by last commit time, then mtime for uncommitted files, then name', () => {
  withChangesDir((root) => {
    const git = (args: string[], epochSeconds = 0) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: root,
        stdio: 'pipe',
        env: { ...process.env, GIT_COMMITTER_DATE: `${epochSeconds} +0000` },
      });
    // Nested like the real checkout: git prints paths from the repository root by default.
    const dir = path.join(root, 'apps', 'companion', '.changes');
    fs.mkdirSync(dir, { recursive: true });
    const commit = (epochSeconds: number) => {
      git(['add', '.']);
      git(['commit', '-q', '--no-verify', '--no-gpg-sign', '-m', 'notes'], epochSeconds);
    };
    git(['init', '-q']);

    // The mtimes run against the commit times, as after a fresh clone.
    writeFragment(dir, 'a-old.md', ['Old'], 9_000);
    writeFragment(dir, 'd-reworked.md', ['Reworked'], 8_000);
    commit(1_700_000_000);
    writeFragment(dir, 'c-tie.md', ['Tie C'], 7_000);
    writeFragment(dir, 'b-tié.md', ['Tie B'], 6_000);
    commit(1_700_000_100);
    writeFragment(dir, 'd-reworked.md', ['Reworked', 'Reworked again'], 5_000);
    commit(1_700_000_200);
    writeFragment(dir, 'z-uncommitted.md', ['Uncommitted'], 1_700_000_150);

    assert.deepEqual(
      loadOtaChanges(dir).map((item) => item.text),
      ['Reworked', 'Reworked again', 'Uncommitted', 'Tie B', 'Tie C', 'Old'],
    );
  });
});

test('extractOtaReleaseNotes reads the EAS Android manifest shape', () => {
  // Trimmed from production Android update 01a2b157-98ef-7640-b57b-68219aaa2aab. Android hands
  // it to JS as `manifestString`, which expo-updates parses into `Updates.manifest`.
  const note = { id: 'feat-3020-followups-and-remove-clip.md:48a847e9', text: 'Drops now load.' };
  const manifestString = JSON.stringify({
    id: '01a2b157-98ef-7640-b57b-68219aaa2aab',
    createdAt: '2026-12-26T07:53:57.743Z',
    runtimeVersion: '0.17.0',
    launchAsset: {},
    assets: [],
    metadata: {},
    extra: {
      expoClient: { version: '0.17.0', extra: { otaReleaseNotes: [note] } },
      eas: {},
      scopeKey: '@example/farmslot',
    },
  });
  const embeddedExtra = { otaReleaseNotes: [{ id: 'stale.md:00000000', text: 'Embedded note' }] };
  assert.deepEqual(extractOtaReleaseNotes(JSON.parse(manifestString), embeddedExtra), [note]);

  // An embedded Android launch has a bare manifest: the notes come from the app config.
  assert.deepEqual(
    extractOtaReleaseNotes({ id: 'embedded', commitTime: 1, assets: [] }, embeddedExtra),
    embeddedExtra.otaReleaseNotes,
  );
});
