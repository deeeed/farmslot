// Decision cards closed in one browser close in another: a private gateway, a native session whose
// fixture runner writes real `farmslot-card` blocks, and real clicks in two separate browsers.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-card-receipt-sync.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { fixture, log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

// One title and one question for all, so no reply text can tell which card it answers.
const cards = ['first', 'second', 'third']
  .map((id) => {
    const question = { id: 'q', prompt: 'Pick', options: [{ label: 'Yes' }, { label: 'No' }] };
    const card = { version: 1, kind: 'choice', id, title: 'Ship it?', questions: [question] };
    return `\`\`\`farmslot-card\n${JSON.stringify(card)}\n\`\`\``;
  })
  .join('\n\n');
const runner = path.join(fixture.cwd, 'codex');
const emitting = readFileSync(runner, 'utf8')
  .replace('i<300;i++', 'i<1;i++')
  .replace("delta:'x'", `delta:${JSON.stringify(cards)}`);
assert.ok(emitting.includes('farmslot-card'), 'the fixture runner writes the cards');
writeFileSync(runner, emitting);

const CARDS = `all.filter(e=>e.tagName==='NATIVE-INTERACTIVE-CARD')`;
const inCard = (index, find) => `(()=>{const c=${CARDS}[${index}];
  return c&&[...c.renderRoot.querySelectorAll('button')].find(e=>${find});})()`;
const phases = (expected, label, drive) =>
  drive.reach((state) => state.cards.join() === expected, label);

await runProof(
  'apps/command-center/scripts/session-rollover-proof-fixture.mts',
  `return {cards:${CARDS}.map(e=>e.phase)};`,
  async ({ call, create, page, drive, signIn, token }) => {
    const { session } = await until(() => create(), 'session', 60_000);
    const target = { sessionId: session.id, executionNodeId: 'local' };
    await call('native.session.send', {
      ...target,
      commandId: crypto.randomUUID(),
      text: 'show the cards',
    });
    const route = `#native?sessionId=${session.id}&executionNodeId=local`;
    const other = await signIn(token);
    await resize(other.page, 390, 844, true);
    await Promise.all([open({ page }, route), open(other, route)]);
    await phases('open,open,open', 'desktop shows three open cards', drive);
    await phases('open,open,open', 'phone shows three open cards', other.drive);

    await drive.click(inCard(0, `e.dataset.testid==='interactive-card-dismiss'`));
    await phases(
      'dismissed,open,open',
      'Dismiss on the desktop closes the phone card',
      other.drive,
    );
    log('dismiss', 'desktop -> phone');

    await other.drive.click(inCard(1, `e.textContent.trim().startsWith('Yes')`));
    await other.drive.click(inCard(1, `e.dataset.testid==='interactive-card-submit'`));
    await phases(
      'dismissed,submitted,open',
      'an answer on the phone closes the desktop card',
      drive,
    );
    log('answer', 'phone -> desktop');
    await drive.shot('desktop');
    await other.drive.shot('phone');

    const { cardReceipts } = await call('native.session.cardReceipts.get', target);
    assert.deepEqual(
      Object.values(cardReceipts).map((receipt) => receipt.phase),
      ['dismissed', 'submitted'],
    );
    return { cardReceipts };
  },
);
