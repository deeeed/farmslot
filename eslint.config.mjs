import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const requireFromCommandCenter = createRequire(
  new URL('./apps/command-center/package.json', import.meta.url),
);
const tsconfigRootDir = dirname(fileURLToPath(import.meta.url));

/**
 * Per-workspace raw `eslint` invocations (e.g. `yarn workspace <pkg> lint` and
 * `yarn quality:workspaces`) do not run through `check-eslint-ratchet.mjs`.
 * When `FARMSLOT_ESLINT_RATCHET=1` is unset, derive targeted exemptions for
 * newly re-enabled ratcheted rules directly from `eslint-baseline.json` so raw
 * workspace lint passes on grandfathered files while blocking every new file.
 * Ratcheted runs (`yarn lint`, pre-commit `--files`) always set
 * `FARMSLOT_ESLINT_RATCHET=1` and enforce exact per-file counts across all files.
 */
function rawEslintBaselineOverrides() {
  if (process.env.FARMSLOT_ESLINT_RATCHET === '1') return [];
  const baselinePath = join(tsconfigRootDir, 'scripts/quality/eslint-baseline.json');
  if (!existsSync(baselinePath)) return [];
  const ratchetedRules = new Set(['no-useless-assignment', 'preserve-caught-error']);
  const byRule = new Map();
  try {
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
    for (const entry of parsed.baseline ?? []) {
      const idx = entry.key.lastIndexOf(':');
      if (idx < 0) continue;
      const file = entry.key.slice(0, idx);
      const rule = entry.key.slice(idx + 1);
      if (!ratchetedRules.has(rule)) continue;
      const list = byRule.get(rule) ?? [];
      list.push(file);
      if (file.startsWith('apps/command-center/')) {
        list.push(file.slice('apps/command-center/'.length));
      }
      byRule.set(rule, list);
    }
  } catch {
    return [];
  }
  return [...byRule.entries()].map(([rule, files]) => ({
    files,
    rules: { [rule]: 'off' },
  }));
}

const js = requireFromCommandCenter('@eslint/js');
const prettier = requireFromCommandCenter('eslint-config-prettier');
const simpleImportSort = requireFromCommandCenter('eslint-plugin-simple-import-sort');
const globals = requireFromCommandCenter('globals');
const tseslint = requireFromCommandCenter('typescript-eslint');

const sourceFiles = ['**/*.{js,mjs,cjs,ts,tsx}'];
const jsFiles = ['**/*.{js,mjs,cjs}'];
const tsFiles = ['**/*.{ts,tsx}'];
const unusedOptions = {
  argsIgnorePattern: '^_',
  caughtErrorsIgnorePattern: '^_',
  varsIgnorePattern: '^_',
};

