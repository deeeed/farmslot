/** The No recipes choice over DOM stand-ins; it does not prove native layout. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { evalNoRecipesProblem } from '@farmslot/protocol';

interface Props {
  children?: React.ReactNode;
  testID?: string;
  disabled?: boolean;
  accessibilityState?: { checked?: boolean };
  onPress?: () => void;
}
let press: (() => void) | undefined;
mock.module('react-native', {
  namedExports: {
    Text: ({ children }: Props) => React.createElement('span', null, children),
    View: ({ children }: Props) => React.createElement('div', null, children),
    Pressable: ({ children, testID, disabled, accessibilityState, onPress }: Props) => {
      press = disabled ? undefined : onPress;
      return React.createElement(
        'button',
        { 'data-testid': testID, disabled, 'aria-checked': accessibilityState?.checked },
        children,
      );
    },
    StyleSheet: { create: (sheet: unknown) => sheet, hairlineWidth: 1 },
    Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios },
  },
});

test('No recipes toggles, is off limits under proof, and can still be turned off there', async () => {
  const { NoRecipesChoice } = await import('./components/NoRecipesChoice');
  const presses: string[] = [];
  const render = (selected: boolean, profiles: Array<'fix-bug' | 'proof'>) =>
    renderToStaticMarkup(
      React.createElement(NoRecipesChoice, {
        id: 'arm-1',
        selected,
        problem: evalNoRecipesProblem(profiles.map((taskProfile) => ({ taskProfile }))),
        busy: false,
        onToggle: () => presses.push(profiles.join()),
      }),
    );
  assert.match(render(false, ['fix-bug']), /aria-checked="false".*blind capsule/);
  press?.();
  assert.deepEqual(presses, ['fix-bug']);
  assert.match(render(false, ['fix-bug', 'proof']), /disabled="".*only output of a proof trial/);
  assert.equal(press, undefined);
  assert.doesNotMatch(render(true, ['proof']), /disabled/);
  assert.ok(press);
});
