import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildFileLinkParentSuffixByPath,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  fileBasename,
  fileLinkLabel,
  formatFilePathPosition,
  inlineCodeFilePathCandidate,
  isAbsolutePath,
  isExplicitRelativePath,
  isHostPath,
  isMarkdownFileLinkLabel,
  isNetworkPath,
  isRelativeFilePath,
  isUncPath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
  isWindowsDrivePathHref,
  joinPath,
  markdownDestinationHostPath,
  newProjectFolderName,
  normalizeMarkdownLinkDestination,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  parseFileUrlHref,
  parseMarkdownFileLink,
  resolveMarkdownFileLinkTarget,
  resolvePastedPath,
  resolvePathLinkTarget,
  resolveWorkspaceFilePath,
  safeDecodeURIComponent,
  splitFilePathPosition,
  splitMarkdownLinkSearchAndHash,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from '../src/t3-links/index.js';

test('path helpers classify Windows, UNC, network, POSIX, and relative paths', () => {
  assert.equal(isWindowsDrivePath('C:\\repo'), true);
  assert.equal(isWindowsDrivePath('d:/repo'), true);
  assert.equal(isWindowsDrivePath('/Users/alice/repo'), false);

  assert.equal(isUncPath('\\\\server\\share\\file.ts'), true);
  assert.equal(isUncPath('//server/share/file.ts'), false);
  assert.equal(isNetworkPath('//server/share/file.ts'), true);
  assert.equal(isNetworkPath('\\\\server\\share\\file.ts'), true);

  assert.equal(isWindowsAbsolutePath('C:/work'), true);
  assert.equal(isWindowsAbsolutePath('\\\\host\\share'), true);
  assert.equal(isAbsolutePath('/tmp/a.ts'), true);
  assert.equal(isAbsolutePath('src/a.ts'), false);
  assert.equal(isHostPath('~/repo'), true);
  assert.equal(isHostPath('relative/path'), false);

  assert.equal(isExplicitRelativePath('./src/a.ts'), true);
  assert.equal(isExplicitRelativePath('../a.ts'), true);
  assert.equal(isExplicitRelativePath('src/a.ts'), false);
});

test('path normalization, folder slugging, basename, and workspace resolution', () => {
  assert.equal(normalizeProjectPathForDispatch('  /Users/alice/repo///  '), '/Users/alice/repo');
  assert.equal(normalizeProjectPathForDispatch('/'), '/');
  assert.equal(normalizeProjectPathForDispatch('C:\\\\'), 'C:\\');
  assert.equal(normalizeProjectPathForComparison('C:/Repo/App/'), 'c:\\repo\\app');
  assert.equal(normalizeProjectPathForComparison('/Users/Alice/Repo/'), '/Users/Alice/Repo');

  assert.equal(newProjectFolderName('Café App!'), 'cafe-app');
  assert.equal(newProjectFolderName('CON'), 'con-project');
  assert.equal(newProjectFolderName('   '), 'project');

  assert.equal(stripSlashPrefixedWindowsDrive('/C:/repo/a.ts'), 'C:/repo/a.ts');
  assert.equal(stripSlashPrefixedWindowsDrive('/Users/alice/a.ts'), '/Users/alice/a.ts');

  assert.equal(fileBasename('/Users/alice/repo/index.ts'), 'index.ts');
  assert.equal(fileBasename('C:\\repo\\src\\'), 'src');

  assert.equal(workspaceRelativeFilePath('/repo/src/a.ts', '/repo'), 'src/a.ts');
  assert.equal(workspaceRelativeFilePath('/repo', '/repo/'), '.');
  assert.equal(workspaceRelativeFilePath('/repo/../secret.ts', '/repo'), null);
  assert.equal(workspaceRelativeFilePath('C:\\Repo\\Src\\a.ts', 'c:/repo'), 'Src/a.ts');
  assert.equal(workspaceRelativeFilePath('/other/a.ts', null), null);

  assert.equal(resolveWorkspaceFilePath('src/a.ts', '/repo/'), '/repo/src/a.ts');
  assert.equal(resolveWorkspaceFilePath('src/a.ts', 'C:\\repo\\'), 'C:\\repo\\src\\a.ts');
  assert.equal(resolveWorkspaceFilePath('/abs/a.ts', '/repo'), '/abs/a.ts');

  assert.equal(resolvePastedPath('~/', "~/'/Users/alice/my repo'"), '/Users/alice/my repo');
  assert.equal(resolvePastedPath('/tmp/', '/tmp//Users/alice/my\\ dir'), '/Users/alice/my dir');
  assert.equal(resolvePastedPath('/tmp', '/tmp/'), '/tmp/');
});

