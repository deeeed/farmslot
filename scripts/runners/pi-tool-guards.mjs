import { existsSync } from 'node:fs';

// Installed observability bundles copy the same modules used by native Pi.
function bundledOrCheckout(file) {
  const bundled = `./${file}`;
  return existsSync(new URL(bundled, import.meta.url))
    ? bundled
    : `../../packages/agent-runtime/scripts/${file}`;
}
const { sanitizeToolResultEvent } = await import(bundledOrCheckout('pi-tool-output-sanitize.mjs'));
const { createImageRereadGuard } = await import(bundledOrCheckout('pi-image-reread-guard.mjs'));

export function registerPiToolGuards(pi) {
  // Sanitize tool results before Pi persists them and sends the next provider request.
  pi.on('tool_result', sanitizeToolResultEvent);

  // Bound bash calls that omit a timeout. Keep explicit timeouts. Block re-reads of an
  // unchanged image the context cap already dropped, as native Pi does. The counts live with this
  // extension runtime; a reload registers a new one.
  const imageRereads = createImageRereadGuard();
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName === 'bash' && event.input && event.input.timeout === undefined)
      event.input.timeout = 600;
    return imageRereads.check(event, ctx?.cwd);
  });
}
