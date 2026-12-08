import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import {
  catalogWithRunnerModels,
  catalogWithVisibleModels,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
Object.defineProperty(globalThis, 'location', {
  configurable: true,
  value: new URL('http://localhost/'),
});
const { ReviewDispatchPicker } = await import('./review-dispatch-picker.js');

function markup(value: unknown): string {
  if (Array.isArray(value)) return value.map(markup).join('');
  if (value && typeof value === 'object' && 'strings' in value && 'values' in value) {
    if (Array.isArray(value.strings) && Array.isArray(value.values)) {
      const values = value.values;
      return value.strings.map((text, index) => text + markup(values[index])).join('');
    }
  }
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

test('dispatch and warm review render visible execution chips without dropdowns', () => {
  const picker = new ReviewDispatchPicker();
  picker.viewModel = new ReviewDispatchViewModel({
    context: {
      allowedActions: ['request-review'],
      reviewLineages: [{ repository: 'owner/repo', prNumber: 1, reviewId: 'review-1' }],
    },
    sequence: [{ runner: 'codex', model: null, effort: null, mode: 'warm' }],
  });
  for (const review of [false, true]) {
    picker.review = review;
    const rendered = markup(picker.render());
    assert.doesNotMatch(rendered, /<select\b/i);
    for (const field of ['runner', 'model', 'effort', ...(review ? ['mode'] : [])]) {
      assert.match(
        rendered,
        new RegExp(`role="group"[^>]*data-testid=review-dispatch-${field}(?:\\s|>)`),
      );
      assert.doesNotMatch(
        rendered,
        new RegExp(`<choice-picker\\s+data-testid="review-dispatch-${field}"`),
      );
    }
    if (review) {
      assert.match(rendered, /data-testid=review-dispatch-mode-warm/);
      assert.match(rendered, /data-testid=review-dispatch-mode-cold/);
      assert.match(rendered, /Retained session, changes since review/);
    } else {
      assert.doesNotMatch(rendered, /data-testid=review-dispatch-mode(?:\s|>)/);
    }
    assert.match(rendered, /aria-pressed=true/);
    assert.match(rendered, /data-choice-value=codex/);
    assert.match(rendered, /Other model/);
    assert.doesNotMatch(rendered, /data-testid="review-dispatch-custom-model"/);
    for (const field of review ? ['lineage'] : []) {
      assert.match(
        rendered,
        new RegExp(`<choice-picker\\s+data-testid="review-dispatch-${field}"`),
      );
    }
  }
});

test('saved custom model opens its secondary editor', () => {
  const picker = new ReviewDispatchPicker();
  picker.viewModel = new ReviewDispatchViewModel({
    context: { allowedActions: ['request-review'] },
    sequence: [{ runner: 'codex', model: 'my-custom-model', effort: null, mode: 'cold' }],
  });
  assert.match(markup(picker.render()), /data-testid="review-dispatch-custom-model"/);
});

test('pi models load in place, then group by provider with hints for nodes that lack them', () => {
  const picker = new ReviewDispatchPicker();
  const vm = new ReviewDispatchViewModel({
    context: { allowedActions: ['dispatch'] },
    sequence: [{ runner: 'pi', model: null, effort: null, mode: 'cold' }],
  });
  picker.viewModel = vm;
  const loading = markup(picker.render());
  assert.match(
    loading,
    /data-testid="review-dispatch-model"[^>]*>\s*<span class="choice-button models-loading">Loading models…</,
  );
  assert.doesNotMatch(loading, /data-testid=review-dispatch-model-/);
  // Loading and loaded share one fixed-height model box, so nothing below it moves.
  assert.match(loading, /class="field model-field node-catalog"/);

  vm.setCatalog(
    catalogWithRunnerModels(vm.catalog, {
      runner: 'pi',
      status: 'ready',
      source: 'catalog-command',
      models: [
        { id: 'anthropic/claude-haiku-5-5', reasoningModes: [], listed: true },
        { id: 'xai/grok-4.7', reasoningModes: [], listed: true },
        { id: 'litellm/glm-5p3', reasoningModes: [], listed: true, nodes: ['macpro'] },
        { id: 'litellm/kimi-k3', reasoningModes: [], listed: true, nodes: ['macpro', 'mini'] },
        { id: 'omlx/qwen3.8-27b', reasoningModes: [], listed: true },
      ],
    }),
  );
  const rendered = markup(picker.render());
  assert.doesNotMatch(rendered, /Loading models/);
  assert.match(rendered, /class="field model-field node-catalog"/);
  const order = ['Consensys LiteLLM', 'xAI', 'Anthropic', 'Local'].map((group) =>
    rendered.indexOf(`<span class="choice-group">${group}</span>`),
  );
  assert.ok(
    order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])),
    String(order),
  );
  assert.ok(rendered.indexOf('data-choice-value=litellm/glm-5p3') > order[0]);
  assert.ok(rendered.indexOf('data-choice-value=litellm/glm-5p3') < order[1]);
  assert.match(rendered, /litellm\/glm-5p3 <small class="choice-hint">macpro only<\/small>/);
  assert.match(rendered, /litellm\/kimi-k3 <small class="choice-hint">macpro, mini<\/small>/);
  assert.doesNotMatch(rendered, /xai\/grok-4\.7 <small/);
});

