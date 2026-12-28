// Homes for proof machines whose only agent is a scripted one.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { installScriptedCodex } from '../../../../scripts/lib/scripted-codex-account.mjs';

const USAGE = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0 }] }],
    },
  },
};
const AGY = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.1'); process.exit(0); }
if (args[0] === 'usage') { console.log(${JSON.stringify(JSON.stringify(USAGE))}); process.exit(0); }
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const result = m.method === 'initialize' ? { protocolVersion: 1 } : { sessions: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`;

/** A home whose only agent is a scripted one; no other login of this machine can be found. */
export function machineHome(root, name, runner, { email, account }) {
  const home = path.join(root, `home-${name}`);
  const bin = path.join(home, '.local/bin');
  const pointer = path.join(home, 'login');
  mkdirSync(bin, { recursive: true });
  if (runner === 'codex') {
    // The host-level probe reads the email from an unsigned token; nothing here is a credential.
    const claims = Buffer.from(JSON.stringify({ email })).toString('base64url');
    mkdirSync(path.join(home, '.codex'));
    writeFileSync(
      path.join(home, '.codex/auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: `e30.${claims}.proof` } }),
      { mode: 0o600 },
    );
    installScriptedCodex(path.join(bin, 'codex'), pointer, account);
  } else {
    writeFileSync(path.join(bin, 'agy'), AGY);
    chmodSync(path.join(bin, 'agy'), 0o755);
  }
  const PATH = [bin, path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/bin', '/bin'];
  return { pointer, env: { HOME: home, PATH: [...PATH, '/usr/sbin', '/sbin'].join(':') } };
}
