import assert from 'node:assert/strict';
import test from 'node:test';

import { Command } from 'commander';

import { Methods, type ProjectIntegrationMaturityResult } from '@farmslot/protocol';

import { stripAnsi } from '../colors.js';
import type { OutputContext } from '../output.js';

import { formatProjectMaturityReport, runProjectMaturityCommand } from './project-maturity.js';

function sampleResult(): ProjectIntegrationMaturityResult {
  return {
    generatedAt: '2026-12-03T00:00:00.000Z',
    summary: {
      totalProjects: 2,
      byLevel: { L1: 0, L2: 1, L3: 0, L4: 1, L5: 0 },
    },
    projects: [
      {
        project: 'farmslot-farm',
        level: 4,
        levelLabel: 'L4 Retros',
        boundSlots: 3,
        enabledSlots: 3,
        localCheckoutsInspected: 1,
        summary: { ready: 5, partial: 1, missing: 0, unknown: 0 },
        checks: [
          {
            id: 'hooks-slots',
            label: 'Hooks & Slots',
            shortLabel: 'Hooks',
            targetLevel: 1,
            status: 'ready',
            summary: 'ok',
            present: ['project.json valid'],
            missing: [],
          },
          {
            id: 'recipes',
            label: 'Executable Recipes',
            shortLabel: 'Recipes',
            targetLevel: 2,
            status: 'ready',
            summary: 'ok',
            present: [],
            missing: [],
          },
          {
            id: 'templates-gate',
            label: 'Templates & Gate',
            shortLabel: 'Templates',
            targetLevel: 3,
            status: 'ready',
            summary: 'ok',
            present: [],
            missing: [],
          },
          {
            id: 'debrief-retros',
            label: 'Debrief / Retros',
            shortLabel: 'Debrief',
            targetLevel: 4,
            status: 'ready',
            summary: 'ok',
            present: [],
            missing: [],
          },
          {
            id: 'learnings',
            label: 'Learnings v1',
            shortLabel: 'Learnings v1',
            targetLevel: 5,
            status: 'partial',
            summary: 'missing knowledge_destination',
            present: ['# Learnings v1'],
            missing: ['vars.knowledge_destination'],
          },
          {
            id: 'skills-docs',
            label: 'Repo Docs & Skills',
            shortLabel: 'Docs/Skills',
            targetLevel: 5,
            optional: true,
            status: 'ready',
            summary: 'ok',
            present: [],
            missing: [],
          },
        ],
        nextSteps: ['Complete L5 learnings loop: configure vars.knowledge_destination.'],
      },
      {
        project: 'mobile-app',
        level: 2,
        levelLabel: 'L2 Recipes',
        boundSlots: 2,
        enabledSlots: 1,
        localCheckoutsInspected: 0,
        summary: { ready: 2, partial: 1, missing: 2, unknown: 1 },
        checks: [
          {
            id: 'hooks-slots',
            label: 'Hooks & Slots',
            shortLabel: 'Hooks',
            targetLevel: 1,
            status: 'ready',
            summary: 'ok',
            present: [],
            missing: [],
          },
          {
            id: 'recipes',
            label: 'Executable Recipes',
            shortLabel: 'Recipes',
            targetLevel: 2,
            status: 'ready',
            summary: 'ok',
            present: [],
            missing: [],
          },
          {
            id: 'templates-gate',
            label: 'Templates & Gate',
            shortLabel: 'Templates',
            targetLevel: 3,
            status: 'partial',
            summary: 'missing acceptance.require',
            present: [],
            missing: ['acceptance.require'],
          },
          {
            id: 'debrief-retros',
            label: 'Debrief / Retros',
            shortLabel: 'Debrief',
            targetLevel: 4,
            status: 'missing',
            summary: 'missing debrief',
            present: [],
            missing: ['debrief.prompt_file'],
          },
          {
            id: 'learnings',
            label: 'Learnings v1',
            shortLabel: 'Learnings v1',
            targetLevel: 5,
            status: 'missing',
            summary: 'missing learnings',
            present: [],
            missing: ['# Learnings v1'],
          },
          {
            id: 'skills-docs',
            label: 'Repo Docs & Skills',
            shortLabel: 'Docs/Skills',
            targetLevel: 5,
            optional: true,
            status: 'unknown',
            summary: 'remote-only',
            present: [],
            missing: [],
          },
        ],
        nextSteps: ['Enable L3 templates & gate: configure acceptance.require.'],
      },
    ],
  };
}