export default [
  {
    ignores: [
      '**/.git/**',
      '.worktrees/**',
      // Agent-tool worktrees checked out inside the repo: their files are
      // other branches' code and must not feed the lint ratchet.
      '.claude/**',
      '.agent/**',
      '.artifact-cache/**',
      // Disposable validation workspaces and their linked runner installations.
      'temp/**',
      // Vendored clones of other repos (ensure-skills-local.sh caches the skills
      // CLI here inside worker repos). Their files belong to another project and
      // must never be autofixed: a `lint:fix` here rewrote three files in a
      // MetaMask/skills checkout.
      '.skills-cache/**',
      // T3 Code native modules, kept byte-identical to upstream (see their UPSTREAM.md).
      'apps/companion/modules/**',
      '**/.yarn/**',
      '**/node_modules/**',
      '**/dist/**',
      // atomic dist builds (scripts/build-dist-atomic.mjs)
      '**/.dist-*/**',
      '**/coverage/**',
      '**/probes/**',
      'apps/command-center/ui/dist/**',
      'apps/command-center-desktop/ui-dist/**',
      'apps/command-center-desktop/release/**',
      'apps/command-center-desktop/release-dev/**',
      'apps/command-center-desktop/staged-deps/**',
      'apps/docs/build/**',
      'apps/docs/.docusaurus/**',
      'apps/companion/.expo/**',
      'apps/companion/android/**',
      'apps/companion/ios/**',
      '.farm-cache/**',
      '.backlog/**',
      '.omc/**',
      '.omx/**',
      '.runs/**',
      '.sandbox/**',
      'projects/**',
      'packages/capture-helper/.build/**',
      'packages/capture-helper/.swiftpm/**',
      'packages/capture-helper/native/**',
      '~/**',
    ],
  },
  {
    ...js.configs.recommended,
    files: sourceFiles,
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: tsFiles,
  })),
  {
    files: sourceFiles,
    languageOptions: {
      parserOptions: {
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
        tsconfigRootDir,
      },
      globals: {
        ...globals.browser,
        ...globals.node,
        fetch: 'readonly',
        WebSocket: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'simple-import-sort': simpleImportSort,
    },
    rules: {
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-control-regex': 'off',
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-useless-assignment': 'error',
      'no-useless-catch': 'error',
      'no-useless-escape': 'off',
      'no-warning-comments': ['error', { terms: ['@deprecated'], location: 'anywhere' }],
      'prefer-const': 'off',
      'preserve-caught-error': 'error',
      'simple-import-sort/exports': 'error',
      'simple-import-sort/imports': [
        'error',
        {
          groups: [
            ['^node:'],
            ['^@?\\w'],
            ['^@farmslot/'],
            ['^\\u0000'],
            ['^\\.\\.(?!/?$)', '^\\.\\./?$'],
            ['^\\./(?=.*/)(?!/?$)', '^\\.(?!/?$)', '^\\./?$'],
          ],
        },
      ],
    },
  },
  {
    files: jsFiles,
    rules: {
      'no-unused-vars': ['error', unusedOptions],
    },
  },
  {
    files: tsFiles,
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
      '@typescript-eslint/no-unused-vars': ['error', unusedOptions],
    },
  },
  {
    // Sanitized HTML must flow through safe-html.ts instead of direct unsafeHTML imports.
    files: sourceFiles,
    ignores: [
      'apps/command-center/ui/src/utils/safe-html.ts',
      'ui/src/utils/safe-html.ts',
      '**/*.test.{js,mjs,cjs,ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'lit/directives/unsafe-html.js',
              message:
                'Use renderSafeHtml / renderSanitizedHtml from utils/safe-html.ts instead of importing unsafeHTML directly.',
            },
          ],
        },
      ],
    },
  },
  {
    // Prevent direct DOM XSS (.innerHTML writes) and unsanitized cookie mutations.
    files: sourceFiles,
    ignores: ['**/*.test.{js,mjs,cjs,ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'AssignmentExpression[left.type="MemberExpression"][left.property.name="innerHTML"]',
          message:
            'Avoid direct .innerHTML writes; render sanitized markup through utils/safe-html.ts or DOM APIs.',
        },
        {
          selector:
            'AssignmentExpression[left.type="MemberExpression"][left.object.name="document"][left.property.name="cookie"]',
          message:
            'Never write document.cookie directly; route browser auth cookies through syncBrowserHttpAuthCookie in gateway-client.ts.',
        },
      ],
    },
  },
  {
    // gateway-client.ts is the sole approved cookie helper (still forbids .innerHTML writes).
    files: ['apps/command-center/ui/src/gateway-client.ts', 'ui/src/gateway-client.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'AssignmentExpression[left.type="MemberExpression"][left.property.name="innerHTML"]',
          message:
            'Avoid direct .innerHTML writes; render sanitized markup through utils/safe-html.ts or DOM APIs.',
        },
      ],
    },
  },
  {
    files: [
      'apps/companion/src/**/*.{js,mjs,cjs,ts,tsx}',
      'apps/docs/**/*.{js,mjs,cjs,ts,tsx}',
      'packages/*/src/**/*.{js,mjs,cjs,ts,tsx}',
      'scripts/**/*.{js,mjs,cjs,ts,tsx}',
      'services/*/src/**/*.{js,mjs,cjs,ts,tsx}',
    ],
    rules: {
      'no-duplicate-imports': [
        'error',
        {
          allowSeparateTypeImports: false,
        },
      ],
    },
  },
  {
    // Host work (commands, processes, host file reads) goes through the typed services in
    // services/gateway/src/host-services. Existing direct callers are grandfathered in the ESLint
    // baseline; a new one fails the ratchet.
    files: ['services/gateway/src/**/*.ts'],
    ignores: [
      'services/gateway/src/host-services/**',
      'services/gateway/src/core/exec.ts',
      // The GitHub service stays in integrations/; its transport reads gh's keyring token.
      'services/gateway/src/**/*.test.ts',
      'services/gateway/src/**/*.live.ts',
      'services/gateway/src/**/*.test-support.ts',
      'services/gateway/src/**/*.fixture.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:child_process',
              message: 'Start processes through a service in src/host-services.',
              allowTypeImports: true,
            },
            {
              name: 'child_process',
              message: 'Start processes through a service in src/host-services.',
              allowTypeImports: true,
            },
          ],
          patterns: [
            {
              regex: '(^|/)core/exec(\\.js)?$|^\\./exec(\\.js)?$',
              message: 'Run commands through a service in src/host-services, not core/exec.',
              allowTypeImports: true,
            },
          ],
        },
      ],
    },
  },
  ...rawEslintBaselineOverrides(),
  prettier,
];
