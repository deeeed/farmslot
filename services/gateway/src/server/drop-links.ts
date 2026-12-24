// The page a preview frame loads for an HTML drop: the drop's bytes with the link script
// (drop-links-frame.js) put first. The response policy and the sandbox stay the drop's own.
import { readFileSync } from 'node:fs';

import { DROP_LINKS_MESSAGE, DROP_LINKS_VERSION } from '@farmslot/protocol';

/** What may stand before a doctype: a byte order mark (as latin1), blanks, comments, `<?…>`. */
const BOM = '\u00ef\u00bb\u00bf';
const PRELUDE = /[\t\n\f\r ]+|<!--(?:-?>|[\s\S]*?--!?>)|<\?[^>]*>/y;
const DOCTYPE = /<!doctype[^>]*>/iy;
/** Where the search for a doctype stops: a hostile 5 MiB page could be nothing but comments. */
const PRELUDE_MAX = 256 * 1024;

let script: Buffer | undefined;

function linkScript(): Buffer {
  if (!script) {
    const source = readFileSync(new URL('./drop-links-frame.js', import.meta.url), 'utf8');
    const config = JSON.stringify({ type: DROP_LINKS_MESSAGE, v: DROP_LINKS_VERSION });
    script = Buffer.from(
      `<script>(() => {\n'use strict';\nconst config = ${config};\n${source}})();</script>`,
    );
  }
  return script;
}

/** Offset after the doctype, which must stay first to keep standards mode; else the start. */
function scriptOffset(html: Buffer): number {
  // One character per byte, so an index is an offset.
  const text = html.toString('latin1');
  const start = text.startsWith(BOM) ? BOM.length : 0;
  let at = start;
  PRELUDE.lastIndex = at;
  while (at < PRELUDE_MAX && PRELUDE.test(text)) at = PRELUDE.lastIndex;
  DOCTYPE.lastIndex = at;
  return DOCTYPE.test(text) ? DOCTYPE.lastIndex : start;
}

export function withDropLinks(html: Buffer): Buffer {
  const at = scriptOffset(html);
  return Buffer.concat([html.subarray(0, at), linkScript(), html.subarray(at)]);
}
