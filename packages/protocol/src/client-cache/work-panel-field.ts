import { viewChoiceField } from '../surfaces/view-state.js';

/**
 * The Work Inspector of a chat with an Observable Work unit (Command Center drawer, Companion
 * sheet): closed, or open on one tab. `closed` is the default and is omitted from links.
 */
export const WORK_PANEL_TABS = ['steps', 'proofs', 'git', 'health'] as const;
export type WorkPanelTab = (typeof WORK_PANEL_TABS)[number];
export const WORK_PANEL_FIELD = viewChoiceField('workPanel', 'closed', [
  'closed',
  ...WORK_PANEL_TABS,
] as const);
