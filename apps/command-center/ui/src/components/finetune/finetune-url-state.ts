import type { ReactiveControllerHost } from 'lit';

import { viewChoiceField, viewTextField } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';

export type FinetuneTab = 'index' | 'sft' | 'dpo';

export const FINETUNE_TABS: readonly FinetuneTab[] = ['index', 'sft', 'dpo'];
export const FINETUNE_TAB_FIELD = viewChoiceField<FinetuneTab>('tab', 'index', FINETUNE_TABS);
export const FINETUNE_PROJECT_FIELD = viewTextField('finetuneProject');

export function createFinetuneViewBindings(
  host: ReactiveControllerHost,
  accessors: {
    getProject: () => string;
    setProject: (value: string) => void;
    getTab: () => FinetuneTab;
    setTab: (value: FinetuneTab) => void;
    onRestore: () => void;
  },
): ViewStateBindings {
  return new ViewStateBindings(
    host,
    [
      viewBinding(FINETUNE_PROJECT_FIELD, accessors.getProject, accessors.setProject),
      viewBinding(FINETUNE_TAB_FIELD, accessors.getTab, accessors.setTab),
    ],
    accessors.onRestore,
  );
}

export function finetuneGradeColor(grade?: string): string {
  if (grade === 'good') return colors.statusOk;
  if (grade === 'ok') return colors.statusWarn;
  if (grade === 'bad') return colors.statusFail;
  return colors.textMuted;
}

export function downloadFinetuneJson(data: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
