// Raw text, highlighted and prettified, end to end: a private gateway and real clicks at 1440x900
// and 390x844. On the Drops page, beside Chat and in a run's recipe evidence: the text on screen is
// always the exact source until Prettify is on, markup in it never becomes elements or runs, and a
// log over the highlighting limit shows at once as plain text.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-raw-viewer.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import { env, log, open, resize, runProof, temporary, until } from './lib/sessions-proof-stack.mjs';

const SLOT = 'recipe-slot';
const DECIDED_SLOT = 'decided-slot';
// The run fixture keeps its project in the farm root; this one is thrown away with the proof.
env.FARMSLOT_ROOT = path.join(temporary, 'farm');
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}
env.RECIPE_PROOF_MACHINE = hostname();

const STATE = `const viewer=all.find(e=>e.tagName==='RAW-CONTENT-VIEWER'&&shown(e));
  const root=viewer?.shadowRoot;const content=root?.querySelector('[data-testid=raw-content]');
  const box=viewer?.getBoundingClientRect();
  return {shown:Boolean(viewer),host:viewer?.getRootNode().host?.tagName??'',text:content?.textContent??'',
    highlighted:Boolean(content?.hasAttribute('data-highlighted')),
    colors:new Set([...(content?.querySelectorAll('span[style]')??[])].map(e=>e.style.color)).size,
    prettify:root?.querySelector('[data-testid=raw-prettify]')?.getAttribute('aria-pressed')??null,
    elements:[...new Set([...(content?.querySelectorAll('*')??[])].map(e=>e.tagName))].filter(t=>!['PRE','CODE','SPAN'].includes(t)),
    ran:window.proofAlerts??-1,rendered:Boolean(id('drops-markdown-rendered-body')),
    hiddenPlain:all.some(e=>e.tagName==='RAW-CONTENT-VIEWER'&&!shown(e)&&!e.shadowRoot.querySelector('[data-highlighted]')),
    right:box?Math.round(box.right):0,width:innerWidth,wide:viewer?viewer.scrollWidth-viewer.clientWidth:0};`;

const ATTACK = '<script>alert(1)</script><img src=x onerror=alert(1)>';
const VALUE = {
  run: 'proof',
  steps: Array.from({ length: 12 }, (_, id) => ({ id, ok: id % 3 > 0, note: null })),
  html: ATTACK,
};
const DROPS = {
  json: {
    // A number JSON.parse would round: Prettify must not either.
    text: `{"big":12345678901234567890,${JSON.stringify(VALUE).slice(1)}`,
    pretty: JSON.stringify({ big: 0, ...VALUE }, null, 2).replace('0', '12345678901234567890'),
  },
  html: {
    text: `<!doctype html><html><body><h1>Title</h1><div class="card"><p>One</p>${ATTACK}</div></body></html>`,
    pretty: `<!doctype html>
<html>
  <body>
    <h1>Title</h1>
    <div class="card">
      <p>One</p>
      <script>alert(1)</script>
      <img src=x onerror=alert(1)>
    </div>
  </body>
</html>`,
  },
  // Windows line ends, which HTML parsing would normalize.
  crlf: {
    text: '{"a": [1,\r\n2]}\r\n',
    pretty: '{\n  "a": [\n    1,\n    2\n  ]\n}\n',
  },
  xml: {
    text: `<?xml version="1.0"?><feed><!-- note --><entry id="1"><script>alert(1)</script><img src="x" onerror="alert(1)"/></entry></feed>`,
    pretty: `<?xml version="1.0"?>
<feed>
  <!-- note -->
  <entry id="1">
    <script>alert(1)</script>
    <img src="x" onerror="alert(1)"/>
  </entry>
</feed>`,
  },
};
const MARKDOWN = `# Release notes\n\nSome **bold** text and \`code\`.\n\n- one\n- [two](https://example.com)\n\n${ATTACK}\n\n\`\`\`ts\nconst a: number = 1;\n\`\`\`\n`;
const LOG = Array.from(
  { length: 3800 },
  (_, line) =>
    `2026-12-28T10:00:00.${String(line).padStart(4, '0')}Z INFO worker <b>${line}</b> finished a step without trouble\n`,
).join('');
assert.ok(LOG.length > 300_000 && LOG.length < 500_000, String(LOG.length));

/** What must hold for every raw view, whatever it shows. */
function assertSafe(s, label) {
  assert.deepEqual([s.elements, s.ran], [[], 0], `${label}: markup stays text`);
  assert.ok(s.right <= s.width && s.wide <= 0, `${label}: fits, ${s.right} of ${s.width}`);
}

async function togglePrettify(drive, { text, pretty }, label, shotName) {
  const raw = await drive.reach((s) => s.highlighted && s.colors > 1, `${label} highlighted`);
  assert.equal(raw.text, text, `${label}: the exact source`);
  assert.equal(raw.prettify, 'false');
  assertSafe(raw, label);
  if (shotName) await drive.shot(`${shotName}-raw`);
  await drive.click("id('raw-prettify')");
  const on = await drive.reach((s) => s.prettify === 'true' && s.highlighted, `${label} on`);
  assert.equal(on.text, pretty, `${label}: laid out`);
  assertSafe(on, label);
  if (shotName) await drive.shot(`${shotName}-pretty`);
  await drive.click("id('raw-prettify')");
  const off = await drive.reach((s) => s.prettify === 'false', `${label} off`);
  assert.equal(off.text, text, `${label}: the exact source again`);
}

