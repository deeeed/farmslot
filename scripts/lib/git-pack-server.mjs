// Serve bare Git repositories over real HTTPS on loopback, with a throwaway certificate, so tests
// and canaries exercise the production URL and transport rules. Runs as its own process: the code
// under test uses spawnSync, which would block a server sharing its event loop.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

/** One request through `git http-backend`, the CGI program Git ships. */
function serveGit(root, log, request, response) {
  const url = new URL(request.url, 'https://localhost');
  appendFileSync(log, `${request.method} ${url.pathname}${url.search}\n`);
  const backend = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
      GIT_PROTOCOL: request.headers['git-protocol'] ?? '',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  request.pipe(backend.stdin);
  let head = Buffer.alloc(0);
  let started = false;
  backend.stdout.on('data', (chunk) => {
    if (started) return response.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return undefined;
    started = true;
    let status = 200;
    for (const line of head.subarray(0, end).toString().split('\r\n')) {
      const [name, ...value] = line.split(': ');
      if (name === 'Status') status = Number.parseInt(value.join(': '), 10);
      else response.setHeader(name, value.join(': '));
    }
    response.writeHead(status);
    return response.write(head.subarray(end + 4));
  });
  backend.on('close', () => response.end());
}

/**
 * Start a server for the bare repositories under `root`. `scratch` receives the certificate and the
 * request log. The child exits with its parent: it holds a pipe that closes when the parent dies.
 */
export async function startGitPackServer(root, scratch) {
  const key = path.join(scratch, 'server.key');
  const cert = path.join(scratch, 'server.crt');
  const log = path.join(scratch, 'requests.log');
  writeFileSync(log, '');
  const config = path.join(scratch, 'openssl.cnf');
  writeFileSync(
    config,
    '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n',
  );
  const made = spawnSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config, '-keyout', key, '-out', cert],
    { encoding: 'utf-8' },
  );
  if (made.status !== 0) throw new Error(`openssl could not make a certificate: ${made.stderr}`);
  const child = spawn(process.execPath, [SELF, root, key, cert, log], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const port = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`git server exited ${code}`)));
    child.stdout.once('data', (data) => resolve(Number(String(data))));
  });
  return {
    url: `https://localhost:${port}`,
    env: { GIT_SSL_CAINFO: cert },
    requests: () => (existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : []),
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
        return child.kill();
      }),
  };
}

if (process.argv[1] === SELF) {
  const [root, key, cert, log] = process.argv.slice(2);
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) =>
    serveGit(root, log, req, res),
  );
  server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}
