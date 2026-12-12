import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  createFarmslotPiExtension,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiToolResultEvent,
  type PiToolResultEventResult,
} from '../src/index.js';
import { sanitizeToolOutputText } from '../src/tool-output-sanitize.js';

type ToolResultHandler = (
  event: PiToolResultEvent,
  ctx: PiExtensionContext,
) => PiToolResultEventResult | void | Promise<PiToolResultEventResult | void>;

function registeredToolResultHandler(): ToolResultHandler {
  let handler: ToolResultHandler | undefined;
  const api: PiExtensionAPI = {
    on(event, h) {
      if (event === 'tool_result') handler = h as ToolResultHandler;
    },
    registerTool() {},
  };
  createFarmslotPiExtension({ env: {} })(api);
  assert.ok(handler, 'extension registers a tool_result handler');
  return handler;
}

function toolResult(text: string): PiToolResultEvent {
  return {
    type: 'tool_result',
    toolCallId: 'call-1',
    toolName: 'bash',
    input: { command: 'cat file' },
    content: [{ type: 'text', text }],
    isError: false,
  };
}

const ctx: PiExtensionContext = { cwd: process.cwd() };

describe('tool output sanitization', () => {
  it('escapes NUL and other C0 controls in mostly-text output', async () => {
    const handler = registeredToolResultHandler();
    const text = `header line with plenty of readable text\0and a bell\x07 here\tok\r\n`;
    const result = await handler(toolResult(text), ctx);
    assert.deepEqual(result, {
      content: [
        {
          type: 'text',
          text: 'header line with plenty of readable text\\x00and a bell\\x07 here\tok\r\n',
        },
      ],
    });
  });

  it('replaces binary-looking output with a byte-count placeholder', async () => {
    const handler = registeredToolResultHandler();
    const blob = '\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x01\0\0\0\x01\0\b\x06\0\0\0��';
    const result = await handler(toolResult(blob), ctx);
    assert.deepEqual(result, {
      content: [{ type: 'text', text: `[binary output omitted: ${blob.length} chars]` }],
    });
  });

  it('keeps structured results for programmatic callers when content changes', async () => {
    const handler = registeredToolResultHandler();
    const structuredContent = { output: 'src/index.ts\0src/extension.ts\0', exit_code: 0 };
    const result = await handler(
      { ...toolResult('src/index.ts\0src/extension.ts\0'), structuredContent },
      ctx,
    );
    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'src/index.ts\\x00src/extension.ts\\x00' }],
      structuredContent,
    });
  });

  it('leaves ANSI-colored output untouched', async () => {
    const handler = registeredToolResultHandler();
    const colored = '\x1b[1m\x1b[32m✓\x1b[39m\x1b[22m ok\n'.repeat(3);
    assert.equal(await handler(toolResult(colored), ctx), undefined);
  });

  it('leaves normal text and image blocks untouched', async () => {
    const handler = registeredToolResultHandler();
    const event = toolResult('line one\n\tindented — ünïcode ✓\r\n');
    event.content.push({ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' });
    assert.equal(await handler(event, ctx), undefined);
    assert.equal(sanitizeToolOutputText(''), '');
  });
});

describe('sanitizer copy', () => {
  it('matches the canonical @farmslot/agent-runtime source byte for byte', () => {
    for (const name of ['pi-tool-output-sanitize.mjs', 'pi-tool-output-sanitize.d.mts']) {
      assert.equal(
        readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8'),
        readFileSync(new URL(`../../agent-runtime/scripts/${name}`, import.meta.url), 'utf8'),
        `copy packages/agent-runtime/scripts/${name} into packages/pi-extension/src/`,
      );
    }
  });
});
