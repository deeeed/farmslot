import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvidencePublication, EvidenceReviewBundle } from '@farmslot/protocol';

import type { ProjectVars, RawPoolJson, SlotVars } from '../core/config.js';
import type { ExecResult } from '../core/exec.js';

import {
  linkPublishedEvidence,
  type PrBodyRenderDeps,
  type PrBodyRendererConfigDeps,
  renderPrBody,
  resolvePackRenderer,
  withEvidenceSection,
} from './pr-body-render.js';
import { makeRun } from './test-fixtures.js';

async function makeTaskDir(withProse = true): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-pr-body-render-'));
  await mkdir(path.join(root, 'artifacts'), { recursive: true });
  await writeFile(path.join(root, 'task.md'), '# Task\n');
  if (withProse)
    await writeFile(path.join(root, 'artifacts', 'pr-description.md'), '## **Description**\n\nx\n');
  return root;
}

const PUBLICATION: EvidencePublication = {
  sink: 's3',
  bundleId: `sha256:${'a'.repeat(64)}`,
  reviewUrl: 'https://evidence.example/bundles/aaaa/index.html',
  bundleUrl: 'https://evidence.example/bundles/aaaa/bundle.json',
};

function evidenceBundle(): EvidenceReviewBundle {
  const check = { expectations: [], stills: [] };
  return {
    schema: 'farmslot-evidence-review-bundle-v1',
    task: { initialAsk: 'Let me clear a search.' },
    repo: { name: 'acme/notes', baseSha: '1'.repeat(40), headSha: '2'.repeat(40) },
    run: { id: 'run-1', recipe: 'Notes', endedAt: '2026-12-18T16:42:00.000Z', producer: 'test' },
    criteria: [
      {
        id: 'AC-1',
        text: 'Clear turns on.',
        registration: 'registered',
        verdict: 'failed',
        cases: [
          { id: 'web', label: 'web', verdict: 'proven', ...check },
          { id: 'mobile', label: 'mobile', verdict: 'failed', ...check },
        ],
        counts: { proven: 1, failed: 1, missing: 0, scopeReview: 0 },
      },
    ],
    story: [],
    policy: { mode: 'stills', tier: 'org' },
    redaction: { scrubber: 'test', version: 1 },
  };
}

function deps(overrides: Partial<PrBodyRenderDeps> & { calls: string[] }): PrBodyRenderDeps {
  return {
    exec: async (command) => {
      overrides.calls.push(command);
      const out = /--out '([^']+)'/.exec(command)?.[1];
      if (out) await writeFile(out, '## **Description**\n\nrendered\n');
      return { exitCode: 0, stdout: '{"status":"ok"}', stderr: '' } satisfies ExecResult;
    },
    resolveRenderer: async () => ({
      command: 'mm-harness pr-body render',
      machineEnv: { MM_HARNESS_PACKAGE_ROOT: '/opt/provider' },
    }),
    ...overrides,
  };
}

