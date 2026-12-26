const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CHANGES_DIR = path.resolve(__dirname, '../../.changes');

const PLACEHOLDER_PATTERNS = [
  /active-development baseline/i,
  /add user-facing changes here/i,
  /before release or package publication/i,
];

/**
 * @param {string} text
 * @returns {boolean}
 */
function isPlaceholderText(text) {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Parse bullet items from a `.changes/*.md` fragment file, stripping leading
 * bullet markers and collapsing multiline continuations into single strings.
 *
 * @param {string} markdown
 * @returns {string[]}
 */
function parseChangeFragmentBullets(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  /** @type {string[]} */
  const rawBullets = [];
  let open = false;

  for (const line of markdown.split(/\r?\n/)) {
    const bulletMatch = /^[-*+]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      rawBullets.push(bulletMatch[1].trim());
      open = true;
      continue;
    }

    const trimmed = line.trim();
    if (
      rawBullets.length > 0 &&
      trimmed.length > 0 &&
      !trimmed.startsWith('#') &&
      (/^\s+\S/.test(line) || open)
    ) {
      rawBullets[rawBullets.length - 1] = `${rawBullets[rawBullets.length - 1]} ${trimmed}`;
      continue;
    }

    open = false;
  }

  return rawBullets
    .map((item) => item.replace(/\s+/g, ' ').trim())
    .filter((item) => item.length > 0 && !isPlaceholderText(item));
}

/**
 * Compute a deterministic short SHA-256 hex digest for an OTA release note text.
 *
 * @param {string} text
 * @returns {string}
 */
function hashOtaChangeText(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8);
}

/**
 * Last commit time in epoch seconds per fragment file name, from one git call.
 * Empty outside a git checkout, where callers use the file mtime instead.
 *
 * @param {string} changesDir
 * @returns {Map<string, number>}
 */
function readCommitTimes(changesDir) {
  const result = spawnSync(
    'git',
    ['log', '--format=commit %ct', '--name-only', '--relative', '-z', '--', '.'],
    { cwd: changesDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  /** @type {Map<string, number>} */
  const times = new Map();
  if (result.status !== 0) return times;

  let commitTime = 0;
  for (const entry of result.stdout.split(/[\0\n]+/)) {
    const commitMatch = /^commit (\d+)$/.exec(entry);
    if (commitMatch) commitTime = Number(commitMatch[1]);
    else if (entry) times.set(entry, Math.max(commitTime, times.get(entry) ?? 0));
  }
  return times;
}

/**
 * Load all `.changes/*.md` fragments into `{ id, text }` items, newest fragment
 * first, suitable for embedding in `expo.extra.otaReleaseNotes`.
 *
 * @param {string} [changesDir]
 * @returns {Array<{ id: string; text: string }>}
 */
function loadOtaChanges(changesDir = DEFAULT_CHANGES_DIR) {
  if (!fs.existsSync(changesDir)) return [];

  const commitTimes = readCommitTimes(changesDir);
  const fileNames = fs
    .readdirSync(changesDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile()) return false;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith('.md')) return false;
      if (lower === 'readme.md') return false;
      return true;
    })
    .map(({ name }) => ({
      name,
      time:
        commitTimes.get(name) ??
        Math.floor(fs.statSync(path.join(changesDir, name)).mtimeMs / 1000),
    }))
    .sort((a, b) => b.time - a.time || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name }) => name);

  /** @type {Array<{ id: string; text: string }>} */
  const items = [];
  const seenIds = new Set();

  for (const fileName of fileNames) {
    const content = fs.readFileSync(path.join(changesDir, fileName), 'utf8');
    const bullets = parseChangeFragmentBullets(content);
    for (const text of bullets) {
      const id = `${fileName}:${hashOtaChangeText(text)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      items.push({ id, text });
    }
  }

  return items;
}

module.exports = {
  DEFAULT_CHANGES_DIR,
  hashOtaChangeText,
  loadOtaChanges,
  parseChangeFragmentBullets,
};
