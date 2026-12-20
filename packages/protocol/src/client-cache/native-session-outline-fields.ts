import { viewChoiceField, viewListField, viewTextField } from '../surfaces/view-state.js';

/**
 * The chat outline panel (Command Center side panel, Companion sheet). Defaults are omitted, so
 * the open tab, the hidden bookmark kinds and the selected word survive reload and shared links.
 * `bookmarks` lists the landmarks; `all` is the same tab with every bookmark and the kind filter.
 */
export const SESSION_OUTLINE_TABS = ['closed', 'bookmarks', 'all', 'words', 'chapters'] as const;
export type SessionOutlineTab = (typeof SESSION_OUTLINE_TABS)[number];

export const SESSION_OUTLINE_FIELDS = {
  tab: viewChoiceField('outline', 'closed', SESSION_OUTLINE_TABS),
  /** Bookmark kinds hidden from the full list; old links may name kinds that are gone. */
  hiddenKinds: viewListField('outlineKinds', [], 'csv'),
  /** The selected word, as `kind:text`. */
  term: viewTextField('outlineTerm', ''),
};