test('renderPrBody runs the pack renderer with the machine env and returns the body from a temporary --out', async () => {
  const root = await makeTaskDir();
  try {
    const calls: string[] = [];
    const outcome = await renderPrBody(
      makeRun({ taskFile: path.join(root, 'task.md'), slotId: 'macwork-mmdev-1' }),
      deps({ calls }),
    );
    assert.deepEqual(outcome, {
      rendered: true,
      command: 'mm-harness pr-body render',
      body: '## **Description**\n\nrendered\n',
    });
    assert.equal(calls.length, 1);
    const command = calls[0];
    assert.match(
      command,
      /^export MM_HARNESS_PACKAGE_ROOT='\/opt\/provider' && mm-harness pr-body render '/,
    );
    assert.ok(command.includes(`'${root}'`), 'task dir passed');
    const out = / --out '([^']+)' --json$/.exec(command)?.[1];
    assert.ok(out && !out.startsWith(root), 'renders outside the task directory');
    assert.equal(existsSync(out), false, 'temporary output removed');
    assert.equal(existsSync(path.join(root, 'artifacts', 'pr-body.md')), false);
    assert.doesNotMatch(command, /--template/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('renderPrBody surfaces string and structured renderer error messages', async () => {
  const root = await makeTaskDir();
  const message =
    'pr-description.md is missing the template section(s) ## **Changelog**; author them under those exact headings.';
  try {
    for (const error of [message, { code: 'RECIPE_ARTIFACTS_INVALID', message }]) {
      await assert.rejects(
        renderPrBody(
          makeRun({ taskFile: path.join(root, 'task.md'), slotId: 'macwork-mmdev-1' }),
          deps({
            calls: [],
            exec: async () => ({ exitCode: 1, stdout: JSON.stringify({ error }), stderr: '' }),
          }),
        ),
        /PR body render failed: pr-description\.md is missing the template section\(s\) ## \*\*Changelog\*\*/,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('renderPrBody skips runs without a task, prose, slot or pack renderer', async () => {
  const withoutProse = await makeTaskDir(false);
  const withProse = await makeTaskDir();
  try {
    const calls: string[] = [];
    assert.deepEqual(await renderPrBody(makeRun({ taskFile: null }), deps({ calls })), {
      rendered: false,
      reason: 'no-task',
    });
    assert.deepEqual(
      await renderPrBody(
        makeRun({ taskFile: path.join(withoutProse, 'task.md') }),
        deps({ calls }),
      ),
      { rendered: false, reason: 'no-prose' },
    );
    assert.deepEqual(
      await renderPrBody(
        makeRun({ taskFile: path.join(withProse, 'task.md') }),
        deps({ calls, resolveRenderer: async () => 'no-command' }),
      ),
      { rendered: false, reason: 'no-command' },
    );
    assert.equal(calls.length, 0);
    assert.equal(
      await readFile(path.join(withProse, 'artifacts', 'pr-description.md'), 'utf-8'),
      '## **Description**\n\nx\n',
    );
  } finally {
    await rm(withoutProse, { recursive: true, force: true });
    await rm(withProse, { recursive: true, force: true });
  }
});

test('renderPrBody falls back to stderr, then stdout, then the exit code for a non-JSON failure', async () => {
  const root = await makeTaskDir();
  try {
    const calls: string[] = [];
    const failing = (result: ExecResult) =>
      renderPrBody(
        makeRun({ taskFile: path.join(root, 'task.md'), slotId: 'macwork-mmdev-1' }),
        deps({ calls, exec: async () => result }),
      );
    await assert.rejects(
      failing({ exitCode: 2, stdout: '', stderr: 'usage: bad flag\n' }),
      /PR body render failed: usage: bad flag$/,
    );
    await assert.rejects(
      failing({ exitCode: 2, stdout: 'plain text\n', stderr: '' }),
      /PR body render failed: plain text$/,
    );
    await assert.rejects(
      failing({ exitCode: 3, stdout: '', stderr: '' }),
      /PR body render failed: exit 3$/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('renderPrBody skips a run without a slot through the real pack lookup', async () => {
  const root = await makeTaskDir();
  try {
    assert.deepEqual(
      await renderPrBody(makeRun({ taskFile: path.join(root, 'task.md'), slotId: null })),
      {
        rendered: false,
        reason: 'no-slot',
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function rendererConfig(
  local: boolean,
  pools: RawPoolJson[],
  provider = true,
): PrBodyRendererConfigDeps {
  return {
    loadSlotVars: async (): Promise<SlotVars> => ({
      slotId: 'fixture-slot',
      machine: local ? 'controller' : 'worker',
      platform: 'headless',
      host: local ? 'localhost' : 'worker.invalid',
      sshUser: 'fixture',
      osType: 'darwin',
      claudePath: '',
      codexPath: '',
      opencodePath: '',
      cursorPath: '',
      grokPath: '',
      dispatchCmd: '',
      recycleCmd: '',
      repo: '/repo',
      session: 'fixture-session',
      slotMode: 'dispatch',
      slotEnabled: true,
      sshTarget: '',
      remoteRepo: '/repo',
      projectName: 'example',
      resourceVars: {},
      machineEnv: {
        PROVIDER_ROOT: local ? '/host/provider' : '/worker/provider',
        PRIVATE_NODE_ENV: 'worker-only',
      },
    }),
    loadProjectVars: async (): Promise<ProjectVars> => ({
      projectName: 'example',
      projectConfig: '/pack/project.json',
      projectFixturesDir: '/pack/fixtures',
      projectTemplatesDir: '/pack/templates',
      runtimeDir: '.agent',
      artifactDir: '.task',
      projectJson: {
        vars: { pr_body_cmd: 'node "$PROVIDER_ROOT/cli.mjs" pr-body render' },
        ...(provider
          ? { recipe: { provider: { module: 'example/provider', root: { env: 'PROVIDER_ROOT' } } } }
          : {}),
      },
    }),
    readPools: () => pools,
  };
}
const hostPool = (root?: string): RawPoolJson => ({
  project: 'example',
  platform: 'headless',
  os: 'darwin',
  ssh_user: 'fixture',
  host: 'localhost',
  machine: 'controller',
  slots: [],
  ...(root ? { env: { PROVIDER_ROOT: root } } : {}),
});

test('remote pack rendering uses the host pool root and excludes remote node environment', async () => {
  const result = await resolvePackRenderer(
    makeRun({ slotId: 'worker-slot' }),
    rendererConfig(false, [
      hostPool('/host/provider'),
      { ...hostPool('/worker/provider'), host: 'worker.invalid', machine: 'worker' },
    ]),
  );
  assert.ok(typeof result !== 'string');
  assert.deepEqual(result.machineEnv, {
    PROVIDER_ROOT: '/host/provider',
  });
});

test('local rendering keeps its validated local pool environment', async () => {
  const result = await resolvePackRenderer(
    makeRun({ slotId: 'host-slot' }),
    rendererConfig(true, []),
  );
  assert.ok(typeof result !== 'string');
  assert.equal(result.machineEnv?.PROVIDER_ROOT, '/host/provider');
});

test('declared provider rendering refuses missing or conflicting host roots before command execution', async () => {
  for (const pools of [[], [hostPool()], [hostPool('/host/one'), hostPool('/host/two')]]) {
    await assert.rejects(
      resolvePackRenderer(makeRun({ slotId: 'worker-slot' }), rendererConfig(false, pools)),
      /one gateway-host provider root/,
    );
  }
  const plain = await resolvePackRenderer(
    makeRun({ slotId: 'worker-slot' }),
    rendererConfig(false, [], false),
  );
  assert.ok(typeof plain !== 'string');
  assert.equal(plain.machineEnv, undefined);
});

test('renderPrBody adds the criteria table and the review link after the pack text', async () => {
  const root = await makeTaskDir();
  try {
    const run = makeRun({ taskFile: path.join(root, 'task.md'), slotId: 'macwork-mmdev-1' });
    const evidence = { bundle: evidenceBundle(), publication: PUBLICATION };
    const outcome = await renderPrBody(run, deps({ calls: [] }), evidence);
    assert.equal(
      outcome.body,
      [
        '## **Description**',
        '',
        'rendered',
        '',
        '## Evidence review',
        '',
        '**1 failed** at `222222222222`',
        '',
        '| AC | Criterion | Verdict | Cases |',
        '| --- | --- | --- | --- |',
        '| AC-1 | Clear turns on. | ❌ failed | 1 proven, 1 failed |',
        '',
        `[Open Evidence Review](${PUBLICATION.reviewUrl})`,
        '',
      ].join('\n'),
    );
    const local = await renderPrBody(run, deps({ calls: [] }), {
      ...evidence,
      publication: { ...PUBLICATION, reviewUrl: `file://${root}/index.html` },
    });
    assert.match(local.body!, /AC-1/);
    assert.ok(!local.body!.includes(root), 'a local page is never linked');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publication swaps only the approved evidence table for the linked one', () => {
  const bundle = evidenceBundle();
  const approved = withEvidenceSection('## Summary\n\nx', { bundle, runPassed: false });
  assert.ok(!approved.includes('Open Evidence Review'), 'no link before publication');
  assert.match(approved, /The recipe run failed/);
  const published = linkPublishedEvidence(`${approved}\n<!-- provenance -->`, {
    bundle,
    runPassed: false,
    publication: PUBLICATION,
  });
  assert.ok(published.startsWith('## Summary\n\nx\n\n## Evidence review'));
  assert.ok(
    published.endsWith(`[Open Evidence Review](${PUBLICATION.reviewUrl})\n\n<!-- provenance -->`),
  );
  assert.match(published, /The recipe run failed/);
  // A body that does not carry exactly the approved table is never rewritten.
  const tampered = approved.replace('1 proven, 1 failed', '2 proven');
  assert.throws(
    () => linkPublishedEvidence(tampered, { bundle, runPassed: false, publication: PUBLICATION }),
    /does not carry its evidence table/,
  );
  assert.throws(
    () =>
      linkPublishedEvidence(`${approved}\n${approved}`, {
        bundle,
        runPassed: false,
        publication: PUBLICATION,
      }),
    /does not carry its evidence table/,
  );
});
