import type { TemplateResult } from 'lit';

import type { WorkbenchPosition } from '@farmslot/protocol';

import type { PanelOwner } from '../../utils/panel-state-storage.js';

import type { WorkbenchTab } from './workbench-model.js';

/** What an address asks the workbench to show. */
export interface NamedWorkbench {
  tabs: readonly WorkbenchTab[];
  position: WorkbenchPosition | '';
}

/** What a screen gives its workbench. The workbench never asks which screen it is on. */
export interface WorkbenchOptions {
  /** Whose position and sizes it uses. */
  route: string;
  /** Whose tabs it shows. Undefined where nothing is saved. */
  owner(): PanelOwner | undefined;
  named(): NamedWorkbench;
  /** Whether the address can name the tab, so that a link to it opens it. */
  nameable(tab: WorkbenchTab): boolean;
  /** Whether the screen can show the tab. */
  known(tab: WorkbenchTab): boolean;
  label(tab: WorkbenchTab): string;
  title?(tab: WorkbenchTab): string;
  render(tab: WorkbenchTab): unknown;
  /** Whether the tab stays mounted while hidden, for what it would lose. */
  keep?(tab: WorkbenchTab): boolean;
  /** What opens when nothing was open yet. */
  home(): WorkbenchTab;
  /** Tabs for an owner saved before the workbench held tabs. */
  seed?(open: Record<string, boolean>): readonly WorkbenchTab[];
  /** Shown over the tabs, which stay mounted. */
  cover?(): TemplateResult | undefined;
  /** Whether the screen has no use for a workbench now. Its tabs come back afterwards. */
  suspended?(): boolean;
  /** What the workbench shows changed, by the operator's hand or not: write the address. */
  changed(byOperator: boolean): void;
}
