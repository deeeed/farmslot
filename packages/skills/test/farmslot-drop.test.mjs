import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dropSkillDir = path.join(packageRoot, 'skills', 'farmslot-drop');
const dropSkillPath = path.join(dropSkillDir, 'SKILL.md');
const cliPath = path.join(packageRoot, 'bin', 'farmslot-skills.mjs');
const MAX_DROP_BYTES = 5 * 1024 * 1024;

const EXAMPLE_FILES = [
  'examples/decision-comparison.html',
  'examples/status-table.html',
  'examples/architecture-diagram.html',
];

const OSS_FORBIDDEN_PATTERNS = [
  /\/Users\/[a-z0-9_-]+/i,
  /\/home\/[a-z0-9_-]+/i,
  /~\/\.[a-z0-9_-]+/i,
  /\b[a-z0-9-]+\.local\b/i,
  /\b192\.168\.\d+\.\d+\b/,
];

function collectFiles(rootDir, prefix = '') {
  const results = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      results.push({ rel, full });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function checkOssPurity(content, label) {
  const issues = [];
  for (const pattern of OSS_FORBIDDEN_PATTERNS) {
    if (pattern.test(content)) {
      issues.push(`${label}: matched forbidden private/personal pattern ${pattern}`);
    }
  }
  return issues;
}

function validateTablesWrapped(html, label, issues) {
  const tableMatches = [...html.matchAll(/<table\b/gi)];
  if (tableMatches.length === 0) return;

  if (!/overflow-x:\s*auto/i.test(html)) {
    issues.push(`${label}: table present without local overflow-x: auto scroll container CSS`);
  }

  // Every <table> must sit directly inside a keyboard-focusable .table-scroll region wrapper.
  const wrappedTables = [
    ...html.matchAll(/<div\b([^>]*)>\s*<table\b[\s\S]*?<\/table>\s*<\/div>/gi),
  ];
  let validWrappedCount = 0;
  for (const match of wrappedTables) {
    const attrs = match[1];
    const hasClass = /\bclass=["'][^"']*\btable-scroll\b[^"']*["']/i.test(attrs);
    const hasRole = /\brole=["']region["']/i.test(attrs);
    const hasLabel = /\baria-label=["'][^"']+["']/i.test(attrs);
    const hasTabindex = /\btabindex=["']0["']/i.test(attrs);
    if (hasClass && hasRole && hasLabel && hasTabindex) {
      validWrappedCount += 1;
    }
  }
  if (validWrappedCount < tableMatches.length) {
    issues.push(
      `${label}: every <table> must be wrapped in a keyboard-focusable .table-scroll region (role="region" aria-label="..." tabindex="0")`,
    );
  }
}

function validateInlineSvgs(html, label, issues) {
  const svgBlocks = [...html.matchAll(/<svg\b([^>]*)>([\s\S]*?)<\/svg>/gi)];
  if (svgBlocks.length === 0) return;

  const styleText = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((m) => m[1])
    .join('\n');
  if (!/width:\s*100%/i.test(styleText) || !/height:\s*auto/i.test(styleText)) {
    issues.push(`${label}: <svg> present without responsive CSS (width: 100%; height: auto)`);
  }

  for (const [, attrs, inner] of svgBlocks) {
    if (/\bwidth=["']\d+(?:px)?["']/i.test(attrs)) {
      issues.push(`${label}: <svg> must omit fixed pixel width attribute`);
    }
    if (!/\bviewBox=["'][^"']+["']/i.test(attrs)) {
      issues.push(`${label}: <svg> missing viewBox`);
    }
    if (!/\brole=["']img["']/i.test(attrs)) {
      issues.push(`${label}: <svg> missing role="img"`);
    }
    const labelledBy = attrs.match(/\baria-labelledby=["']([^"']+)["']/i);
    if (!labelledBy) {
      issues.push(`${label}: <svg> missing aria-labelledby`);
    }
    const titleMatch = inner.match(/<title\b([^>]*)>([\s\S]+?)<\/title>/i);
    const descMatch = inner.match(/<desc\b([^>]*)>([\s\S]+?)<\/desc>/i);
    if (!titleMatch) {
      issues.push(`${label}: <svg> missing <title>`);
    }
    if (!descMatch) {
      issues.push(`${label}: <svg> missing <desc>`);
    }
    if (labelledBy) {
      const innerIds = new Set([...inner.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]));
      const refs = labelledBy[1].trim().split(/\s+/).filter(Boolean);
      for (const ref of refs) {
        if (!innerIds.has(ref)) {
          issues.push(`${label}: <svg> aria-labelledby references missing id "${ref}"`);
        }
      }
      const titleId = titleMatch?.[1].match(/\bid=["']([^"']+)["']/i)?.[1];
      const descId = descMatch?.[1].match(/\bid=["']([^"']+)["']/i)?.[1];
      if (titleId && !refs.includes(titleId)) {
        issues.push(`${label}: <svg> aria-labelledby does not reference <title id="${titleId}">`);
      }
      if (descId && !refs.includes(descId)) {
        issues.push(`${label}: <svg> aria-labelledby does not reference <desc id="${descId}">`);
      }
    }
  }
}

export function validateDropHtmlExample(
  html,
  label,
  { byteLength = Buffer.byteLength(html, 'utf8') } = {},
) {
  const issues = [...checkOssPurity(html, label)];

  if (byteLength === 0 || byteLength > MAX_DROP_BYTES) {
    issues.push(`${label}: byte size ${byteLength} outside (0, ${MAX_DROP_BYTES}]`);
  }
  if (!/^<!doctype html>/i.test(html.trimStart())) {
    issues.push(`${label}: missing <!doctype html>`);
  }
  if (!/<meta\s+charset=["']utf-8["']/i.test(html)) {
    issues.push(`${label}: missing UTF-8 charset meta tag`);
  }
  if (!/<meta\s+name=["']viewport["'][^>]*width=device-width/i.test(html)) {
    issues.push(`${label}: missing responsive viewport meta tag`);
  }

  // Heading hierarchy: exactly one h1, at least one h2, and no skipped levels.
  const headings = [...html.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
  const h1Count = headings.filter((level) => level === 1).length;
  if (h1Count !== 1) {
    issues.push(`${label}: expected exactly one <h1>, found ${h1Count}`);
  }
  if (!headings.includes(2)) {
    issues.push(`${label}: expected at least one <h2>`);
  }
  for (let i = 1; i < headings.length; i += 1) {
    if (headings[i] - headings[i - 1] > 1) {
      issues.push(`${label}: skipped heading rank from h${headings[i - 1]} to h${headings[i]}`);
    }
  }

  // Stable kebab-case section IDs and global ID uniqueness.
  const allIds = [...html.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]);
  const seenIds = new Set();
  for (const id of allIds) {
    if (seenIds.has(id)) {
      issues.push(`${label}: duplicate id="${id}"`);
    }
    seenIds.add(id);
  }
  const sectionTags = [...html.matchAll(/<section\b([^>]*)>/gi)];
  if (sectionTags.length === 0) {
    issues.push(`${label}: expected at least one <section>`);
  }
  for (const match of sectionTags) {
    const idMatch = match[1].match(/\bid=["']([a-z0-9][a-z0-9-]*)["']/);
    if (!idMatch) {
      issues.push(`${label}: <section> missing lowercase kebab-case id attribute`);
    }
  }

  // Wrapping paths and identifiers.
  if (!/overflow-wrap:\s*anywhere/i.test(html) && !/word-break:\s*break-word/i.test(html)) {
    issues.push(`${label}: missing path-wrapping CSS (overflow-wrap: anywhere / word-break)`);
  }

  validateTablesWrapped(html, label, issues);
  validateInlineSvgs(html, label, issues);

  const styleText = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((m) => m[1])
    .join('\n');

  // Visible keyboard focus & light/dark theme support.
  const focusBlocks = [...styleText.matchAll(/:focus-visible\s*\{([^}]*)\}/gis)];
  const hasVisibleOutline = focusBlocks.some((match) => /\boutline\s*:/i.test(match[1]));
  const disablesOutline = focusBlocks.some((match) =>
    /\boutline\s*:\s*(?:none|0(?:px)?)\b/i.test(match[1]),
  );
  if (!hasVisibleOutline) {
    issues.push(`${label}: missing :focus-visible outline rule`);
  }
  if (disablesOutline) {
    issues.push(`${label}: :focus-visible must not disable outline (outline: none/0)`);
  }
  if (!/color-scheme:\s*light dark/i.test(html)) {
    issues.push(`${label}: missing color-scheme: light dark`);
  }
  if (!/@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)/i.test(html)) {
    issues.push(`${label}: missing @media (prefers-color-scheme: dark) theme override`);
  }

  // Inline assets only: forbid CDN/relative asset loads, CSS @import, and raw grant links.
  if (/@import\b/i.test(styleText)) {
    issues.push(`${label}: forbidden CSS @import`);
  }
  for (const urlMatch of styleText.matchAll(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/gi)) {
    const target = urlMatch[1];
    if (!target.startsWith('data:') && !target.startsWith('#')) {
      issues.push(`${label}: forbidden external/relative CSS url(${target})`);
    }
  }

  const forbiddenAssetPatterns = [
    [/<script\b[^>]*\bsrc\s*=/i, 'external/relative <script src>'],
    [/<link\b[^>]*\bhref\s*=/i, 'external/relative <link href>'],
    [
      /<(?:img|source|iframe|audio|video)\b[^>]*\bsrc\s*=\s*["'](?!data:|blob:)[^"']+["']/i,
      'external/relative media src',
    ],
    [/\bhref\s*=\s*["'][^"']*[?&]_fs_drop=[^"']*["']/i, 'raw _fs_drop grant link'],
  ];
  for (const [pattern, description] of forbiddenAssetPatterns) {
    if (pattern.test(html)) {
      issues.push(`${label}: forbidden ${description}`);
    }
  }

  const scriptSources = [
    ...[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]),
    ...[...html.matchAll(/\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map(
      (m) => m[1] ?? m[2] ?? '',
    ),
  ].join('\n');
  const forbiddenJsPatterns = [
    [/\bfetch\s*\(/, 'fetch() call'],
    [/\bXMLHttpRequest\b/, 'XMLHttpRequest usage'],
    [/\bnew\s+WebSocket\b/, 'WebSocket usage'],
    [/\b(?:localStorage|sessionStorage)\b/, 'Web Storage access inside opaque sandbox'],
    [/\bdocument\.cookie\b/, 'document.cookie access inside opaque sandbox'],
  ];
  for (const [pattern, description] of forbiddenJsPatterns) {
    if (pattern.test(scriptSources)) {
      issues.push(`${label}: forbidden ${description}`);
    }
  }

  return issues;
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-drop-skill-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('farmslot-drop SKILL.md documents corrected live CSP, playbook rules, and linked examples', () => {
  const content = readFileSync(dropSkillPath, 'utf8');

  // Corrected live CSP matches gateway clip-http.ts (includes popup escape + frame-ancestors).
  assert.match(
    content,
    /Content-Security-Policy:\s*sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; script-src 'unsafe-inline'; frame-ancestors/,
  );
  assert.doesNotMatch(content, /sandbox allow-scripts;/);
  assert.doesNotMatch(content, /\?grant=/);

  for (const marker of [
    '390',
    '1440',
    'Stable section IDs',
    'Semantic headings',
    'overflow-wrap: anywhere',
    'overflow-x: auto',
    'viewBox',
    '<title>',
    ':focus-visible',
    'prefers-color-scheme: dark',
    '--accent-fg',
    '5 MiB',
    '--slug',
    'viewUrl',
    '?_fs_drop=',
    'allow-popups-to-escape-sandbox',
  ]) {
    assert.ok(content.includes(marker), `farmslot-drop/SKILL.md missing required rule: ${marker}`);
  }

  for (const relExample of EXAMPLE_FILES) {
    assert.ok(
      content.includes(`(${relExample})`),
      `farmslot-drop/SKILL.md must link to ${relExample}`,
    );
    assert.ok(
      existsSync(path.join(dropSkillDir, relExample)),
      `linked example missing on disk: ${relExample}`,
    );
  }
});

test('all farmslot-drop files pass OSS-purity and standalone HTML playbook validation', () => {
  const files = collectFiles(dropSkillDir);
  assert.ok(files.length >= 4, 'expected SKILL.md plus three worked HTML examples');

  for (const file of files) {
    const content = readFileSync(file.full, 'utf8');
    const purityIssues = checkOssPurity(content, file.rel);
    assert.deepEqual(purityIssues, [], `OSS purity failed for ${file.rel}`);

    if (file.rel.endsWith('.html')) {
      const issues = validateDropHtmlExample(content, file.rel);
      assert.deepEqual(issues, [], `HTML playbook validation failed for ${file.rel}`);
    }
  }

  // Architecture diagram example must contain a titled inline SVG.
  const diagramHtml = readFileSync(
    path.join(dropSkillDir, 'examples/architecture-diagram.html'),
    'utf8',
  );
  assert.match(diagramHtml, /<svg\b[^>]*viewBox=/i);
});

test('break-path: HTML drop validator rejects broken examples across every invariant', () => {
  const baseline = readFileSync(
    path.join(dropSkillDir, 'examples/architecture-diagram.html'),
    'utf8',
  );
  assert.deepEqual(validateDropHtmlExample(baseline, 'baseline'), []);

  const brokenCases = [
    [
      'missing section id',
      baseline.replace('id="pipeline-diagram"', ''),
      /missing lowercase kebab-case id/,
    ],
    [
      'duplicate id',
      baseline.replace('id="stage-inspector"', 'id="pipeline-diagram"'),
      /duplicate id="pipeline-diagram"/,
    ],
    [
      'skipped heading rank',
      baseline.replace('<h2 id="heading-diagram">', '<h4>'),
      /skipped heading rank/,
    ],
    [
      'external CDN script',
      baseline.replace('</body>', '<script src="https://cdn.example.com/app.js"></script></body>'),
      /external\/relative <script src>/,
    ],
    [
      'CSS @import',
      baseline.replace('<style>', '<style>@import url("https://cdn.example.com/theme.css");'),
      /forbidden CSS @import/,
    ],
    [
      'relative image asset',
      baseline.replace('</body>', '<img src="./diagram.png" alt="external" /></body>'),
      /external\/relative media src/,
    ],
    [
      'raw _fs_drop grant link',
      baseline.replace(
        '</body>',
        '<a href="/drops/demo?_fs_drop=123456.abcdef.token">Raw</a></body>',
      ),
      /raw _fs_drop grant link/,
    ],
    [
      'raw _fs_drop grant link with spaced href attribute',
      baseline.replace(
        '</body>',
        '<a href = "/drops/demo?_fs_drop=123456.abcdef.token">Raw</a></body>',
      ),
      /raw _fs_drop grant link/,
    ],
    [
      'network fetch() call',
      baseline.replace('syncThemeButton();', "fetch('https://example.com/data.json');"),
      /fetch\(\) call/,
    ],
    [
      'localStorage access',
      baseline.replace('syncThemeButton();', "localStorage.setItem('theme', 'dark');"),
      /Web Storage access/,
    ],
    [
      'untitled SVG',
      baseline.replace(/<title\s+id="pipeline-svg-title"[\s\S]*?<\/title>/i, ''),
      /<svg> missing <title>/,
    ],
    [
      'fixed-width SVG',
      baseline.replace('class="diagram-svg"', 'class="diagram-svg" width="900"'),
      /must omit fixed pixel width/,
    ],
    [
      'broken SVG aria-labelledby reference',
      baseline.replace(
        'aria-labelledby="pipeline-svg-title pipeline-svg-desc"',
        'aria-labelledby="missing-svg-id pipeline-svg-desc"',
      ),
      /references missing id "missing-svg-id"/,
    ],
    [
      'missing focus-visible ring',
      baseline.replace(':focus-visible {', '.removed-focus {'),
      /missing :focus-visible outline/,
    ],
    [
      'focus-visible outline none',
      baseline.replace('outline: 2px solid var(--focus);', 'outline: none;'),
      /must not disable outline/,
    ],
    [
      'subsequent focus-visible outline override',
      baseline.replace('</style>', 'button:focus-visible { outline: 0; }\n</style>'),
      /must not disable outline/,
    ],
    [
      'missing dark theme media query',
      baseline.replace('@media (prefers-color-scheme: dark)', '@media (min-width: 99999px)'),
      /missing @media \(prefers-color-scheme: dark\)/,
    ],
    [
      'missing table scroll region tabindex',
      baseline.replace('tabindex="0"', ''),
      /every <table> must be wrapped/,
    ],
    [
      'unwrapped second table',
      baseline.replace('</main>', '<table><tr><td>raw</td></tr></table></main>'),
      /every <table> must be wrapped/,
    ],
    [
      'OSS-purity violation (private path)',
      baseline.replace('packages/cli/src/commands/clip.ts', '/Users/alice/private'),
      /forbidden private\/personal pattern/,
    ],
    [
      'OSS-purity violation (local hostname)',
      baseline.replace('Architecture Diagram', 'workstation.local diagram'),
      /forbidden private\/personal pattern/,
    ],
    [
      'OSS-purity violation (LAN IP)',
      baseline.replace('Sandboxed Drop Publishing', '192.168.1.42 Drop Publishing'),
      /forbidden private\/personal pattern/,
    ],
  ];

  for (const [name, mutated, expectedPattern] of brokenCases) {
    assert.notEqual(mutated, baseline, `break-path "${name}" mutation was a no-op`);
    const issues = validateDropHtmlExample(mutated, name);
    assert.ok(
      issues.some((issue) => expectedPattern.test(issue)),
      `break-path "${name}" did not fail with ${expectedPattern}; got: ${JSON.stringify(issues)}`,
    );
  }

  const oversizeIssues = validateDropHtmlExample(baseline, 'oversize', {
    byteLength: MAX_DROP_BYTES + 1,
  });
  assert.ok(oversizeIssues.some((issue) => /byte size/.test(issue)));
});

test('farmslot-skills copy install includes farmslot-drop examples and detects example drift', () => {
  withTempDir((tmp) => {
    const install = spawnSync(
      process.execPath,
      [
        cliPath,
        'install',
        '--mode',
        'copy',
        '--target',
        tmp,
        '--layout',
        'agents',
        '--include',
        'farmslot-drop',
      ],
      { cwd: packageRoot, encoding: 'utf8' },
    );
    assert.equal(install.status, 0, install.stderr || install.stdout);

    for (const relExample of EXAMPLE_FILES) {
      assert.ok(
        existsSync(path.join(tmp, '.agents', 'skills', 'farmslot-drop', relExample)),
        `copied skill missing ${relExample}`,
      );
    }

    const okCheck = spawnSync(
      process.execPath,
      [cliPath, 'check', '--target', tmp, '--layout', 'agents', '--json'],
      { cwd: packageRoot, encoding: 'utf8' },
    );
    assert.equal(okCheck.status, 0, okCheck.stderr || okCheck.stdout);

    // Drift on an example HTML file must be detected by check.
    writeFileSync(
      path.join(tmp, '.agents', 'skills', 'farmslot-drop', EXAMPLE_FILES[0]),
      '<!doctype html><html><body>drifted</body></html>\n',
      'utf8',
    );
    const driftCheck = spawnSync(
      process.execPath,
      [cliPath, 'check', '--target', tmp, '--layout', 'agents', '--json'],
      { cwd: packageRoot, encoding: 'utf8' },
    );
    assert.equal(driftCheck.status, 1);
    const report = JSON.parse(driftCheck.stdout);
    assert.equal(report.ok, false);
    assert.match(report.issues[0].detail, /examples\/decision-comparison\.html/);
  });
});
