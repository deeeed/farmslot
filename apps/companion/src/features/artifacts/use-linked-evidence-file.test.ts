import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import type { ArtifactManifestEntry } from '../../lib/artifact-url';

let params: Record<string, string> = {};
mock.module('expo-router', { namedExports: { useLocalSearchParams: () => params } });

test('a report link opens the file of the attempt it names, never the current one', async (t) => {
  const { useLinkedEvidenceFile } = await import('./use-linked-evidence-file');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  const opened: (string | undefined)[] = [];
  const open = (entry: ArtifactManifestEntry) => opened.push(entry.recipeRunId ?? 'current');
  function Probe({ selected }: { selected: string | null }) {
    const recipeRunId = selected ?? undefined;
    useLinkedEvidenceFile([{ path: 'report.md', purpose: 'report', recipeRunId }], selected, open);
    return null;
  }
  const show = async (selected: string | null) =>
    act(async () => root.render(React.createElement(Probe, { selected })));

  // The current files are listed first; the attempts arrive later.
  params = { runId: 'r1', evidence: 'report.md', recipeRun: 'rr-1' };
  await show(null);
  await show('rr-2');
  assert.deepEqual(opened, []);
  await show('rr-1');
  assert.deepEqual(opened, ['rr-1']);

  params = { ...params, recipeRun: 'rr-2' };
  await show('rr-1');
  await show('rr-2');
  assert.deepEqual(opened, ['rr-1', 'rr-2']);

  params = { runId: 'r1', evidence: 'report.md' };
  await show(null);
  assert.deepEqual(opened, ['rr-1', 'rr-2', 'current']);
});
