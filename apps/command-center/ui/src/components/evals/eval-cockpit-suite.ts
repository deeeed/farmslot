import type {
  EvalSuiteCapGetResult,
  EvalSuiteCapUpdateResult,
  EvalTrialResultGetResult,
  QueueItem,
  ResultPackageManifest,
  RunListRow,
} from '@farmslot/protocol';
import { evalSuiteCapGroupId, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceCache, getResourceWorkspaceKey } from '../../resource-cache.js';
import { readFresh, readStored } from '../shared/read-current.js';

import { EvalCockpitArms } from './eval-cockpit-arms.js';
import { launchEvalCockpitLocalSuite } from './eval-cockpit-launcher.js';
import {
  activeEvalRunCount,
  datasetIdForSelectedCases,
  type PackageRow,
  packageRowsForEvalCockpit,
  queuedEvalItemsForCapGroup,
} from './eval-cockpit-model.js';
import {
  applyEvalPackageToLaunchCells,
  syncEvalSuiteCellsFromRuns,
} from './eval-cockpit-suite-sync-model.js';
import { type EvalLaunchCell, patchCell } from './eval-suite-launch-model.js';

/** A launched suite: its slot cap, its cells and the packages its runs return. */
export abstract class EvalCockpitSuite extends EvalCockpitArms {
  protected _applyEvalPackageToCells(
    run: RunListRow,
    pkg: ResultPackageManifest,
    packagePath: string,
  ): void {
    this._suiteCells = applyEvalPackageToLaunchCells(this._suiteCells, run, pkg, packagePath);
  }

  protected _loadEvalPackageForRun(run: RunListRow): void {
    if (this.mock) return;
    const link = run.engineState?.evalExperiment;
    if (!link?.packagePath) return;
    const revision = `${run.id}:${run.updatedAt}:${link.packagePath}`;
    const cached = this._evalPackageSnapshots.get(link.packagePath);
    if (cached?.revision === revision) return;
    if (this._evalPackageLoads.has(revision)) return;
    this._evalPackageLoads.add(revision);
    const applyStored = (result: EvalTrialResultGetResult) => {
      this._evalPackageSnapshots.set(result.candidatePackagePath, {
        revision,
        pkg: result.candidatePackage,
        packagePath: result.candidatePackagePath,
      });
      this._applyEvalPackageToCells(
        result.run,
        result.candidatePackage,
        result.candidatePackagePath,
      );
    };
    readStored<EvalTrialResultGetResult>(
      resourceQuery<EvalTrialResultGetResult>(Methods.EVAL_TRIAL_RESULT_GET, { runId: run.id }),
      applyStored,
    )
      .then(applyStored)
      .catch((error) => {
        this._error = `Failed to load eval package for run ${run.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`;
      })
      .finally(() => {
        this._evalPackageLoads.delete(revision);
      });
  }

  protected _syncSuiteCellsFromRuns(runs: readonly RunListRow[]): void {
    const { cells, packageRunsToLoad } = syncEvalSuiteCellsFromRuns({
      cells: this._suiteCells,
      runs,
      packageSnapshots: this._evalPackageSnapshots,
    });
    this._suiteCells = cells;
    for (const run of packageRunsToLoad) this._loadEvalPackageForRun(run);
  }

  protected _datasetId(): string {
    return datasetIdForSelectedCases(this._selectedCases, this._project);
  }

  protected _capGroupId(datasetId = this._datasetId()): string {
    return evalSuiteCapGroupId(datasetId);
  }

  protected _maybeLoadSlotCapPreview(): void {
    if (
      this.mock ||
      this._suiteCells.length ||
      !this._selectedCases.length ||
      gateway.connectionState !== 'connected'
    )
      return;
    const capGroupId = this._capGroupId();
    if (this._loadedSlotCapGroupId === capGroupId) return;
    if (this._slotCapDirty && this._slotCapDirtyGroupId === capGroupId) return;
    this._loadedSlotCapGroupId = capGroupId;
    const applyStored = (result: EvalSuiteCapGetResult) => {
      if (this._capGroupId() !== result.capGroupId) return;
      if (this._slotCapDirty && this._slotCapDirtyGroupId === result.capGroupId) return;
      this._evalSlotCap = result.cap;
    };
    readStored<EvalSuiteCapGetResult>(
      resourceQuery<EvalSuiteCapGetResult>(Methods.EVAL_SUITE_CAP_GET, { capGroupId }),
      applyStored,
    )
      .then(applyStored)
      .catch((error) => {
        if (this._loadedSlotCapGroupId === capGroupId) this._loadedSlotCapGroupId = '';
        this._error = `Slot cap preview load failed: ${error instanceof Error ? error.message : String(error)}`;
      });
  }

  protected _activeEvalCount(): number {
    const capGroupId = this._suiteCapGroupId || this._capGroupId();
    return activeEvalRunCount(this._runs, capGroupId);
  }

