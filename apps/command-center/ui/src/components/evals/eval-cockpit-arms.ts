import {
  type ConfigTemplateOptionsResult,
  EVAL_LAUNCH_VIEW,
  type EvalTaskProfile,
  evalTaskProfileFlow,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { defaultModelForRunner } from '@farmslot/review-dispatch';

import { getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  visibleDefaultModel,
  visibleReviewDispatchCatalog,
} from '../../utils/runner-visible-models.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { RetainedNotice } from '../shared/retained-notice.js';

import {
  applyCandidateRunner,
  candidateLabel,
  candidateRowForProfile,
  type CandidateTemplateChoice,
  candidateTemplateChoices,
  candidateTemplateForTaskProfile,
  candidateTemplateSummary,
  candidateVariant,
  defaultRows,
  enabledCandidateRows,
  generatedCandidateLabel,
  planCandidateLabel,
  unusedCandidateId,
} from './eval-candidate-model.js';
import { EvalCockpitBasket } from './eval-cockpit-basket.js';
import { renderEvalCockpitCandidateMatrix } from './eval-cockpit-candidate-renderer.js';
import type { CandidateRow } from './eval-cockpit-url-state.js';
import type { EvalSelectedCase } from './eval-suite-helpers.js';

/** The arms of a planned suite, and the fix rounds every one of them gets. */
export abstract class EvalCockpitArms extends EvalCockpitBasket {
  protected _initialModelsPending = true;

  protected _reviewMaxRetries(): number {
    return Number(this._benchView.state.get(EVAL_LAUNCH_VIEW.retries));
  }

  protected _applyInitialModelDefaults(): void {
    if (
      !this._initialModelsPending ||
      this._candidateRows.some((row) => visibleDefaultModel(row.runner) === undefined)
    )
      return;
    this._candidateRows = this._candidateRows.map((row) => ({
      ...row,
      model: defaultModelForRunner(row.runner, visibleReviewDispatchCatalog()) ?? '',
    }));
    this._initialModelsPending = false;
  }

  protected _enabledCandidates(): CandidateRow[] {
    return enabledCandidateRows(this._candidateRows);
  }

  protected _updateRow(id: string, patch: Partial<CandidateRow>): void {
    if ('model' in patch || 'runner' in patch) this._initialModelsPending = false;
    this._candidateRows = this._candidateRows.map((row) =>
      row.id === id ? { ...row, ...patch } : row,
    );
  }

  protected _candidateTemplateChoices(taskProfile: EvalTaskProfile): CandidateTemplateChoice[] {
    return candidateTemplateChoices(taskProfile, this._candidateTemplateOptions);
  }

  protected readonly _templateNotice = new RetainedNotice();
  protected readonly _candidateConfiguration =
    new ResourceQueryController<ConfigTemplateOptionsResult>(this, (state) => {
      this._candidateTemplateOptions = state.data?.options ?? [];
      this._candidateTemplateOptionsLoading = state.status === 'loading';
      const owner = getResourceWorkspaceKey();
      const primary = this._selectedCases[0];
      this._candidateTemplateOptionsError =
        this._templateNotice.read(
          owner
            ? JSON.stringify([
                owner,
                primary?.project || this._project.trim(),
                primary?.taskProfile ?? 'fix-bug',
              ])
            : undefined,
          state.error?.message,
          state.status !== 'ready',
        ) ?? '';
      const res = state.data;
      if (!res) return;
      const taskProfile = this._selectedCases[0]?.taskProfile ?? 'fix-bug';
      const validPaths = new Set([
        '',
        ...res.options.map((option) => `templates/worker/${option.fileName}`),
      ]);
      this._candidateRows = this._candidateRows.map((row) => {
        const customized = Boolean(
          row.templateHash.trim() ||
          row.promptHash.trim() ||
          row.baseRecipePath.trim() ||
          row.baseRecipeHash.trim(),
        );
        // Migrate only the old implicit default. Explicit catalog paths must
        // remain explicit even when legacy worker options do not list them.
        if (
          customized ||
          validPaths.has(row.templatePath) ||
          row.templatePath !== `templates/worker/${taskProfile}.md`
        )
          return row;
        return { ...row, templatePath: '', promptName: taskProfile };
      });
    });

  protected async _loadCandidateTemplateOptions(): Promise<void> {
    const primaryCase = this._selectedCases[0];
    const project = primaryCase?.project || this._project.trim();
    const taskProfile = primaryCase?.taskProfile ?? 'fix-bug';
    this._candidateConfiguration.setQuery(
      !this.mock && project
        ? resourceQuery<ConfigTemplateOptionsResult>(Methods.CONFIG_TEMPLATE_OPTIONS, {
            project,
            flowType: evalTaskProfileFlow(taskProfile),
          })
        : undefined,
    );
  }

  protected _alignDefaultCandidatesToTaskProfile(taskProfile: EvalTaskProfile): void {
    const option =
      this._candidateTemplateChoices(taskProfile)[0] ??
      candidateTemplateForTaskProfile(taskProfile);
    this._candidateRows = this._candidateRows.map((row) => {
      const pathIsKnown = this._candidateTemplateChoices(taskProfile).some(
        (entry) => entry.path === row.templatePath,
      );
      const exactTemplateCustomized = Boolean(
        row.templateHash.trim() ||
        row.promptHash.trim() ||
        row.baseRecipePath.trim() ||
        row.baseRecipeHash.trim(),
      );
      if (!pathIsKnown || exactTemplateCustomized) return row;
      return {
        ...row,
        templatePath: option.path,
        promptName: option.promptName,
      };
    });
  }

  protected _setCandidateRunner(id: string, runner: string): void {
    this._initialModelsPending = false;
    this._candidateRows = this._candidateRows.map((row) => {
      if (row.id !== id) return row;
      return applyCandidateRunner(row, runner);
    });
  }

  protected _setCandidateTemplate(id: string, templatePath: string): void {
    const option = this._candidateTemplateChoices(
      this._selectedCases[0]?.taskProfile ?? 'fix-bug',
    ).find((entry) => entry.path === templatePath);
    this._updateRow(id, {
      templatePath,
      templateHash: '',
      ...(option ? { promptName: option.promptName } : {}),
    });
  }

  protected _generatedCandidateLabel(row: CandidateRow): string {
    const primaryCase = this._selectedCases[0];
    return generatedCandidateLabel(
      row,
      primaryCase,
      this._candidateTemplateChoices(primaryCase?.taskProfile ?? 'fix-bug'),
    );
  }

  /** An arm's name for one case, or for the whole plan. */
  protected _candidateLabel(row: CandidateRow, selectedCase?: EvalSelectedCase): string {
    if (selectedCase) {
      const { taskProfile } = selectedCase;
      return candidateLabel(
        candidateRowForProfile(row, taskProfile),
        selectedCase,
        this._candidateTemplateChoices(taskProfile),
      );
    }
    const choices = this._candidateTemplateChoices(
      this._selectedCases[0]?.taskProfile ?? 'fix-bug',
    );
    return planCandidateLabel(row, this._selectedCases, choices);
  }

  protected _candidateVariant(row: CandidateRow): string {
    const [primary] = this._selectedCases;
    const own = primary ? candidateRowForProfile(row, primary.taskProfile) : row;
    return candidateVariant(own, primary);
  }

  protected _addRow(): void {
    const id = unusedCandidateId(new Set(this._candidateRows.map((row) => row.id)));
    this._candidateRows = [
      ...this._candidateRows,
      {
        ...defaultRows()[0],
        id,
        label: '',
        templateHash: '',
        promptName: 'fix-bug',
      },
    ];
    this._error = '';
  }

  protected _removeRow(id: string): void {
    this._candidateRows = this._candidateRows.filter((row) => row.id !== id);
  }

  protected _renderCandidateMatrix() {
    return renderEvalCockpitCandidateMatrix({
      candidateRows: this._candidateRows,
      visibleModelsError: this._visibleModelsError,
      reviewMaxRetries: this._reviewMaxRetries(),
      setReviewMaxRetries: (value) => {
        this._benchView.state.set(EVAL_LAUNCH_VIEW.retries, value);
      },
      selectedTaskProfile: this._selectedCases[0]?.taskProfile ?? 'fix-bug',
      advancedStrategyOpen: this._advancedStrategyOpen,
      candidateTemplateOptionsLoading: this._candidateTemplateOptionsLoading,
      candidateTemplateOptionsError: this._candidateTemplateOptionsError,
      addRow: () => this._addRow(),
      removeRow: (id) => this._removeRow(id),
      updateRow: (id, patch) => this._updateRow(id, patch),
      setCandidateRunner: (id, runner) => this._setCandidateRunner(id, runner),
      setCandidateTemplate: (id, templatePath) => this._setCandidateTemplate(id, templatePath),
      setAdvancedStrategyOpen: (open) => {
        this._advancedStrategyOpen = open;
      },
      candidateLabel: (row) => this._candidateLabel(row),
      generatedCandidateLabel: (row) => this._generatedCandidateLabel(row),
      candidateTemplateChoices: (taskProfile) => this._candidateTemplateChoices(taskProfile),
      candidateTemplateSummary: candidateTemplateSummary,
      candidateVariant: (row) => this._candidateVariant(row),
    });
  }
}
