import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

import { CopyViewLink } from './copy-view-link.js';

test('copy-view-link keeps feedback on one ellipsized line with a full title tooltip', () => {
  const css = String(CopyViewLink.styles);
  const hostRule = css.match(/:host\s*\{([^}]*)\}/)?.[1] ?? '';
  const spanRule = css.match(/\bspan\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.ok(hostRule.includes('min-width: 0'), ':host needs min-width: 0');
  for (const declaration of [
    'overflow: hidden',
    'text-overflow: ellipsis',
    'white-space: nowrap',
  ]) {
    assert.ok(spanRule.includes(declaration), `copy-view-link span needs ${declaration}`);
  }

  const el = new CopyViewLink();
  const message = "Error invoking remote method 'desktop:copy-current-link': failed";
  (el as unknown as { feedback: string }).feedback = message;
  const rendered = litText(el.render());
  assert.match(rendered, /role="status"/);
  assert.ok(rendered.includes(message));
  assert.match(rendered, /title=/);
});
