// One drop of each kind for prove-drop-preview.mjs.
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const base64 = (text) => Buffer.from(text).toString('base64');
const BOARD = `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0;font:16px system-ui;background:#eef6ee"><a href="#more" style="display:block;padding:30px 20px;background:#bfe3c0">Jump inside the board</a><h1 style="padding:0 20px">Board content</h1><div style="height:1500px"></div><p id="more">More</p></body>`;
export const DROPS = [
  { slug: 'proof-board', label: 'Proof board', contentType: 'text/html', body: base64(BOARD) },
  {
    slug: 'proof-notes',
    label: 'Proof notes',
    contentType: 'text/markdown',
    body: base64('# Notes heading\n\n- first point\n'),
  },
  { slug: 'proof-shot', label: 'Proof shot', contentType: 'image/png', body: PIXEL },
  { slug: 'proof-link', label: 'Proof link', kind: 'link', text: 'https://example.com/proof' },
  { slug: 'proof-text', label: 'Proof text', kind: 'text', text: 'Plain proof text' },
];

export async function pushDrops(client) {
  const ids = {};
  for (const { body, contentType, ...drop } of DROPS) {
    const artifact = body && { contentBase64: body, contentType };
    const params = artifact ? { ...drop, kind: 'artifact', artifact } : drop;
    ids[drop.slug] = (await client.call('drop.push', params)).drop.id;
  }
  return ids;
}
