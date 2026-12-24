// The page a preview frame loads for an HTML drop: the drop's bytes with the link script
// (drop-links-frame.js) put first. The response policy and the sandbox stay the drop's own.
import { readFileSync } from 'node:fs';

import { DROP_LINKS_MESSAGE, DROP_LINKS_VERSION } from '@farmslot/protocol';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const BLANK = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x20]);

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
  const start = html.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0;
  let at = start;
  for (;;) {
    while (BLANK.has(html[at] ?? 0)) at += 1;
    const opening = html.toString('latin1', at, at + 9).toLowerCase();
    const comment = opening.startsWith('<!--');
    if (!comment && !opening.startsWith('<?') && opening !== '<!doctype') return start;
    const end = html.indexOf(comment ? '-->' : '>', at + 2);
    if (end < 0) return start;
    at = end + (comment ? 3 : 1);
    if (opening === '<!doctype') return at;
  }
}

export function withDropLinks(html: Buffer): Buffer {
  const at = scriptOffset(html);
  return Buffer.concat([html.subarray(0, at), linkScript(), html.subarray(at)]);
}
