#!/usr/bin/env node
// Synthetic Claude stream-json peer for services/gateway/src/server/wire-budget.test.ts. No model, no
// network: every byte it sends comes from the generator below, so the gateway's wire bytes repeat.
//   [seed N]  one finished turn: text, three tools, text
//   [stream]  2,000 tokens and 10 tools, a group of tokens every GROUP_MS
//   [drop]    text; waits for WIRE_BUDGET_DIR/dropped; 100 short tools and text, then writes
//             WIRE_BUDGET_DIR/missed; waits for WIRE_BUDGET_DIR/resumed; text
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  console.log('2.1.269');
  process.exit(0);
}
if (process.argv.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'api_key' }));
  process.exit(0);
}
// Above the host's 32 ms delta batch, so each group is one event and a slow machine only merges some.
const GROUP_MS = 36;
const GROUP_TOKENS = 20;
const argument = (name) => process.argv[process.argv.indexOf(name) + 1];
const conversation = process.argv.includes('--resume')
  ? argument('--resume')
  : argument('--session-id');
const send = (message) =>
  process.stdout.write(JSON.stringify({ ...message, session_id: conversation }) + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Prose and code of about the entropy of the real thing: a skewed vocabulary, seeded by position.
const WORDS =
  'the a to of and is in it for that gateway session client frame window socket event cursor replay turn tool journal reads writes keeps sends holds bounded projection reconnect listener update commit snapshot history viewer stream native module phone network when before after each every only never older newer first last bytes rows budget limit cache store value missing returns updated tests pass failed because while still another change request response'.split(
    ' ',
  );
const noise = (seed) => {
  let value = Math.imul(seed + 1, 0x9e3779b1);
  value = Math.imul(value ^ (value >>> 15), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
  return (value ^ (value >>> 16)) >>> 0;
};
const word = (seed) => {
  const at = noise(seed) / 2 ** 32;
  return WORDS[Math.floor(at * at * WORDS.length)];
};
const token = (seed) =>
  `${word(seed)}${noise(seed * 7 + 3) % 11 === 0 ? `-${noise(seed).toString(36).slice(0, 4)}` : ''}${noise(seed * 5) % 17 === 0 ? '.\n' : ' '}`;
const code = (seed, length) => {
  let out = '';
  for (let line = 0; out.length < length; line++) {
    const at = seed * 1000 + line * 5;
    out += `${'  '.repeat(noise(at) % 4)}const ${word(at)}${noise(at) % 97} = ${word(at + 1)}.${word(at + 2)}(${word(at + 3)}, ${noise(at + 4) % 9999});\n`;
  }
  return out.slice(0, length);
};

let messages = 0;
async function text(count, from, gap) {
  const id = `msg-${++messages}`;
  send({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  let all = '';
  for (let index = 0; index < count; index += GROUP_TOKENS) {
    for (let at = index; at < Math.min(count, index + GROUP_TOKENS); at++) {
      const chunk = token(from + at);
      all += chunk;
      send({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: chunk },
        },
      });
    }
    if (gap) await sleep(gap);
  }
  send({ type: 'assistant', message: { id, content: [{ type: 'text', text: all }] } });
}

function tool(index, short = false) {
  const id = `toolu_${++messages}`;
  const file = `/repo/src/module-${index}.ts`;
  const [name, input, content] = [
    ['Bash', { command: `yarn test module-${index}`, description: 'Run tests' }, code(index, 1800)],
    ['Read', { file_path: file }, code(index, 2500)],
    [
      'Edit',
      { file_path: file, old_string: code(index, 500), new_string: code(index + 1, 700) },
      `The file ${file} has been updated.`,
    ],
  ][short ? 0 : index % 3];
  send({
    type: 'assistant',
    message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
  });
  send({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: id, content: short ? code(index, 80) : content },
      ],
    },
  });
}

const signal = async (name) => {
  while (!fs.existsSync(path.join(process.env.WIRE_BUDGET_DIR, name))) await sleep(5);
};

async function turn(prompt) {
  const seed = /\[seed (\d+)\]/.exec(prompt);
  if (seed) {
    const at = Number(seed[1]);
    await text(40, at * 977, 0);
    for (let index = 0; index < 3; index++) tool(at * 3 + index);
    await text(120, at * 1311, 0);
  } else if (prompt.includes('[drop]')) {
    await text(400, 500_000, GROUP_MS);
    await signal('dropped');
    for (let index = 0; index < 100; index++) tool(5000 + index, true);
    await text(200, 510_000, GROUP_MS);
    fs.writeFileSync(path.join(process.env.WIRE_BUDGET_DIR, 'missed'), '');
    await signal('resumed');
    await text(200, 520_000, GROUP_MS);
  } else {
    for (let index = 0; index < 10; index++) {
      await text(200, 400_000 + index * 200, GROUP_MS);
      tool(1000 + index);
    }
  }
  send({ type: 'result', subtype: 'success', is_error: false });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id },
    });
    if (message.request?.subtype === 'initialize') send({ type: 'system', subtype: 'init' });
    return;
  }
  if (message.type !== 'user') return;
  send({ type: 'user', message: message.message });
  turn(JSON.stringify(message.message)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
});