test('formatProjectMaturityReport renders aligned columns, remote marker, and next steps', () => {
  const plain = stripAnsi(formatProjectMaturityReport(sampleResult()));
  assert.match(plain, /Farm Integration Maturity/);
  assert.match(plain, /L4:1\s+L2:1/);
  assert.match(
    plain,
    /PROJECT\s+LEVEL\s+SLOTS\s+HOOKS\s+RECIPES\s+TEMPLATES\s+DEBRIEF\s+LEARNINGS\s+SKILLS/,
  );
  assert.match(plain, /farmslot-farm\s+L4 Retros\s+3\s+✓ ready/);
  assert.match(plain, /mobile-app\s+L2 Recipes\s+1\/2/);
  assert.match(plain, /· remote/);
  assert.match(plain, /Next steps/);
  assert.match(plain, /Complete L5 learnings loop: configure vars\.knowledge_destination\./);
  assert.match(plain, /Enable L3 templates & gate: configure acceptance\.require\./);
});

test('formatProjectMaturityReport handles empty farm list cleanly', () => {
  const plain = stripAnsi(
    formatProjectMaturityReport({
      generatedAt: '2026-12-03T00:00:00.000Z',
      summary: {
        totalProjects: 0,
        byLevel: { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0 },
      },
      projects: [],
    }),
  );
  assert.match(plain, /No registered projects found\./);
});

test('runProjectMaturityCommand emits standard machine-mode ok and error envelopes', async () => {
  const program = new Command('farmslot').option('--json');
  const projectCmd = program.command('project');
  const maturityCmd = projectCmd.command('maturity');

  const jsonPayloads: unknown[] = [];
  const fakeOutput = {
    json: true,
    write: () => {},
    writeJson: (data: unknown) => jsonPayloads.push(data),
    error: () => {},
    failure: () => {},
  } as unknown as OutputContext;

  const calls: Array<{ method: string; params: unknown }> = [];
  await runProjectMaturityCommand({ project: 'farmslot-farm' }, maturityCmd, {
    resolveContext: () => ({
      client: {
        call: async <T>(method: string, params?: unknown) => {
          calls.push({ method, params });
          return sampleResult() as unknown as T;
        },
      } as never,
      output: fakeOutput,
    }),
  });

  assert.deepEqual(calls, [
    { method: Methods.PROJECT_INTEGRATION_STATUS, params: { project: 'farmslot-farm' } },
  ]);
  assert.equal(jsonPayloads.length, 1);
  const okEnv = jsonPayloads[0] as {
    schemaVersion: number;
    command: string;
    status: string;
    exitCode: number;
    data: ProjectIntegrationMaturityResult;
  };
  assert.equal(okEnv.schemaVersion, 1);
  assert.equal(okEnv.command, 'project.maturity');
  assert.equal(okEnv.status, 'ok');
  assert.equal(okEnv.exitCode, 0);
  assert.equal(okEnv.data.projects.length, 2);

  // Error envelope on RPC failure
  const prevExitCode = process.exitCode;
  try {
    jsonPayloads.length = 0;
    await runProjectMaturityCommand({}, maturityCmd, {
      resolveContext: () => ({
        client: {
          call: async () => {
            throw Object.assign(new Error('Project not found: nope'), { code: 'NOT_FOUND' });
          },
        } as never,
        output: fakeOutput,
      }),
    });
    assert.equal(jsonPayloads.length, 1);
    const errEnv = jsonPayloads[0] as {
      schemaVersion: number;
      command: string;
      status: string;
      exitCode: number;
      error: { code: string; message: string; userAction: string };
    };
    assert.equal(errEnv.schemaVersion, 1);
    assert.equal(errEnv.command, 'project.maturity');
    assert.equal(errEnv.status, 'error');
    assert.equal(errEnv.exitCode, 1);
    assert.equal(errEnv.error.code, 'NOT_FOUND');
    assert.match(errEnv.error.message, /Project not found/);
    assert.ok(errEnv.error.userAction.length > 0);
  } finally {
    process.exitCode = prevExitCode;
  }
});
