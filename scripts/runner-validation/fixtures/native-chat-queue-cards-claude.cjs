#!/usr/bin/env node
// Synthetic `claude` runner peer (stream-json) for the chat queue and card proof. "Hold" keeps its turn
// running until the workspace has a `release` file, so a person can queue messages behind it;
// "card" answers with an open choice card, "setting" with a client-setting card; anything else gets
// a one-line acknowledgement.
const { existsSync } = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  console.log('2.1.269');
  process.exit(0);
}
if (process.argv.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMode: 'api_key' }));
  process.exit(0);
}
const argument = (name) => process.argv[process.argv.indexOf(name) + 1];
const conversation = process.argv.includes('--resume')
  ? argument('--resume')
  : argument('--session-id');
const send = (message) =>
  process.stdout.write(JSON.stringify({ ...message, session_id: conversation }) + '\n');

const card = [
  'Pick where to run it.',
  '',
  '```farmslot-card',
  JSON.stringify({
    kind: 'choice',
    id: 'target',
    title: 'Pick a target',
    questions: [
      {
        id: 'machine',
        prompt: 'Which machine?',
        options: [{ label: 'mini' }, { label: 'macpro' }],
      },
    ],
  }),
  '```',
].join('\n');

const settingCard = [
  'You can steer running turns.',
  '',
  '```farmslot-card',
  JSON.stringify({
    version: 1,
    kind: 'client-setting',
    id: 'steer',
    title: 'Steer running turns',
    reason: 'You asked for messages to interrupt the current turn.',
    setting: 'chat.composer.delivery',
    value: 'steer',
  }),
  '```',
].join('\n');

const answer = (id, text) => {
  send({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  send({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  });
  send({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
  send({ type: 'result', subtype: 'success', is_error: false });
};

let holding = false;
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
  // A message steered into the held turn joins it; the turn still ends on release.
  if (holding) return;
  const prompt = JSON.stringify(message.message);
  const id = `msg-${Date.now()}`;
  if (prompt.includes('card')) return answer(id, card);
  if (prompt.includes('setting')) return answer(id, settingCard);
  if (!prompt.includes('Hold')) return answer(id, `ack: ${prompt.length} chars`);
  holding = true;
  send({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  const timer = setInterval(() => {
    if (!existsSync(path.join(process.cwd(), 'release'))) return;
    clearInterval(timer);
    holding = false;
    answer(id, 'Released.');
  }, 100);
});