async function proveDrops({ page, drive }, name, ids) {
  const drop = (kind) => open({ page }, `#drops?drop=${ids[kind]}`);
  await drop('markdown');
  const rendered = await drive.reach((s) => s.rendered, `${name} rendered Markdown`);
  assert.deepEqual(
    [rendered.shown, rendered.hiddenPlain],
    [false, true],
    'Raw waits, unhighlighted',
  );
  await drive.click("id('drops-markdown-raw')");
  const raw = await drive.reach((s) => s.highlighted && s.colors > 1, `${name} raw Markdown`);
  assert.deepEqual([raw.text, raw.prettify], [MARKDOWN, null]);
  assertSafe(raw, `${name} Markdown`);
  await drive.shot(`${name}-1-markdown-raw`);
  log(`${name} Markdown`, `${raw.colors} colors`);

  for (const [index, kind] of ['json', 'html', 'xml', 'crlf'].entries()) {
    await drop(kind);
    await togglePrettify(drive, DROPS[kind], `${name} ${kind}`, `${name}-2.${index + 1}-${kind}`);
  }
  log(`${name} JSON, HTML, XML and CRLF`);

  await drop('log');
  await drive.reach((s) => s.rendered, `${name} log`);
  // From the click to the second frame after it, when the text has been painted.
  await drive.read(`id('drops-markdown-raw').addEventListener('click',()=>{const at=performance.now();
    requestAnimationFrame(()=>requestAnimationFrame(()=>{window.proofLogMs=performance.now()-at;}));},{capture:true});return true;`);
  await drive.click("id('drops-markdown-raw')");
  const logMs = await until(() => page.evaluate('window.proofLogMs'), `${name} log paint`);
  const plain = await drive.reach((s) => s.shown, `${name} raw log`);
  assert.deepEqual([plain.highlighted, plain.prettify, plain.text === LOG], [false, null, true]);
  assertSafe(plain, `${name} log`);
  assert.ok(logMs < 1000, `${name}: the log took ${logMs} ms`);
  await drive.shot(`${name}-3-log`);
  log(`${name} log of ${LOG.length} characters`, `${Math.round(logMs)} ms`);
  return { logChars: LOG.length, logMs: Math.round(logMs) };
}

async function prove({ page, drive, call, create, runs }) {
  await page.session.call('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.proofAlerts=0;window.alert=()=>{window.proofAlerts++;};',
  });
  const push = async (params) => (await call('drop.push', params)).drop;
  const file = (label, body) =>
    push({
      kind: 'artifact',
      label,
      artifact: {
        contentType: 'text/markdown',
        contentBase64: Buffer.from(body).toString('base64'),
      },
    });
  const ids = {
    markdown: (await file('Release notes', MARKDOWN)).id,
    log: (await file('Worker log', LOG)).id,
  };
  for (const [kind, { text }] of Object.entries(DROPS)) {
    // No extension in the name: the content alone tells the format.
    const drop = await push({ kind: 'text', label: `Proof ${kind}`, text });
    assert.equal(drop.text, text);
    ids[kind] = drop.id;
  }

  const results = {};
  for (const [name, width, height, mobile] of [
    ['desktop', 1440, 900, false],
    ['phone', 390, 844, true],
  ]) {
    await resize(page, width, height, mobile);
    results[name] = await proveDrops({ page, drive }, name, ids);
  }
  await resize(page, 1440, 900, false);

  const { session } = await until(() => create({ name: 'raw-viewer' }), 'native chat', 60_000);
  await open(
    { page },
    `#native?sessionId=${session.id}&executionNodeId=local&nativeDrop=${ids.json}`,
  );
  await togglePrettify(drive, DROPS.json, 'beside Chat', 'desktop-4-chat');
  assert.equal((await drive.state()).host, 'WORKSPACE-DROP-PREVIEW');
  log('beside Chat');

  await until(
    async () => (await call('run.recipeRunsForRun', { runId: runs.run })).recipeRuns.length === 2,
    'the seeded attempts',
    60_000,
  );
  const directory = 'artifacts/recipe-runs/first';
  await open(
    { page },
    `#run/${runs.run}?panel=evidence&tab=evidence&recipeRun=${encodeURIComponent(directory)}&recipeArtifact=${encodeURIComponent('artifacts/summary.json')}`,
  );
  const evidence = await drive.reach((s) => s.highlighted && s.colors > 1, 'run evidence');
  assert.equal(evidence.host, 'RUN-RECIPE-EVIDENCE');
  assert.equal(JSON.parse(evidence.text).total, 2);
  assertSafe(evidence, 'run evidence');
  await drive.shot('desktop-5-run-evidence');
  log('run evidence');
  return results;
}

await runProof('apps/command-center/scripts/run-recipe-evidence-proof-fixture.mts', STATE, prove, {
  slots: [SLOT, DECIDED_SLOT].map((slot) => ({
    id: slot,
    enabled: true,
    session: slot,
    project: 'recipe-proof',
    repo: path.join(temporary, slot),
  })),
});