test('non-reasoning Pi model renders off-only effort choices with Runner default · off label and hint', () => {
  const picker = new ReviewDispatchPicker();
  const vm = new ReviewDispatchViewModel({
    context: { allowedActions: ['dispatch'] },
    sequence: [{ runner: 'pi', model: 'litellm/DeepSeek-V4-Flash', effort: null, mode: 'cold' }],
  });
  vm.setCatalog(
    catalogWithRunnerModels(vm.catalog, {
      runner: 'pi',
      status: 'ready',
      source: 'catalog-command',
      models: [
        { id: 'litellm/DeepSeek-V4-Flash', reasoningModes: ['off'], listed: true },
        { id: 'litellm/glm-5p3', reasoningModes: [], listed: true },
      ],
    }),
  );
  picker.viewModel = vm;
  const rendered = markup(picker.render());
  assert.match(rendered, /Runner default · off/);
  assert.match(rendered, /data-testid=review-dispatch-effort-off/);
  assert.doesNotMatch(rendered, /data-testid=review-dispatch-effort-high/);
  assert.doesNotMatch(rendered, /data-testid=review-dispatch-effort-medium/);
  assert.match(rendered, /data-testid="review-dispatch-effort-hint"/);
  assert.match(rendered, /Model does not support thinking \(off only\)/);

  vm.setModel(vm.rows[0].id, 'litellm/glm-5p3');
  const reasoningRendered = markup(picker.render());
  assert.match(reasoningRendered, /Runner default · high/);
  assert.match(reasoningRendered, /data-testid=review-dispatch-effort-high/);
  assert.doesNotMatch(reasoningRendered, /data-testid="review-dispatch-effort-hint"/);
});

