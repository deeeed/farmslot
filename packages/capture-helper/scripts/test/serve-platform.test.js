const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const WRAPPER = join(__dirname, '..', '..', 'bin', 'capture-helper.js');

// A preload changes process.platform in the wrapper and in the backend it spawns.
function runAsLinux(args) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-helper-linux-'));
  try {
    const preload = join(dir, 'linux.js');
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'linux' });\n");
    return spawnSync(process.execPath, [WRAPPER, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAPTURE_HELPER_SKIP_UPDATE_CHECK: '1',
        NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      },
      timeout: 10_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('serve is refused in its own protocol on platforms without the broker', () => {
  const result = runAsLinux(['serve']);
  assert.equal(result.status, 1);
  const lines = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'fatal');
  assert.equal(lines[0].error.code, 'unsupported_capability');
  assert.equal(JSON.parse(result.stderr).code, 'unsupported_capability');
});

test('the Linux backend still answers version and does not advertise serve', () => {
  const result = runAsLinux(['version', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const version = JSON.parse(result.stdout);
  assert.equal((version.capabilities ?? []).includes('serve_ndjson_v1'), false);
});
