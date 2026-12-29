import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';

const DONE = 'fixture-turn-complete';

interface ModelMessage {
  role: string;
  content: string | { type: string; content?: unknown }[];
}

interface ModelToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** A Messages API stand-in: the worker is asked for one tool call per turn, then its turn ends. */
export async function modelApi(t: TestContext, command: string | readonly ModelToolCall[]) {
  const calls: readonly ModelToolCall[] =
    typeof command === 'string'
      ? [{ name: 'Bash', input: { command, description: 'Probe the sandbox' } }]
      : command;
  const toolResults: string[] = [];
  const logins = new Set<string>();
  const prompts: string[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (!request.url?.startsWith('/v1/messages') || request.method !== 'POST') {
      response.writeHead(request.method === 'HEAD' ? 200 : 404).end();
      return;
    }
    const key = request.headers['x-api-key'];
    logins.add(request.headers.authorization ?? (key ? `Key ${String(key)}` : ''));
    if (request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
      return;
    }
    prompts.push(body);
    const input = JSON.parse(body) as {
      stream?: boolean;
      model: string;
      messages: ModelMessage[];
      tools?: { name: string }[];
    };
    const results = input.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === 'tool_result');
    // Every request repeats the conversation so far.
    for (const result of results.slice(toolResults.length))
      toolResults.push(JSON.stringify(result.content));
    const call = calls[results.length];
    const usesTool = call && input.tools?.some((tool) => tool.name === call.name);
    const block = usesTool
      ? { type: 'tool_use', id: `toolu_fixture${results.length}`, name: call.name, input: {} }
      : { type: 'text', text: '' };
    const delta = usesTool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }
      : { type: 'text_delta', text: DONE };
    const message = {
      id: 'msg_fixture',
      type: 'message',
      role: 'assistant',
      model: input.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (!input.stream) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ...message,
          content: [{ type: 'text', text: DONE }],
          stop_reason: 'end_turn',
        }),
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: usesTool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ])
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}`, toolResults, logins, prompts };
}
