import { viewChoiceField, viewListField, viewTextField } from './view-state.js';

export const EVAL_BENCH_VIEW = viewChoiceField('view', 'results', ['results', 'plan', 'datasets']);
export const EVAL_BENCH_GROUP_MODES = ['harness-model', 'model'] as const;
export type EvalBenchGroupMode = (typeof EVAL_BENCH_GROUP_MODES)[number];
export const EVAL_BENCH_GROUP_BY = viewChoiceField(
  'groupBy',
  'harness-model',
  EVAL_BENCH_GROUP_MODES,
);
export const EVAL_PACKAGE_HARNESS = viewTextField('pkgHarness');
export const EVAL_PACKAGE_GROUP = viewChoiceField(
  'pkgGroup',
  'harness-model',
  EVAL_BENCH_GROUP_MODES,
);
export const EVAL_BENCH_FILTERS = {
  problem: viewTextField('problem'),
  area: viewTextField('area'),
  size: viewTextField('size'),
  harness: viewTextField('harness'),
  model: viewTextField('model'),
};
export type EvalBenchFilter = keyof typeof EVAL_BENCH_FILTERS;

export const EVAL_BENCH_TABS = ['patches', 'files', 'acceptance', 'findings', 'drift'] as const;
export type EvalBenchTab = (typeof EVAL_BENCH_TABS)[number];
export const EVAL_BENCH_COMPARE = viewListField('compare', [], 'csv');
export const EVAL_BENCH_TAB = viewChoiceField('tab', 'patches', EVAL_BENCH_TABS);
export const EVAL_BENCH_FILE = viewTextField('file');

export const EVAL_DATASET_VIEW = {
  dataset: viewTextField('dataset'),
  caseId: viewTextField('evalCase'),
  baseline: viewTextField('evalBase'),
  mode: viewChoiceField('evalMode', 'eval', ['eval', 'live']),
  lens: viewChoiceField('evalLens', 'outcome', ['outcome', 'efficiency', 'friction', 'media']),
  axis: viewChoiceField('evalAxis', 'wave', ['wave', 'model', 'harness', 'host']),
  rows: viewChoiceField('evalRows', 'all', ['all', 'misses']),
  hold: viewTextField('evalHold'),
  strict: viewChoiceField('evalStrict', 'all', ['all', 'unnudged']),
  host: viewTextField('evalHost'),
};
