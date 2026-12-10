// Self-contained on-slot streaming canonical hash script. Keeps stdout to ~90 bytes
// regardless of commit size while producing the exact same SHA-256 as `reviewDiffHash`.
export const STREAM_REVIEW_DIFF_HASH_SCRIPT = String.raw`
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { statSync } = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const input = JSON.parse(process.argv[1]);
const PREFIX = 'diff --git ';
const BINARY_RE = /^(?:GIT binary patch|Binary files .* differ)$/;
const INDEX_RE = /^index [0-9a-f]+\.\.[0-9a-f]+( [0-7]{6})?\n/gm;
const hash = createHash('sha256');
let bytes = 0;
let lastChar = '';
let mode = 'header';
let headerBuf = '';
let headerLine = '';
let linePrefix = '';
const flushHeader = (binary) => {
  if (!headerBuf) return;
  hash.update(binary ? headerBuf : headerBuf.replace(INDEX_RE, 'index text$1\n'));
  headerBuf = '';
};
const consumeHeaderLine = (line) => {
  const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
  if (headerBuf.length > 0 && line.startsWith(PREFIX)) {
    flushHeader(false);
    headerBuf = line;
    return;
  }
  if (line.startsWith('@@ ')) {
    flushHeader(false);
    hash.update(line);
    mode = line.endsWith('\n') ? 'body-check' : 'body-stream';
    return;
  }
  if (BINARY_RE.test(trimmed)) {
    flushHeader(true);
    hash.update(line);
    mode = line.endsWith('\n') ? 'body-check' : 'body-stream';
    return;
  }
  headerBuf += line;
};
const push = (chunk) => {
  if (!chunk) return;
  bytes += Buffer.byteLength(chunk);
  lastChar = chunk[chunk.length - 1];
  let pos = 0;
  while (pos < chunk.length) {
    if (mode === 'header') {
      const nl = chunk.indexOf('\n', pos);
      if (nl === -1) {
        headerLine += chunk.slice(pos);
        pos = chunk.length;
      } else {
        const line = headerLine + chunk.slice(pos, nl + 1);
        headerLine = '';
        pos = nl + 1;
        consumeHeaderLine(line);
      }
    } else if (mode === 'body-check') {
      const ch = chunk[pos];
      if (ch === '\n') {
        hash.update(linePrefix + '\n');
        linePrefix = '';
        pos += 1;
      } else if (ch === PREFIX[linePrefix.length]) {
        linePrefix += ch;
        pos += 1;
        if (linePrefix.length === PREFIX.length) {
          mode = 'header';
          headerLine = linePrefix;
          linePrefix = '';
        }
      } else {
        if (linePrefix) {
          hash.update(linePrefix);
          linePrefix = '';
        }
        mode = 'body-stream';
      }
    } else {
      const nl = chunk.indexOf('\n', pos);
      if (nl === -1) {
        hash.update(chunk.slice(pos));
        pos = chunk.length;
      } else {
        hash.update(chunk.slice(pos, nl + 1));
        pos = nl + 1;
        mode = 'body-check';
      }
    }
  }
};
const env = { ...process.env, LC_ALL: 'C' };
const streamGit = (args, okCodes) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const decoder = new StringDecoder('utf8');
    let errTail = '';
    child.stdout.on('data', (buf) => push(decoder.write(buf)));
    child.stderr.on('data', (buf) => {
      errTail = (errTail + buf.toString('utf8')).slice(-4096);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const tail = decoder.end();
      if (tail) push(tail);
      if (okCodes.includes(code)) resolve();
      else reject(new Error(errTail.trim() || 'git exited with code ' + code));
    });
  });
const listUntracked = (pathspecs) =>
  new Promise((resolve, reject) => {
    const args = ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'];
    if (pathspecs.length > 0) args.push('--', ...pathspecs);
    const child = spawn('git', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let errTail = '';
    child.stdout.on('data', (buf) => chunks.push(buf));
    child.stderr.on('data', (buf) => {
      errTail = (errTail + buf.toString('utf8')).slice(-4096);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(errTail.trim() || 'git ls-files exited with code ' + code));
      else resolve(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean));
    });
  });
(async () => {
  if (!/^[0-9a-f]{7,64}$/i.test(input.baseSha) || !/^[0-9a-f]{7,64}$/i.test(input.headSha)) {
    throw new Error('Review diff hash requires valid immutable commit SHAs');
  }
  await streamGit([...input.gitDiffArgs, input.baseSha, input.headSha, '--', '.'], [0]);
  if (input.includeUncommitted) {
    const pathspecs = Array.isArray(input.pathspecs) ? input.pathspecs : [];
    const trackedArgs = [...input.gitDiffArgs, '--binary', '--full-index', input.headSha];
    if (pathspecs.length > 0) trackedArgs.push('--', ...pathspecs);
    await streamGit(trackedArgs, [0]);
    const untracked = await listUntracked(pathspecs);
    for (const file of untracked) {
      let isRegular = false;
      try {
        isRegular = statSync(file).isFile();
      } catch {
        isRegular = false;
      }
      if (!isRegular) continue;
      await streamGit(
        [...input.gitDiffArgs, '--binary', '--full-index', '--no-index', '--', '/dev/null', file],
        [0, 1],
      );
    }
  }
  const diffBytes = bytes;
  const manifestFiles = Array.isArray(input.untrackedFiles) ? input.untrackedFiles : [];
  if (manifestFiles.length > 0) {
    const sep = diffBytes > 0 && lastChar !== '\n' ? '\n' : '';
    const manifest = [
      '# Farmslot untracked file manifest (Git mode, blob SHA, and JSON-encoded path)',
      ...manifestFiles.map((f) => '# ' + f.mode + '\t' + f.blobSha + '\t' + JSON.stringify(f.path)),
      '',
    ].join('\n');
    push(sep + manifest);
  }
  if (mode === 'header') {
    if (headerLine) {
      consumeHeaderLine(headerLine);
      headerLine = '';
    }
    flushHeader(false);
  } else if (mode === 'body-check' && linePrefix) {
    hash.update(linePrefix);
    linePrefix = '';
  }
  process.stdout.write(JSON.stringify({ diffHash: hash.digest('hex'), bytes: diffBytes }));
})().catch((error) => {
  process.stderr.write(error && error.message ? error.message : String(error));
  process.exitCode = 1;
});
`;
