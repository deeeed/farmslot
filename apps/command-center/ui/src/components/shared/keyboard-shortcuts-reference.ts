// What the shortcuts reference (`?`) lists. Loaded with its modal, never at startup.
import { CHORD_ROUTES, type ChordRoute } from '../../utils/keyboard-shortcuts-model.js';

export interface ShortcutEntry {
  /** Alternatives, each a chord such as `Shift+Esc`, or two keys in a row such as `g s`. */
  keys: readonly string[];
  description: string;
}

export interface ShortcutGroup {
  title: string;
  entries: readonly ShortcutEntry[];
}

const ROUTE_LABELS: Readonly<Record<ChordRoute, string>> = {
  sessions: 'Sessions',
  fleet: 'Fleet',
  decisions: 'Needs You',
  prs: 'PRs',
  drops: 'Drops',
  copilot: 'Co-Pilot',
  settings: 'Settings',
};

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'Global',
    entries: [
      { keys: ['Cmd/Ctrl+K'], description: 'Command Palette' },
      { keys: ['Cmd/Ctrl+J'], description: 'Co-Pilot drawer' },
      { keys: ['?'], description: 'This list' },
    ],
  },
  {
    title: 'Navigation',
    entries: [
      ...Object.entries(CHORD_ROUTES).map(([key, route]) => ({
        keys: [`g ${key}`],
        description: `Go to ${ROUTE_LABELS[route]}`,
      })),
      { keys: ['Cmd+[', 'Alt+Left'], description: 'Back' },
      { keys: ['Cmd+]', 'Alt+Right'], description: 'Forward' },
    ],
  },
  {
    title: 'Find',
    entries: [
      {
        keys: ['Cmd/Ctrl+F'],
        description: 'Search box of the open dialog or page; opens a collapsed Sessions rail',
      },
      { keys: ['Cmd/Ctrl+F twice'], description: 'Find on page, from the search box too' },
      { keys: ['Enter', 'Cmd/Ctrl+G'], description: 'Find: next match' },
      { keys: ['Shift+Enter', 'Cmd/Ctrl+Shift+G'], description: 'Find: previous match' },
      { keys: ['Esc'], description: 'Find: close and go back to where you were' },
    ],
  },
  {
    title: 'Sessions & Input',
    entries: [
      { keys: ['i', '/'], description: 'Type in the open chat or terminal' },
      { keys: ['Shift+Esc'], description: 'Leave the input, or go back to it' },
      {
        keys: ['Cmd/Ctrl+Shift+L'],
        description: 'Type in the open chat or terminal, from anywhere',
      },
      { keys: ['Cmd/Ctrl+Shift+D'], description: 'Workspace beside the chat' },
      { keys: ['j', 'Down'], description: 'Workbench: next session' },
      { keys: ['k', 'Up'], description: 'Workbench: previous session' },
      { keys: ['Alt+]', 'Alt+['], description: 'Workbench: next or previous session' },
      { keys: ['Enter'], description: 'Workbench: open the session and type in it' },
      { keys: ['f'], description: 'Workbench: search. Enter opens the first match, Esc leaves' },
      { keys: ['1 – 5'], description: 'Workbench: inspector tab' },
    ],
  },
  {
    title: 'Terminal',
    entries: [
      { keys: ['Shift+Esc', 'Cmd/Ctrl+Shift+L'], description: 'Leave the terminal' },
      { keys: ['Cmd+F', 'Cmd+G'], description: 'Find, from the terminal too' },
      {
        keys: ['Esc', 'Ctrl+C', 'Ctrl+B', 'Ctrl+F'],
        description: 'Sent to the shell, like every other key',
      },
    ],
  },
  {
    title: 'Slot View',
    entries: [
      { keys: ['Alt+[', 'Alt+]'], description: 'Previous or next slot' },
      { keys: ['Cmd/Ctrl+B'], description: 'File sidebar' },
      { keys: ['Cmd/Ctrl+Shift+S'], description: 'Resource panel' },
      { keys: ['Cmd/Ctrl+S'], description: 'Save the open file' },
    ],
  },
];