test('dispatch execution options stay visible without a disclosure', () => {
  const source = readFileSync(
    new URL('../dispatch/dispatch-wizard-primary-controls-renderer.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /<section[^>]*data-testid="dispatch-execution-options"/);
  assert.doesNotMatch(source, /<details[\s\S]*?renderRunnerModelConfig/);
});

const choiceValue = /\.[\w$]*(?:runner|model|effort)[\w$]*\b/i;
const choiceHandler =
  /\b(?:\w*(?:set|change|select|choose)\w*(?:runner|model|effort)|\w*(?:runner|model|effort)\w*(?:set|change|select|choose))\w*\b|\b(?:runner|model|effort)\s*:/i;

function isChoiceValue(expression: string) {
  // Settings → LLM edits a provider's tier → model map (`tierModels`): gateway configuration,
  // not a run's runner/model/effort choice. Only that property name is exempt.
  return choiceValue.test(expression.replace(/\.tierModels\b/g, ''));
}

function isChoiceHandler(expression: string) {
  // Opening the picker and selecting an ASR voice model are not execution choices.
  const selection = expression
    .replace(/\b[\w$]*(?:voice|speech|transcription)[\w$]*model[\w$]*\b/gi, '')
    .replace(/\b[\w$]*(?:Runner|Model|Effort)PickerOpen\b/gi, '');
  return choiceHandler.test(selection);
}

/** Inspect rendered controls, excluding state adapters and read-only model metadata. */
function hasIndependentChoices(source: string, filename: string): boolean {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  let found = false;
  function visit(node: ts.Node) {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(file) === 'html') {
      const expressions: string[] = [];
      const template = node.template;
      const text = ts.isNoSubstitutionTemplateLiteral(template)
        ? template.text
        : template.head.text +
          template.templateSpans
            .map((span, index) => {
              expressions.push(span.expression.getText(file));
              return `EXPRESSION_${index}_` + span.literal.text;
            })
            .join('');
      for (const control of text.matchAll(/<(?:select|input|button|choice-picker)\b[^>]*>/g)) {
        for (const binding of control[0].matchAll(/(\.value|@\w+)\s*=\s*["']?EXPRESSION_(\d+)_/g)) {
          const expression = expressions[Number(binding[2])];
          if (binding[1] === '.value' ? isChoiceValue(expression) : isChoiceHandler(expression))
            found = true;
        }
      }
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (['TextInput', 'Picker', 'Choice', 'Pressable'].includes(node.tagName.getText(file))) {
        for (const attr of node.attributes.properties) {
          if (
            !ts.isJsxAttribute(attr) ||
            !attr.initializer ||
            !ts.isJsxExpression(attr.initializer)
          )
            continue;
          const expression = attr.initializer.expression?.getText(file) ?? '';
          if (
            attr.name.getText(file) === 'value'
              ? isChoiceValue(expression)
              : /^(onPress|onChange|onChangeText|onValueChange)$/.test(attr.name.getText(file)) &&
                isChoiceHandler(expression)
          )
            found = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

test('choice guard catches native, custom and native-app duplicates but permits metadata', () => {
  for (const control of ['select', 'input', 'choice-picker'])
    assert.equal(
      hasIndependentChoices(
        'html`<' + control + ' .value=${candidate.model}></' + control + '>`',
        'fixture.ts',
      ),
      true,
    );
  assert.equal(
    hasIndependentChoices(
      'html`<button @click=${() => vm.setRunner(1, "codex")}>Codex</button>`',
      'fixture.ts',
    ),
    true,
  );
  assert.equal(
    hasIndependentChoices('<TextInput value={candidate.effort} />', 'fixture.tsx'),
    true,
  );
  assert.equal(
    hasIndependentChoices('html`<select .value=${options.publishReview}></select>`', 'fixture.ts'),
    false,
  );
  for (const source of [
    'html`<select .value=${this._draftModel}></select>`',
    'html`<select .value=${this.selectedRunner} @change=${this.onRunnerChange}></select>`',
    '<Pressable onPress={() => setRunnerId(r)} />',
    '<Choice onPress={() => onSelectModel(m)} />',
  ])
    assert.equal(
      hasIndependentChoices(source, source.startsWith('html') ? 'fixture.ts' : 'fixture.tsx'),
      true,
    );
  for (const source of [
    'html`<button @click=${() => this._setRunnerPickerOpen(true)}>Open</button>`',
    '<Pressable onPress={() => handleSelectVoiceModel(model.id)} />',
    '<Pressable disabled={voiceModelSelectionLocked} style={styles.voiceModelChoice} />',
  ])
    assert.equal(
      hasIndependentChoices(source, source.startsWith('html') ? 'fixture.ts' : 'fixture.tsx'),
      false,
    );
  assert.equal(
    hasIndependentChoices('<Metric label="Model" value={run.model} />', 'fixture.tsx'),
    false,
  );
  // A provider tier map is configuration; the exemption covers that property only.
  assert.equal(
    hasIndependentChoices(
      'html`<input .value=${tierModelOverride(this._config?.tierModels, p, tier)} />`',
      'fixture.ts',
    ),
    false,
  );
  assert.equal(
    hasIndependentChoices(
      'html`<input .value=${this._config?.tierModels?.[p] ?? candidate.model} />`',
      'fixture.ts',
    ),
    true,
  );
});

test('CC and Companion render runner/model/effort controls only in their shared pickers', () => {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
  const allowed = new Set([
    'apps/command-center/ui/src/components/shared/review-dispatch-picker.ts',
    'apps/companion/src/features/review-dispatch/ReviewDispatchPicker.tsx',
  ]);
  const duplicates: string[] = [];
  function inspect(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) inspect(path);
      else if (/\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name)) {
        if (
          !allowed.has(relative(repository, path)) &&
          hasIndependentChoices(readFileSync(path, 'utf8'), path)
        )
          duplicates.push(relative(repository, path));
      }
    }
  }
  inspect(join(repository, 'apps/command-center/ui/src'));
  inspect(join(repository, 'apps/companion/src'));
  assert.deepEqual(
    duplicates,
    [],
    'Use the shared review-dispatch picker instead of independent controls',
  );
});

test('a gate row with an unavailable session stays visible in WARM and explains its refusal', () => {
  const picker = new ReviewDispatchPicker();
  picker.review = true;
  picker.viewModel = new ReviewDispatchViewModel({
    context: {
      allowedActions: ['request-review'],
      defaults: { runner: 'codex' },
      lineageOptions: [
        {
          context: { reviewId: 'pipeline-review-run', familyId: 'family' },
          runner: 'codex',
          model: null,
          effort: null,
          reviewedAt: '2026-10-20T00:00:00Z',
          unavailableReason: 'the retained reviewer belongs to a different slot',
        },
      ],
    },
  });
  const rendered = markup(picker.render());
  assert.equal(picker.viewModel.rows[0]?.selection.mode, 'warm');
  assert.match(
    rendered,
    /data-testid="review-dispatch-note">Cannot resume this review: the retained reviewer belongs to a different slot/,
  );
  assert.equal(picker.viewModel.canInvoke('request-review'), false);
});

test('dispatch renders capability strip chips from gateway harnessProfile metadata', () => {
  const picker = new ReviewDispatchPicker();
  const vm = new ReviewDispatchViewModel({
    context: { allowedActions: ['dispatch'] },
    sequence: [{ runner: 'pi', model: null, effort: null, mode: 'cold' }],
  });
  vm.setCatalog(
    catalogWithVisibleModels(vm.catalog, [
      {
        runner: 'pi',
        defaultModel: 'localsparks/deepseek-v4.1-flash',
        defaultConfigured: false,
        configured: false,
        models: [],
        pickerModels: [],
        harnessProfile: {
          id: 'pi-stock',
          runner: 'pi',
          label: 'Pi (Stock)',
          capabilities: {
            subagents: false,
            planMode: false,
            compactionGuard: false,
            structuredTools: true,
            mcp: false,
            nativeChat: true,
          },
        },
      },
      {
        runner: 'claude',
        defaultModel: 'sonnet',
        defaultConfigured: false,
        configured: false,
        models: ['sonnet'],
        pickerModels: ['sonnet'],
        harnessProfile: {
          id: 'claude-official',
          runner: 'claude',
          label: 'Claude Code',
          capabilities: {
            subagents: true,
            planMode: true,
            compactionGuard: true,
            structuredTools: true,
            mcp: true,
            nativeChat: true,
          },
        },
      },
    ]),
  );
  picker.viewModel = vm;

  const piHtml = markup(picker.render());
  assert.match(piHtml, /data-testid="dispatch-harness-capabilities"/);
  assert.match(piHtml, /data-harness-profile-id=pi-stock/);
  assert.match(piHtml, />Single-threaded</);
  assert.match(piHtml, />No subagents</);
  assert.match(piHtml, />No plan mode</);
  assert.match(piHtml, />No compaction guard</);

  vm.setRunner(vm.rows[0].id, 'claude');
  const claudeHtml = markup(picker.render());
  assert.match(claudeHtml, /data-harness-profile-id=claude-official/);
  assert.match(claudeHtml, />Subagents</);
  assert.match(claudeHtml, />Plan mode</);
  assert.match(claudeHtml, />Compaction</);
  assert.match(claudeHtml, />MCP</);
});

test('review-dispatch-picker supports compact attribute for progressive disclosure', () => {
  const picker = new ReviewDispatchPicker();
  picker.compact = true;
  assert.equal(picker.compact, true);
  assert.match(ReviewDispatchPicker.styles.cssText, /:host\(\[compact\]\)\s*\.model-effort/);
  assert.match(
    ReviewDispatchPicker.styles.cssText,
    /:host\(\[compact\]\)\s*\.harness-capability-strip/,
  );
});
