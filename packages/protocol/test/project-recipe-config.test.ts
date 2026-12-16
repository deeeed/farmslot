import assert from 'node:assert/strict';
import { test } from 'node:test';

import { libraryAppliesToDomain, validateProjectRecipeConfig } from '../src/contracts/config.js';
import {
  isValidKnowledgeRelativePath,
  parseKnowledgeDestinationConfig,
} from '../src/contracts/knowledge-destination.js';

test('declared checks accept normalized library refs and JSON parameters', () => {
  validateProjectRecipeConfig({
    provider: { module: './provider.mjs' },
    checks: [
      { recipe: ' smoke ', params: { enabled: true, amount: 2, nested: [null, { tag: 'proof' }] } },
      { recipe: 'library/check' },
    ],
  });
});

for (const checks of [
  [],
  null,
  {},
  [null],
  [{}],
  [{ recipe: '' }],
  [{ recipe: '../smoke' }],
  [{ recipe: './smoke' }],
  [{ recipe: '/smoke' }],
  [{ recipe: 'C:\\smoke' }],
  [{ recipe: 'smoke.recipe.json' }],
  [{ recipe: 'smoke', typo: true }],
  [{ recipe: 'smoke', params: [] }],
  [{ recipe: 'smoke', params: { amount: Infinity } }],
  [{ recipe: 'smoke' }, { recipe: ' smoke ' }],
]) {
  test(`invalid default checks refuse: ${JSON.stringify(checks)}`, () => {
    assert.throws(
      () => validateProjectRecipeConfig({ provider: { module: './provider.mjs' }, checks }),
      /recipe.checks/,
    );
  });
}

test('recording capability is an explicit runtime capability identifier', () => {
  const provider = { module: './provider.mjs' };
  validateProjectRecipeConfig({ provider, recordingCapability: 'shared-testnet' });
  for (const recordingCapability of ['', ' gate ', '../gate', 2, null])
    assert.throws(
      () => validateProjectRecipeConfig({ provider, recordingCapability }),
      /recordingCapability/,
    );
});

test('exactRevision is an optional boolean on the provider and each library', () => {
  const library = { name: 'team', source: 'team', owner: 'team', revision: 'abc' };
  validateProjectRecipeConfig({
    provider: { module: './provider.mjs', revision: 'abc', exactRevision: true },
    libraries: [{ ...library, exactRevision: false }],
  });
  assert.throws(
    () => validateProjectRecipeConfig({ provider: { module: './p.mjs', exactRevision: 'yes' } }),
    /provider.exactRevision/,
  );
  assert.throws(
    () =>
      validateProjectRecipeConfig({
        provider: { module: './provider.mjs' },
        libraries: [{ ...library, exactRevision: 1 }],
      }),
    /libraries\[0\].exactRevision/,
  );
});

test('packageAliases lists other unique package names for a package provider', () => {
  const provider = { module: '@a/provider/entry', package: '@a/provider' };
  validateProjectRecipeConfig({ provider: { ...provider, packageAliases: ['@b/provider'] } });
  for (const packageAliases of ['@b/provider', [''], [' '], [2], ['@b/p', '@b/p']])
    assert.throws(
      () => validateProjectRecipeConfig({ provider: { ...provider, packageAliases } }),
      /provider.packageAliases/,
    );
  assert.throws(
    () =>
      validateProjectRecipeConfig({
        provider: { module: './provider.mjs', packageAliases: ['@b/provider'] },
      }),
    /provider.packageAliases/,
  );
});

test('the run evidence viewer config accepts its link switch and a template module', () => {
  const provider = { module: './provider.mjs' };
  validateProjectRecipeConfig({ provider, viewer: { link: false, template: './viewer.mjs' } });
  validateProjectRecipeConfig({ provider, viewer: {} });
  for (const [viewer, field] of [
    [null, 'recipe.viewer'],
    [{ link: 'no' }, 'recipe.viewer.link'],
    [{ template: '' }, 'recipe.viewer.template'],
    [{ open: true }, 'recipe.viewer'],
  ] as const)
    assert.throws(() => validateProjectRecipeConfig({ provider, viewer }), new RegExp(field));
});

test('recipe libraries accept optional non-blank domains arrays and reject invalid values', () => {
  const provider = { module: './provider.mjs' };
  const baseLibrary = { name: 'perps', source: './libraries/perps', owner: 'perps' };
  validateProjectRecipeConfig({ provider, libraries: [baseLibrary] });
  validateProjectRecipeConfig({ provider, libraries: [{ ...baseLibrary, domains: [] }] });
  validateProjectRecipeConfig({
    provider,
    libraries: [{ ...baseLibrary, domains: ['perps', ' confirmations '] }],
  });
  for (const domains of [null, 'perps', {}, [123], [''], ['   '], ['perps', '']]) {
    const invalidConfig: unknown = {
      provider,
      libraries: [{ ...baseLibrary, domains }],
    };
    assert.throws(
      () => validateProjectRecipeConfig(invalidConfig),
      /recipe\.libraries\[0\]\.domains/,
    );
  }
});

