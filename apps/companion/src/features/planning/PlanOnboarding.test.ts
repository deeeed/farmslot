import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildPlanDraftPrompt, PLAN_GUIDE_STEPS } from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

const rendered = new Map<string, PrimitiveProps>();
function primitive(tag: string) {
  return (props: PrimitiveProps) => {
    if (props.testID) rendered.set(props.testID, props);
    return React.createElement(tag, {}, props.children);
  };
}

let guideParam: 'auto' | 'open' | 'closed' = 'auto';
const pushed: { pathname: string; params: { handoffId: string } }[] = [];
const connection = { profileId: 'p', gatewayUrl: 'ws://gw', principalId: 'me', authorityEpoch: 1 };

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});
mock.module('../../components/view-state', {
  namedExports: {
    useViewChoice: () => [
      guideParam,
      (next: typeof guideParam) => {
        guideParam = next;
      },
    ],
  },
});
mock.module('../../store/connection', {
  namedExports: { useConnectionStore: { getState: () => connection } },
});

async function render(options: {
  activePlans: number;
  plansLoaded?: boolean;
  connected?: boolean;
  projects?: string[];
}): Promise<string> {
  const { PlanOnboarding } = await import('./PlanOnboarding.js');
  const { usePlanOnboarding } = await import('./use-plan-onboarding.js');
  const router = { push: (route: (typeof pushed)[number]) => void pushed.push(route) };
  function Host() {
    const onboarding = usePlanOnboarding({
      router,
      activePlans: options.activePlans,
      plansLoaded: options.plansLoaded ?? true,
      selectedProjects: options.projects ?? [],
    });
    return React.createElement(PlanOnboarding, {
      open: onboarding.guideOpen,
      connected: options.connected ?? true,
      onToggle: onboarding.toggleGuide,
      onDraft: onboarding.draftPlan,
    });
  }
  rendered.clear();
  return renderToStaticMarkup(React.createElement(Host));
}

test('the plan guide opens by itself only when plans are loaded and none is active', async () => {
  guideParam = 'auto';
  const empty = await render({ activePlans: 0 });
  for (const step of PLAN_GUIDE_STEPS) assert.ok(empty.includes(step.title));
  assert.ok(!(await render({ activePlans: 0, plansLoaded: false })).includes('Describe the work'));
  const busy = await render({ activePlans: 2 });
  assert.ok(!busy.includes('Describe the work'));
  assert.ok(busy.includes('Draft with Co-Pilot'));
});

test('the guide toggle keeps an explicit choice in either direction', async () => {
  guideParam = 'auto';
  await render({ activePlans: 0 });
  rendered.get('companion-plan-guide-toggle')?.onPress?.();
  assert.equal(guideParam, 'closed');
  assert.ok(!(await render({ activePlans: 0 })).includes('Describe the work'));
  rendered.get('companion-plan-guide-toggle')?.onPress?.();
  assert.equal(guideParam, 'open');
  assert.ok((await render({ activePlans: 3 })).includes('Describe the work'));
});

test('Draft with Co-Pilot hands over the whole board request as an unsent draft', async () => {
  const { companionCopilotWorkspaceKey, consumeCompanionCopilotDraft } =
    await import('../../lib/copilot-handoff.js');
  await render({ activePlans: 0, projects: ['acme-mobile'] });
  rendered.get('companion-plan-draft-copilot')?.onPress?.();
  const route = pushed.at(-1);
  assert.equal(route?.pathname, '/(tabs)/copilot');
  const draft = consumeCompanionCopilotDraft(
    route!.params.handoffId,
    companionCopilotWorkspaceKey(connection),
  );
  assert.equal(draft, buildPlanDraftPrompt({ project: 'acme-mobile' }).trim());
  await render({ activePlans: 0, connected: false });
  assert.equal(rendered.get('companion-plan-draft-copilot')?.disabled, true);
});
