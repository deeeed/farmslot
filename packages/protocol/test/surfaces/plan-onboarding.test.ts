import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildPlanDraftPrompt,
  isPlanGuideOpen,
  Methods,
  PLAN_DESCRIPTION_MAX_LENGTH,
  PLAN_GUIDE_FIELD,
  PLAN_GUIDE_STEPS,
} from '../../src/index.js';
import { VIEW_QUERY_PARAMETERS } from '../../src/surfaces/view-links.js';

test('the plan guide has three plain-language steps', () => {
  assert.deepEqual(
    PLAN_GUIDE_STEPS.map((item) => item.step),
    [1, 2, 3],
  );
  const copy = PLAN_GUIDE_STEPS.map((item) => `${item.title} ${item.description}`).join(' ');
  assert.doesNotMatch(copy, /\b(graph|DAG|nodes?|edges?|swimlanes?|quick drop)\b/i);
});

test('the guide opens itself only when plans were read and none is active', () => {
  const auto = { choice: 'auto' as const, plansLoaded: true };
  assert.equal(isPlanGuideOpen({ ...auto, activePlans: 0 }), true);
  assert.equal(isPlanGuideOpen({ ...auto, activePlans: 2 }), false);
  assert.equal(isPlanGuideOpen({ ...auto, activePlans: 0, plansLoaded: false }), false);
  assert.equal(isPlanGuideOpen({ choice: 'closed', activePlans: 0, plansLoaded: true }), false);
  assert.equal(isPlanGuideOpen({ choice: 'open', activePlans: 2, plansLoaded: false }), true);
});

test('the guide choice is a registered Plan URL parameter that omits its default', () => {
  assert.ok(VIEW_QUERY_PARAMETERS.has(PLAN_GUIDE_FIELD.key));
  const params = new URLSearchParams();
  PLAN_GUIDE_FIELD.write(params, 'closed');
  assert.equal(params.toString(), 'guide=closed');
  PLAN_GUIDE_FIELD.write(params, 'auto');
  assert.equal(params.toString(), '');
});

test('the Co-Pilot prompt names real methods, forbids starting the plan and ends with the request', () => {
  const prompt = buildPlanDraftPrompt({ description: '  Ship the new login  ', project: 'demo' });
  const methods = [...prompt.matchAll(/`(workGraph\.\w+)`/g)].map((match) => match[1]);
  assert.deepEqual(methods, [
    Methods.WORK_GRAPH_CREATE,
    Methods.WORK_GRAPH_ADD_NODES_BATCH,
    Methods.WORK_GRAPH_UPSERT_EDGE,
  ]);
  assert.match(prompt, /do not activate, dispatch or tick/);
  assert.match(prompt, /Project: demo\nWhat I want to ship: Ship the new login$/);
  assert.match(buildPlanDraftPrompt({}), /What I want to ship: $/);
  const long = buildPlanDraftPrompt({ description: 'x'.repeat(5000) });
  assert.ok(long.endsWith(`: ${'x'.repeat(PLAN_DESCRIPTION_MAX_LENGTH)}`));
});
