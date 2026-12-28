/** Asks the chat view to open a workspace file a message names (a file chip was clicked). */
export interface ChatOpenFileDetail {
  path: string;
  line?: number;
  column?: number;
  /** Alt+click: in the pane the operator is not in. */
  otherPane?: boolean;
}

/**
 * Asks for the changes of a file a turn changed. A view that shows them calls `preventDefault()`;
 * otherwise they open in place.
 */
export interface ChatOpenDiffDetail {
  path: string;
  otherPane: boolean;
}

declare global {
  interface HTMLElementEventMap {
    /** The Files shortcut in a chat whose files the view around it shows. */
    'chat-toggle-files': CustomEvent<void>;
    'chat-open-file': CustomEvent<ChatOpenFileDetail>;
    'chat-open-diff': CustomEvent<ChatOpenDiffDetail>;
  }
}
