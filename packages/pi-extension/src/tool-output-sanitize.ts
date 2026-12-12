import { existsSync } from 'node:fs';

// A copied Pi bundle runs outside node_modules and carries its own verified copy.
const bundled = new URL('../../bin/pi-tool-output-sanitize.mjs', import.meta.url);
const sanitizer: typeof import('@farmslot/agent-runtime/scripts/pi-tool-output-sanitize.mjs') =
  await import(
    existsSync(bundled)
      ? bundled.href
      : '@farmslot/agent-runtime/scripts/pi-tool-output-sanitize.mjs'
  );

export const { sanitizeToolResultEvent, sanitizeToolOutputText } = sanitizer;
