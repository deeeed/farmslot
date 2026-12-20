import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { COMMAND_CENTER_SURFACES } from '@farmslot/protocol/surfaces/command-center';
import {
  validViewRoute,
  VIEW_QUERY_PARAMETERS,
  viewLinkFromRoute,
  viewRouteFromLink,
} from '@farmslot/protocol/surfaces/view-links';

import { familyRunHash } from '../components/runs/family-observability-url-state.js';
import {
  runDetailArtifactBrowserHash,
  runDetailEvidenceArtifactHash,
  runDetailStepHash,
} from '../components/runs/run-detail-url-state.js';
import { lightboxReportArtifactResolver } from '../components/shared/media-lightbox-model.js';
import { runsHashWithState } from '../state-url-state.js';

test('actual navigation builders round trip through the desktop contract', () => {
  const report = {
    path: 'artifacts/report.html',
    purpose: 'report',
    url: '/api/run-artifact?runId=run-1',
    resolveArtifactUrl: () => '/api/run-artifact?runId=run-1&recipeRunId=recording-1',
  };
  const video = {
    path: 'artifacts/clip.mp4',
    purpose: 'video',
    url: '/api/run-artifact?runId=run-1',
  };
  const target = lightboxReportArtifactResolver(
    report,
    [report, video],
    'https://cc.example/',
  )('clip.mp4');
  assert.ok(target);
  const routes = [
    new URL(target.viewUrl).hash,
    runDetailStepHash('run-1', 'monitor', '#sessions?kind=run&run=run-1'),
    runDetailArtifactBrowserHash(
      'run-1',
      {
        query: 'report',
        types: new Set(['markdown']),
        path: 'artifacts/report.md',
        preview: false,
      },
      '#sessions?kind=run&run=run-1',
    ),
    runDetailEvidenceArtifactHash('run-1', { path: 'artifacts/report.md' }, '#run/run-1'),
    runsHashWithState(
      { tab: 'history', status: 'failed', q: 'release', tag: 'daily', family: 'f1' },
      '#sessions?kind=run',
    )!,
    familyRunHash('f1', 'run-1', { tokens: 'run', evidence: 'all', gate: 'max' }),
  ];
  for (const route of routes) {
    assert.equal(validViewRoute(route), true, route);
    assert.equal(viewRouteFromLink(viewLinkFromRoute(route)), route);
  }
  for (const surface of COMMAND_CENTER_SURFACES) {
    assert.equal(validViewRoute(surface.sampleHash), true, surface.surfaceId);
    for (const key of surface.queryParams)
      assert.ok(VIEW_QUERY_PARAMETERS.has(key), `${surface.surfaceId}: ${key}`);
  }
});

