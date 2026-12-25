import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { colors } from '../../styles/theme-tokens.js';
import { cssDeclarations } from '../../testing/css-rules.js';
import { litText } from '../../testing/lit-text.js';

mock.module('../../gateway-client.js', {
  namedExports: { gateway: { connectionState: 'disconnected' } },
});
mock.module('../../resource-cache.js', {
  namedExports: { getResourceNativeOwnerId: () => undefined },
});
mock.module('../../state.js', {
  namedExports: {
    getState: () => ({ workGraphs: [], runs: [], backlogItems: [] }),
    subscribe: () => () => undefined,
  },
});
mock.module('../shared/resource-query-controller.js', {
  namedExports: {
    ResourceQueryController: class {
      state = { status: 'loading' };
    },
  },
});
const { NativeLivePlanDrawer } = await import('./native-live-plan-drawer.js');

test('only linked Live Plan rows react to hover and focus; static rows and the goal do not', () => {
  const css = litText(new NativeLivePlanDrawer().render());
  assert.equal(
    cssDeclarations(css, '.live-plan-drawer .live-plan-row .live-plan-open:hover').background,
    colors.bgCardHover,
  );
  assert.ok(
    cssDeclarations(css, '.live-plan-drawer .live-plan-row .live-plan-open:focus-visible').outline,
  );
  assert.deepEqual(cssDeclarations(css, '.live-plan-row:hover'), {});
  assert.deepEqual(cssDeclarations(css, '.live-plan-row:focus-visible'), {});
});
