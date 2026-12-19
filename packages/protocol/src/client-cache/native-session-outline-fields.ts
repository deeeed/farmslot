import { viewChoiceField, viewListField, viewTextField } from '../surfaces/view-state.js';

/**
 * The chat outline panel (Command Center side panel, Companion sheet). Defaults are omitted, so
 * the open tab, the hidden bookmark kinds and the selected word survive reload and shared links.
 */
export const SESSION_OUTLINE_TABS = ['closed', 'bookmarks', 'words', 'chapters'] as const;
export type SessionOutlineTab = (typeof SESSION_OUTLINE_TABS)[number];

export const SESSION_OUTLINE_FIELDS = {
  tab: viewChoiceField('outline', 'closed', SESSION_OUTLINE_TABS),
  /** Bookmark kinds hidden from the rail and the list. */
  hiddenKinds: viewListField('outlineKinds', [], 'csv'),
  /** The selected word, as `kind:text`. */
  term: viewTextField('outlineTerm', ''),
};
