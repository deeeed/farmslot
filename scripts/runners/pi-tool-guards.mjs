import { existsSync } from 'node:fs';

// Installed observability bundles copy the same sanitizer used by native Pi.
const bundledSanitizer = './pi-tool-output-sanitize.mjs';
const { sanitizeToolResultEvent } = await import(
  existsSync(new URL(bundledSanitizer, import.meta.url))
    ? bundledSanitizer
    : '../../packages/agent-runtime/scripts/pi-tool-output-sanitize.mjs'
);

export function registerPiToolGuards(pi) {
  // Sanitize tool results before Pi persists them and sends the next provider request.
  pi.on('tool_result', sanitizeToolResultEvent);

  // Bound bash calls that omit a timeout. Keep explicit timeouts.
  pi.on('tool_call', (event) => {
    if (event.toolName === 'bash' && event.input && event.input.timeout === undefined)
      event.input.timeout = 600;
  });
}
