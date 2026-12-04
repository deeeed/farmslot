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
 * Load all `.changes/*.md` fragments into deterministic `{ id, text }` items
 * suitable for embedding in `expo.extra.otaReleaseNotes`.
 *
 * @param {string} [changesDir]
 * @returns {Array<{ id: string; text: string }>}
 */
function loadOtaChanges(changesDir = DEFAULT_CHANGES_DIR) {
  if (!fs.existsSync(changesDir)) return [];

  const fileNames = fs
    .readdirSync(changesDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile()) return false;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith('.md')) return false;
      if (lower === 'readme.md') return false;
      return true;
    })
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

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
