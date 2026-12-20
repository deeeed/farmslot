import {
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionManifestDocument,
} from '@farmslot/protocol';
import { readRecipeCliJsonFile } from '@farmslot/recipe-runner/cli/support';

const text = { type: 'string' } as const;
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

/**
 * The manifest a standalone run uses when the caller names none: the core actions, which need no
 * project, app or device. `manual` is left out because it passes without observing anything.
 */
export const CORE_ACTION_MANIFEST: RecipeActionManifestDocument = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    command: {
      description:
        'Run a shell command in the project root and record its exit code, stdout and stderr. Files written under $RECIPE_ARTIFACTS_DIR can be indexed as evidence.',
      schema: object(
        {
          cmd: text,
          cwd: text,
          timeout_ms: { type: 'integer' },
          allow_failure: { type: 'boolean' },
        },
        ['cmd'],
      ),
      examples: [{ action: 'command', intent: 'Run the CLI.', cmd: 'echo hello', next: 'check' }],
    },
    wait: {
      description: 'Pause for a fixed time, at most 60 seconds.',
      schema: object({ duration_ms: { type: 'integer' } }, ['duration_ms']),
      examples: [
        { action: 'wait', intent: 'Let the debounce pass.', duration_ms: 200, next: 'check' },
      ],
    },
    assert_file: {
      description: 'Assert that a file exists, and optionally that it contains text.',
      schema: object({ path: text, contains: text }, ['path']),
      examples: [
        {
          action: 'assert_file',
          intent: 'The report was written.',
          path: 'dist/report.txt',
          contains: 'ok',
          next: 'done',
        },
      ],
    },
    assert_json: {
      description: 'Assert a value in a JSON file.',
      schema: object({ path: text, assert: { type: 'object' } }, ['path', 'assert']),
      examples: [
        {
          action: 'assert_json',
          intent: 'The export holds two notes.',
          path: 'dist/export.json',
          assert: { path: '$.count', operator: 'eq', value: 2 },
          next: 'done',
        },
      ],
    },
    assert_exit_code: {
      description: 'Assert the exit code an earlier command node recorded.',
      schema: object({ source: text, expected: { type: 'integer' } }, ['source']),
      examples: [
        {
          action: 'assert_exit_code',
          intent: 'Bad input is refused.',
          source: 'run-bad-input',
          expected: 2,
          next: 'done',
        },
      ],
    },
    assert_output: {
      description: 'Assert the stdout or stderr an earlier command node recorded.',
      schema: object(
        {
          source: text,
          stream: { type: 'string', enum: ['stdout', 'stderr'] },
          contains: text,
          match: text,
          assert: { type: 'object' },
        },
        ['source'],
      ),
      examples: [
        {
          action: 'assert_output',
          intent: 'The greeting was printed.',
          source: 'greet',
          contains: 'hello',
          next: 'done',
        },
      ],
    },
    state_read: {
      description: 'Read a value from an earlier node output.',
      schema: object({ source: text, path: text }, ['source']),
      examples: [
        {
          action: 'state_read',
          intent: 'Keep the exit code.',
          source: 'greet',
          path: '$.exitCode',
          next: 'done',
        },
      ],
    },
    switch: {
      description: 'Branch on whether a value equals another; the matching case is `match`.',
      schema: object({ value: text, equals: text }, ['value', 'equals']),
      result_cases: ['match'],
      examples: [
        {
          action: 'switch',
          intent: 'Only macOS has the native path.',
          value: '{{params.os}}',
          equals: 'darwin',
          cases: { match: 'native' },
          default: 'done',
        },
      ],
    },
    watch_logs: {
      description: 'Wait until a log file holds text written during this run.',
      schema: object(
        {
          path: text,
          contains: text,
          scope: { type: 'string', enum: ['run', 'file'] },
          timeout_ms: { type: 'integer' },
        },
        ['path'],
      ),
      examples: [
        {
          action: 'watch_logs',
          intent: 'The server reports it is ready.',
          path: 'logs/server.log',
          contains: 'ready',
          timeout_ms: 5000,
          next: 'done',
        },
      ],
    },
    index_artifacts: {
      description:
        'Add files to the evidence, such as a screenshot an earlier command wrote under $RECIPE_ARTIFACTS_DIR.',
      schema: object({ artifacts: { type: 'array', items: { type: ['string', 'object'] } } }, [
        'artifacts',
      ]),
      examples: [
        {
          action: 'index_artifacts',
          intent: 'Keep the page as a still.',
          artifacts: ['screenshots/page.png'],
          next: 'done',
        },
      ],
    },
  },
};

/** The manifest a standalone run was given, or the core one. The runner validates either. */
export async function standaloneActionManifest(
  file: string | undefined,
): Promise<RecipeActionManifestDocument> {
  if (!file) return CORE_ACTION_MANIFEST;
  return (await readRecipeCliJsonFile(file)) as RecipeActionManifestDocument;
}