test('libraryAppliesToDomain matches omitted/empty domains universally and scopes non-empty domains case-insensitively', () => {
  assert.equal(libraryAppliesToDomain({}, undefined), true);
  assert.equal(libraryAppliesToDomain({}, 'confirmations'), true);
  assert.equal(libraryAppliesToDomain({ domains: [] }, undefined), true);
  assert.equal(libraryAppliesToDomain({ domains: [] }, 'generic'), true);

  assert.equal(libraryAppliesToDomain({ domains: ['perps'] }, 'perps'), true);
  assert.equal(libraryAppliesToDomain({ domains: [' Perps '] }, '  PERPS '), true);
  assert.equal(libraryAppliesToDomain({ domains: ['perps'] }, 'confirmations'), false);
  assert.equal(libraryAppliesToDomain({ domains: ['perps'] }, 'generic'), false);
  assert.equal(libraryAppliesToDomain({ domains: ['perps'] }, undefined), false);
  assert.equal(libraryAppliesToDomain({ domains: ['perps'] }, '   '), false);
});

test('recipe libraries accept valid repo and knowledge_path and reject unsafe or blank paths', () => {
  const provider = { module: './provider.mjs' };
  const baseLibrary = {
    name: 'payments',
    source: './libraries/payments',
    owner: 'payments-team',
    domains: ['payments'],
  };
  validateProjectRecipeConfig({
    provider,
    libraries: [
      {
        ...baseLibrary,
        repo: 'git@github.com:example/payments-recipes.git',
        knowledge_path: 'review/antipatterns.md',
      },
    ],
  });
  validateProjectRecipeConfig({
    provider,
    libraries: [
      {
        ...baseLibrary,
        repo: 'https://github.com/example/payments-recipes.git',
        knowledge_path: '  docs/rules/antipatterns.v1.md  ',
      },
    ],
  });

  for (const knowledge_path of [
    '',
    '   ',
    null,
    123,
    '/abs/path.md',
    '../escape.md',
    'review/../escape.md',
    'review/..',
    './review/antipatterns.md',
    'review/./antipatterns.md',
    'review//antipatterns.md',
    'review/',
    'review\\antipatterns.md',
    'C:review/antipatterns.md',
    'review/anti\0patterns.md',
    'review/anti\npatterns.md',
  ]) {
    const invalidConfig: unknown = {
      provider,
      libraries: [{ ...baseLibrary, knowledge_path }],
    };
    assert.throws(
      () => validateProjectRecipeConfig(invalidConfig),
      /recipe\.libraries\[0\]\.knowledge_path/,
      `expected rejection for knowledge_path=${JSON.stringify(knowledge_path)}`,
    );
  }

  for (const repo of ['', '   ', null, 42, 'git@example.com:org/repo\n.git']) {
    const invalidConfig: unknown = {
      provider,
      libraries: [{ ...baseLibrary, repo }],
    };
    assert.throws(
      () => validateProjectRecipeConfig(invalidConfig),
      /recipe\.libraries\[0\]\.repo/,
      `expected rejection for repo=${JSON.stringify(repo)}`,
    );
  }
});

test('isValidKnowledgeRelativePath and parseKnowledgeDestinationConfig validate flat and domain-aware configs', () => {
  assert.equal(isValidKnowledgeRelativePath('review/antipatterns.md'), true);
  assert.equal(isValidKnowledgeRelativePath('antipatterns.md'), true);
  assert.equal(isValidKnowledgeRelativePath('../escape.md'), false);
  assert.equal(isValidKnowledgeRelativePath('/abs/path.md'), false);

  assert.deepEqual(parseKnowledgeDestinationConfig(undefined), { kind: 'absent' });
  assert.deepEqual(
    parseKnowledgeDestinationConfig({
      repo: ' git@github.com:example/rules.git ',
      path: ' review/antipatterns.md ',
    }),
    {
      kind: 'flat',
      entry: {
        repo: 'git@github.com:example/rules.git',
        path: 'review/antipatterns.md',
      },
    },
  );
  assert.deepEqual(
    parseKnowledgeDestinationConfig({
      default: { repo: 'git@github.com:example/shared.git', path: 'review/default.md' },
      by_domain: {
        ' Payments ': { repo: 'git@github.com:example/payments.git', path: 'review/payments.md' },
        CHECKOUT: { repo: 'git@github.com:example/checkout.git', path: 'review/checkout.md' },
      },
    }),
    {
      kind: 'domain-map',
      default: { repo: 'git@github.com:example/shared.git', path: 'review/default.md' },
      byDomain: {
        payments: { repo: 'git@github.com:example/payments.git', path: 'review/payments.md' },
        checkout: { repo: 'git@github.com:example/checkout.git', path: 'review/checkout.md' },
      },
    },
  );

  for (const malformed of [
    null,
    'string',
    [],
    {},
    { repo: 'git@github.com:example/rules.git' },
    { repo: 'git@github.com:example/rules.git', path: '../escape.md' },
    { repo: 'git@github.com:example/rules.git', path: '/abs/path.md' },
    {
      repo: 'git@github.com:example/rules.git',
      path: 'review/a.md',
      by_domain: { payments: { repo: 'git@github.com:example/p.git', path: 'review/p.md' } },
    },
    { by_domain: {} },
    { by_domain: { '': { repo: 'git@github.com:example/p.git', path: 'review/p.md' } } },
    {
      by_domain: {
        payments: { repo: 'git@github.com:example/p.git', path: 'review/p.md' },
        ' PAYMENTS ': { repo: 'git@github.com:example/p2.git', path: 'review/p2.md' },
      },
    },
    {
      by_domain: {
        payments: { repo: 'git@github.com:example/p.git', path: '../escape.md' },
      },
    },
    {
      default: { repo: 'git@github.com:example/shared.git', path: 'review/a.md' },
      unknown_key: true,
    },
  ]) {
    assert.deepEqual(
      parseKnowledgeDestinationConfig(malformed),
      { kind: 'malformed' },
      `expected malformed for ${JSON.stringify(malformed)}`,
    );
  }
});