test('file link parsing, formatting, path target resolution, and disambiguated labels', () => {
  assert.deepEqual(parseFileUrlHref('file:///Users/alice/a%20b.ts#L12C4'), {
    path: '/Users/alice/a%20b.ts',
    hash: '#L12C4',
  });
  assert.deepEqual(parseFileUrlHref('file:///C:/repo/a.ts#L9'), {
    path: 'C:/repo/a.ts',
    hash: '#L9',
  });
  assert.deepEqual(parseFileUrlHref('file://fileserver/share/a.ts'), {
    path: '\\\\fileserver\\share\\a.ts',
    hash: '',
  });
  assert.equal(parseFileUrlHref('https://example.com/a.ts'), null);
  assert.equal(parseFileUrlHref('not a url'), null);

  assert.deepEqual(splitFilePathPosition('src/app.ts:42:7'), {
    path: 'src/app.ts',
    line: 42,
    column: 7,
  });
  assert.deepEqual(splitFilePathPosition('src/app.ts', '#L18C3'), {
    path: 'src/app.ts',
    line: 18,
    column: 3,
  });
  assert.equal(
    formatFilePathPosition({ path: 'src/app.ts', line: 42, column: 7 }),
    'src/app.ts:42:7',
  );
  assert.equal(formatFilePathPosition({ path: 'src/app.ts' }), 'src/app.ts');

  assert.equal(joinPath('/Users/alice/', '/src/a.ts', '/'), '/Users/alice/src/a.ts');
  assert.equal(joinPath('C:\\repo\\', 'src/a.ts', '\\'), 'C:\\repo\\src\\a.ts');

  assert.equal(
    resolvePathLinkTarget('src/a.ts:10', '/Users/alice/repo'),
    '/Users/alice/repo/src/a.ts:10',
  );
  assert.equal(
    resolvePathLinkTarget('~/notes.md:2', '/Users/alice/repo'),
    '/Users/alice/notes.md:2',
  );
  assert.equal(
    resolvePathLinkTarget('src/a.ts:3', 'C:\\Users\\alice\\repo'),
    'C:\\Users\\alice\\repo\\src\\a.ts:3',
  );

  const suffixes = buildFileLinkParentSuffixByPath([
    '/repo/apps/companion/src/index.ts',
    '/repo/apps/command-center/src/index.ts',
    '/repo/packages/protocol/src/unique.ts',
  ]);
  assert.equal(suffixes.get('/repo/apps/companion/src/index.ts'), 'companion/src');
  assert.equal(suffixes.get('/repo/apps/command-center/src/index.ts'), 'command-center/src');
  assert.equal(suffixes.has('/repo/packages/protocol/src/unique.ts'), false);
  assert.equal(
    fileLinkLabel({ path: '/repo/apps/companion/src/index.ts', line: 14, column: 2 }, suffixes),
    'index.ts · companion/src · L14:C2',
  );
});

test('markdown link parsing, inline code candidates, extraction, and NTLM network path safety', () => {
  assert.equal(safeDecodeURIComponent('a%20b.ts'), 'a b.ts');
  assert.equal(safeDecodeURIComponent('100%bad%E0%A4%A'), '100%bad%E0%A4%A');
  assert.equal(normalizeMarkdownLinkDestination('  <src/my file.ts>  '), 'src/my file.ts');
  assert.deepEqual(splitMarkdownLinkSearchAndHash('src/a.ts?raw=1#L5'), {
    path: 'src/a.ts',
    hash: '#L5',
  });
  assert.equal(
    markdownDestinationHostPath('file:///Users/alice/my%20file.ts'),
    '/Users/alice/my file.ts',
  );
  assert.equal(markdownDestinationHostPath('file://bad[url'), null);
  assert.equal(isWindowsDrivePathHref('C%3A/repo/a.ts'), true);
  assert.equal(isRelativeFilePath('src/a.ts'), true);
  assert.equal(isRelativeFilePath('/Users/alice/a.ts'), false);

  assert.deepEqual(parseMarkdownFileLink('src/app.ts:12:3'), {
    path: 'src/app.ts',
    line: 12,
    column: 3,
  });
  assert.deepEqual(parseMarkdownFileLink('Makefile'), { path: 'Makefile' });
  assert.equal(parseMarkdownFileLink('https://example.com/a.ts'), null);
  assert.equal(parseMarkdownFileLink('#heading'), null);
  assert.equal(parseMarkdownFileLink('me@example.com'), null);

  assert.equal(isMarkdownFileLinkLabel('app.ts:12', 'src/app.ts:12'), true);
  assert.equal(isMarkdownFileLinkLabel('app.ts:99', 'src/app.ts:12'), false);

  assert.equal(inlineCodeFilePathCandidate('src/app.ts:14'), 'src/app.ts:14');
  assert.equal(inlineCodeFilePathCandidate('allocator.cc:217'), 'allocator.cc:217');
  assert.equal(inlineCodeFilePathCandidate('example.com/foo'), null);
  assert.equal(inlineCodeFilePathCandidate('localhost:3000'), null);
  assert.equal(inlineCodeFilePathCandidate('src/.../app.ts'), null);
  assert.equal(inlineCodeFilePathCandidate('patches/'), null);

  assert.deepEqual(
    extractInlineCodeSpans('See `src/a.ts` and\n```\n`ignored.ts`\n```\nplus `src/b.ts:4`.'),
    ['src/a.ts', 'src/b.ts:4'],
  );
  assert.deepEqual(
    extractMarkdownLinkHrefs(
      'Open [a](src/a.ts "title") and [b](<docs/my file.md>) and [broken](nope',
    ),
    ['src/a.ts', 'docs/my file.md'],
  );

  assert.equal(
    resolveMarkdownFileLinkTarget('src/a.ts:8', '/Users/alice/repo'),
    '/Users/alice/repo/src/a.ts:8',
  );
  // Foreign UNC/network paths are rejected to prevent NTLM leaks; project-owned shares are allowed.
  assert.equal(resolveMarkdownFileLinkTarget('file://evil/share/a.ts', '/Users/alice/repo'), null);
  assert.equal(
    resolveMarkdownFileLinkTarget('file://fileserver/team/repo/a.ts', '\\\\fileserver\\team\\repo'),
    '\\\\fileserver\\team\\repo\\a.ts',
  );
});
