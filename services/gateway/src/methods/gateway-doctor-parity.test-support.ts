// Node installs for capture-helper parity tests: each carries its own copy of the service's resolver,
// as a deployed node does, and bundles a helper newer than the one its service is pointed at.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The built module a deployed node runs (the gateway test script builds it first).
const builtResolver = fileURLToPath(
  new URL('../../../../packages/protocol/dist/node/capture-helper-path.js', import.meta.url),
);

export async function put(file: string, content: string, mode = 0o755): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await chmod(file, mode);
}

/** A capture-helper stand-in that reports `version`. */
export const helper = (file: string, version: string) =>
  put(file, `#!/bin/sh\necho '{"version" : "${version}"}'\n`);

export async function nodeInstall(root: string): Promise<void> {
  const protocol = path.join(root, 'node_modules/@farmslot/protocol');
  const exports = { './node/capture-helper-path': './dist/node/capture-helper-path.js' };
  await put(path.join(root, 'package.json'), '{}', 0o644);
  await put(
    path.join(protocol, 'package.json'),
    JSON.stringify({ name: '@farmslot/protocol', type: 'module', exports }),
    0o644,
  );
  const resolver = await readFile(builtResolver, 'utf8');
  await put(path.join(protocol, 'dist/node/capture-helper-path.js'), resolver, 0o644);
  await helper(
    path.join(root, 'node_modules/@farmslot/capture-helper/native/capture-helper'),
    '2.0.0',
  );
}