test('navigation parameter declarations cannot drift from desktop sharing', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith('.ts') && !file.endsWith('.test.ts')) files.push(file);
    }
  }
  walk(root);
  const configPath = path.join(root, '../tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath));
  const program = ts.createProgram(files, parsed.options);
  const checker = program.getTypeChecker();
  const missing = new Set<string>();
  const bypassedNavigation = new Set<string>();
  function check(key: string, file: string) {
    // Connection envelopes may carry credentials; replay belongs only to #dev.
    if (['connect', 'replay'].includes(key)) {
      assert.equal(VIEW_QUERY_PARAMETERS.has(key), false, `${key} must remain unshareable`);
      return;
    }
    // These two parameters version /api/run-artifact responses, not hash navigation.
    if (
      file.endsWith('/workspace/ready-workspace-action-presenter.ts') &&
      ['v', 'vsize'].includes(key)
    )
      return;
    if (!VIEW_QUERY_PARAMETERS.has(key)) missing.add(`${path.relative(root, file)}: ${key}`);
  }
  function checkExpression(expression: ts.Expression, file: string) {
    if (ts.isStringLiteralLike(expression)) return check(expression.text, file);
    const type = checker.getTypeAtLocation(expression);
    for (const member of type.isUnion() ? type.types : [type]) {
      if (member.isStringLiteral()) check(member.value, file);
    }
  }
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const ownsHashState =
      file.endsWith('url-state.ts') ||
      /\b(?:parseHashRoute|hashParams|getHashParam|navigateHash|navigationHash)\b|location\.hash/.test(
        source.text,
      );
    function visit(node: ts.Node) {
      const rawHashWrite =
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        /(?:^|\.)location\.hash$/.test(node.left.getText(source));
      const rawHistoryWrite =
        ts.isCallExpression(node) &&
        (/^(?:window\.)?history\.(?:pushState|replaceState)$/.test(
          node.expression.getText(source),
        ) ||
          (node.arguments.length === 3 &&
            ts.isElementAccessExpression(node.expression) &&
            ['history', 'window.history'].includes(node.expression.expression.getText(source))));
      if (
        (rawHashWrite || rawHistoryWrite) &&
        !['utils/url-state.ts', 'utils/view-state.ts', 'testing/fake-view-state.ts'].includes(
          path.relative(root, file),
        )
      )
        bypassedNavigation.add(path.relative(root, file));
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        const argument =
          name === 'getHashParam'
            ? node.arguments[0]
            : ['findHashParam', 'withHashParam'].includes(name)
              ? node.arguments[1]
              : undefined;
        if (argument) checkExpression(argument, file);
      }
      if (
        ownsHashState &&
        ts.isForOfStatement(node) &&
        ts.isCallExpression(node.expression) &&
        node.expression.expression.getText(source) === 'Object.entries' &&
        node.expression.arguments[0] &&
        ts.isObjectLiteralExpression(node.expression.arguments[0])
      ) {
        let writesQuery = false;
        const inspect = (child: ts.Node) => {
          if (
            ts.isCallExpression(child) &&
            ts.isPropertyAccessExpression(child.expression) &&
            ['set', 'delete'].includes(child.expression.name.text) &&
            checker.typeToString(checker.getTypeAtLocation(child.expression.expression)) ===
              'URLSearchParams'
          )
            writesQuery = true;
          ts.forEachChild(child, inspect);
        };
        inspect(node.statement);
        if (writesQuery)
          for (const property of node.expression.arguments[0].properties) {
            if (
              property.name &&
              (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
            )
              check(property.name.text, file);
          }
      }
      // URL state helpers own dynamic query construction. Resolve constants and
      // literal unions, including loop keys such as keyof RunsHashState.
      if (
        ownsHashState &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['get', 'set', 'has', 'delete', 'append'].includes(node.expression.name.text) &&
        node.arguments[0] &&
        checker.typeToString(checker.getTypeAtLocation(node.expression.expression)) ===
          'URLSearchParams'
      ) {
        checkExpression(node.arguments[0], file);
      }
      // Include hand-authored hash links outside the URL-state helpers. Only
      // hash navigation participates; API query parameters are a separate contract.
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const text = node.text;
        let parent: ts.Node | undefined = node.parent;
        let assignedHash = false;
        while (parent && !ts.isStatement(parent)) {
          if (
            ts.isBinaryExpression(parent) &&
            parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            /(?:^|\.)location\.hash$/.test(parent.left.getText(source))
          )
            assignedHash = true;
          if (
            ts.isCallExpression(parent) &&
            ts.isIdentifier(parent.expression) &&
            ['navigateHash', 'navigationHash'].includes(parent.expression.text)
          )
            assignedHash = true;
          parent = parent.parent;
        }
        if (
          assignedHash ||
          text.startsWith('#') ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ) {
          const template =
            ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.parent.parent : null;
          const isHash =
            assignedHash ||
            text.startsWith('#') ||
            (template && ts.isTemplateExpression(template) && template.head.text.startsWith('#'));
          if (isHash)
            for (const match of text.matchAll(/[?&]([a-zA-Z][\w]*)=/g)) check(match[1], file);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(
    [...missing].sort(),
    [],
    'Register navigation keys in the shared view-link contract',
  );
  assert.deepEqual(
    [...bypassedNavigation].sort(),
    [],
    'Route writers must retain shell choices through the shared navigation adapter',
  );
  // Guard the source walk itself against silently scanning an empty directory.
  assert.ok(files.some((file) => readFileSync(file, 'utf8').includes('RUNS_TAB_PARAM')));
});