  protected _queuedEvalItems(): QueueItem[] {
    const capGroupId = this._suiteCapGroupId || this._capGroupId();
    return queuedEvalItemsForCapGroup(this._queueItems, capGroupId);
  }

  protected async _setEvalSlotCap(value: number): Promise<void> {
    const previousCap = this._evalSlotCap;
    this._slotCapDirty = true;
    const capGroupId = this._suiteCapGroupId || this._capGroupId();
    this._slotCapDirtyGroupId = capGroupId;
    const cap = Math.max(1, Math.floor(Number.isFinite(value) ? value : 1));
    this._evalSlotCap = cap;
    const requestSeq = ++this._slotCapRequestSeq;
    if (this.mock) return;
    try {
      const result = await gateway.request<EvalSuiteCapUpdateResult>(
        Methods.EVAL_SUITE_CAP_UPDATE,
        {
          capGroupId,
          suiteId: this._datasetId(),
          cap,
        },
        30_000,
      );
      if (requestSeq === this._slotCapRequestSeq) {
        this._evalSlotCap = result.cap;
        this._slotCapDirty = false;
        this._slotCapDirtyGroupId = '';
        this._loadedSlotCapGroupId = result.capGroupId;
      }
    } catch (error) {
      if (requestSeq === this._slotCapRequestSeq) {
        this._evalSlotCap = previousCap;
        this._slotCapDirty = false;
        this._slotCapDirtyGroupId = '';
      }
      this._error = `Slot cap update failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  protected async _slotCapForLaunch(capGroupId: string): Promise<number> {
    if (this.mock) return this._evalSlotCap;
    if (this._slotCapDirty) {
      if (this._slotCapDirtyGroupId === capGroupId) return this._evalSlotCap;
      this._slotCapDirty = false;
      this._slotCapDirtyGroupId = '';
    }
    const cache = getResourceCache();
    const owner = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    if (gateway.connectionState !== 'connected')
      throw new Error('Connect before launching an evaluation');
    if (!cache) throw new Error('The offline store is not open yet');
    const result = await readFresh(
      cache,
      resourceQuery<EvalSuiteCapGetResult>(Methods.EVAL_SUITE_CAP_GET, { capGroupId }),
      () =>
        cache === getResourceCache() &&
        owner === getResourceWorkspaceKey() &&
        connection === gateway.resourceConnectionId &&
        gateway.connectionState === 'connected',
    );
    this._evalSlotCap = result.cap;
    this._loadedSlotCapGroupId = result.capGroupId;
    return result.cap;
  }

  protected _patchSuiteCell(cellId: string, patch: Partial<EvalLaunchCell>): void {
    this._suiteCells = patchCell(this._suiteCells, cellId, patch);
  }

  protected async _launchLocalSuite(): Promise<void> {
    const datasetId = this._datasetId();
    const capGroupId = this._capGroupId(datasetId);
    await launchEvalCockpitLocalSuite({
      mock: this.mock,
      project: this._project,
      evalResultOverride: this.evalResultOverride,
      selectedCases: this._selectedCases,
      rows: this._enabledCandidates(),
      datasetId,
      capGroupId,
      reviewMaxRetries: this._reviewMaxRetries(),
      candidateLabel: (row) => this._candidateLabel(row),
      slotCapForLaunch: (groupId) => this._slotCapForLaunch(groupId),
      candidateTemplateChoices: (taskProfile) => this._candidateTemplateChoices(taskProfile),
      getSuiteCells: () => this._suiteCells,
      setError: (message) => {
        this._error = message;
      },
      setBusy: (message) => {
        this._busy = message;
      },
      setSuiteCapGroupId: (groupId) => {
        this._suiteCapGroupId = groupId;
      },
      setSuiteCells: (cells) => {
        this._suiteCells = cells;
      },
      patchSuiteCell: (cellId, patch) => this._patchSuiteCell(cellId, patch),
      clearEvalPackageSnapshots: () => this._evalPackageSnapshots.clear(),
      resetAppendResults: () => {
        this._appendResults = [];
      },
      resetEvalResultsByCase: () => {
        this._evalResultsByCase = {};
      },
      setEvalResult: (result) => {
        this._evalResult = result;
      },
      recordEvalResultForCase: (selectionId, result) => {
        this._evalResultsByCase = {
          ...this._evalResultsByCase,
          [selectionId]: result,
        };
      },
      markSlotCapSynced: (groupId) => {
        this._slotCapDirty = false;
        this._slotCapDirtyGroupId = '';
        this._loadedSlotCapGroupId = groupId;
      },
    });
  }

  protected _packageRows(): PackageRow[] {
    return packageRowsForEvalCockpit({
      evalResult: this._evalResult ?? this.evalResultOverride,
      evalResultsByCase: this._evalResultsByCase,
      appendResults: this._appendResults,
      appendResultsOverride: this.appendResultsOverride,
      snapshots: this._evalPackageSnapshots.values(),
      suiteCells: this._suiteCells,
    });
  }
}
