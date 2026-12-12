// Every shipped pack's review and review-fix templates render through the real
// gateway variable builders. A placeholder one render path does not supply
// (a worker-only variable copied into review-fix.md) fails here, not minutes
// into a live run's review step.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { collectPlaceholderTokens } from '@farmslot/protocol';
import { invalidateProjectVarsCache } from '@farmslot/slot-config';

import { farmslotRoot } from '../fleet/state.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';
import { createRun, deleteRun, updateRun } from '../runs/store.js';

import { expandReviewFixTemplate, expandReviewTemplate } from './templates.js';

function shippedPackProjects(): string[] {
  const root = farmslotRoot();
  const dirs = [path.join(root, 'projects', 'farmslot-farm')];
  const packs = path.join(root, 'packs');
  for (const pack of readdirSync(packs)) {
    const projects = path.join(packs, pack, 'projects');
    if (!existsSync(projects)) continue;
    for (const project of readdirSync(projects)) dirs.push(path.join(projects, project));
  }
  return dirs;
}

const templateDir = (dir: string) => path.join(dir, 'templates', 'worker');
const packs = shippedPackProjects();

test('the pack template sweep covers a review-fix template', () => {
  assert.ok(packs.some((dir) => existsSync(path.join(templateDir(dir), 'review-fix.md'))));
});

for (const packDir of packs) {
  const name = path.basename(packDir);
  const hasReview = existsSync(path.join(templateDir(packDir), 'review.md'));
  const hasReviewFix = existsSync(path.join(templateDir(packDir), 'review-fix.md'));
  if (!hasReview && !hasReviewFix) continue;

  test(`${name} review and review-fix templates leave no unexpanded placeholder`, async (t) => {
    // Rendered under an alias so an operator's own projects/<name> is never touched.
    const project = `.pack-review-${name}-${process.pid}`;
    const alias = path.join(farmslotRoot(), 'projects', project);
    await symlink(packDir, alias);
    invalidateProjectVarsCache(project);
    t.after(async () => {
      await rm(alias, { force: true });
      invalidateProjectVarsCache(project);
    });
    const vars = makeVars({
      projectName: project,
      remoteRepo: '/nonexistent/pack-review-repo',
      resourceVars: { port: '8061', cdp_port: '9333' },
    });

    if (hasReview) {
      const run = createRun({
        flowType: 'dev',
        mode: 'autonomous',
        project,
        ticketOrPr: 'PACK-REVIEW',
        runner: 'claude',
      });
      t.after(async () => {
        updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(run.id);
      });
      for (const depth of ['static-code', 'full-live'] as const) {
        const rendered = await expandReviewTemplate(vars, 'tasks/review', run.id, depth);
        assert.deepEqual([...collectPlaceholderTokens(rendered)], [], `review (${depth})`);
      }
    }

    if (hasReviewFix) {
      const rendered = await expandReviewFixTemplate(
        vars,
        'tasks/fix',
        makeRun({ project, slotId: vars.slotId }),
        [{ file: 'module.ts', line: 3, description: 'Synthetic finding.' }],
      );
      assert.deepEqual([...collectPlaceholderTokens(rendered)], [], 'review-fix');
      if (rendered.includes('sandbox-dev.sh'))
        assert.ok(
          rendered.includes(`${farmslotRoot()}/projects/farmslot-farm/setup/sandbox-dev.sh`),
        );
    }
  });
}
