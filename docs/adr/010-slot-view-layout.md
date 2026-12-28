# ADR-010: Slot View Layout — Unified IDE-Like Interface

**Status:** Accepted
**Date:** 2026-03-26
**Amended:** 2026-12-24, see [Amendment 1](#amendment-1-2026-12-24-chat-first) and [Amendment 2](#amendment-2-2026-12-24-ide-mode-is-the-default); 2026-12-28, see [Amendment 3](#amendment-3-2026-12-28-one-view-with-the-chat-docked)
**Relates to:** [ADR-009](009-slot-workspace.md), [ADR-003](003-diff-viewer.md), [ADR-004](004-fleet-map.md), [PRD](../PRD-command-center-canonical.md) — Feature C7

## Context

ADR-009 defined a separate "Slot Workspace" view for browsing files and diffs. In practice, the slot-detail view (health, actions, task progress) and the workspace view (files, git, editor) serve the same user at the same time — Arthur inspecting a running agent. Having two separate views with tabs creates friction and wastes space (the detail view has sparse content that doesn't fill its panels).

VS Code provides the reference pattern: a unified view with an icon activity bar, collapsible sidebar panels, a main editor area, and a persistent terminal.

## Decisions

### A. How should slot-detail and workspace relate?

**Chosen: Merge into a single `slot-view` component.** One route (`#slot/{slotId}`), one component, one view. No tabs between "detail" and "workspace" — they coexist.

The sidebar contains all context (files, git changes, slot info, actions, task progress) as collapsible sections. The main area is always the editor. The terminal is always at the bottom.

**Not chosen:** Separate tabs (Detail / Workspace). The detail tab had too little content to justify its own view. Switching back and forth to check health while browsing code adds friction.

**Not chosen:** Separate routes (`#slot/` vs `#workspace/`). Forces full component teardown/rebuild on navigation. Loses terminal state, scroll positions, open tabs.

### B. How should the sidebar be organized?

**Chosen: VS Code-style activity bar + panel content.**

An icon strip on the far left edge of the sidebar (activity bar). Each icon activates a different panel in the sidebar content area:

| Icon           | Panel     | Content                                |
| -------------- | --------- | -------------------------------------- |
| Explorer       | Files     | File tree (lazy-load)                  |
| Search         | Search    | `git grep` results                     |
| Source Control | Changes   | Changed files list + branch info       |
| Info           | Slot Info | Machine, platform, health, agent, task |

Within each panel, collapsible accordion sections where appropriate (e.g., Source Control could show Staged / Unstaged / Untracked).

The Info panel consolidates what was previously in slot-detail: health dots, lifecycle actions (Prepare/Release/Recycle), task progress bar + checklist. Compact vertical layout fits naturally in a sidebar.

**Not chosen:** All sections in one scrollable list (initial implementation). Works but buries less-used sections and doesn't scale as we add more panels (Search, Git Log, etc.).

**Not chosen:** Text tabs at the top of the sidebar. Takes more space than icons and doesn't match the VS Code pattern users already know.

### C. How should search work?

**Chosen: `git grep` via gateway RPC.** No indexing required — `git grep` is fast on any repo size and respects `.gitignore` by default.

Protocol method: `search.query` — params `{ slotId, pattern, options? }`, returns `{ matches: SearchMatch[] }` where `SearchMatch = { file, line, text, before?, after? }`.

Gateway runs: `git grep -n --column -I <pattern>` with optional `-i` (case insensitive), `--glob` (file filter).

UI: search input in the Search panel, results grouped by file, click result opens file at line in the editor.

**Not chosen:** Full-text index (ripgrep server, trigram index). Overkill for single-user read-only browsing. `git grep` handles Example Mobile App's 100k+ files in <500ms.

The read-only browsing assumption is superseded by
[ADR-009 Amendment 1](009-slot-workspace.md#amendment-1-2026-10-20-conditional-file-edits).
The search choice stands.

### D. How should panels be resizable?

**Chosen: Drag handles with mouse event tracking.** Thin (4px) invisible dividers between panels. On mousedown: track mousemove, update width/height state. On mouseup: persist to localStorage.

Two resizable splits:

- Sidebar width (horizontal drag, 150-500px range)
- Terminal height (vertical drag, 100-600px range)

**Not chosen:** CSS `resize` property. Limited to one direction, no custom handle styling, poor UX.

**Not chosen:** Layout library (golden-layout, allotment). Heavyweight dependency for two drag handles.

### E. How should layout state persist?

**Chosen: `localStorage` with a single JSON key.** Stores sidebar width, terminal height, terminal open/closed, accordion section states. Restored on component mount. Saved on every layout change (resize end, section toggle, terminal toggle).

```typescript
interface LayoutPrefs {
  sidebarWidth: number;
  terminalHeight: number;
  terminalOpen: boolean;
  sections: Record<string, boolean>;
}
```

This is layout preference, not session state — it applies across all slots.

### F. How should the component handle Shadow DOM vs light DOM?

**Chosen: Light DOM (`createRenderRoot() { return this; }`).**

Monaco editor and diff2html inject CSS into `document.head`. If the slot-view uses Shadow DOM, that CSS can't reach the editor elements inside the shadow boundary. This was the root cause of Monaco rendering without line numbers, cursor, or input handling.

Light DOM means all CSS is global. Styles are scoped by convention: all selectors prefixed with `slot-view` element selector (e.g., `slot-view .sv-sidebar { ... }`).

The same pattern is used by `app-shell` and `dev-harness` — the three outermost components are all light DOM. Inner components (file-tree, git-changes, tab-bar, terminal-view) keep Shadow DOM since they don't contain Monaco/diff2html.

**Not chosen:** Shadow DOM with adopted stylesheets for Monaco CSS. More correct architecturally, but Monaco's CSS is 309KB and changes across versions — manually adopting it is fragile and hard to maintain.

## Component Layout

```
<slot-view>
  .sv-header            -- back btn, slot ID, lifecycle badge, quick access, editor selector
  .sv-body              -- flex row
    .sv-activity-bar    -- icon strip (Explorer, Search, Source Control, Info)
    .sv-sidebar         -- panel content for selected activity
    .sv-resize-h        -- drag handle (4px)
    .sv-editor          -- tab-bar + code-viewer/diff-review
  .sv-resize-v          -- drag handle (4px)
  .sv-terminal-panel    -- toggle header + terminal-view
```

## Consequences

**Positive:**

- Single view replaces two — less navigation, more context visible at once
- VS Code pattern is familiar to developers — zero learning curve
- `git grep` search is instant with no infrastructure
- Layout persistence means Arthur's preferred arrangement survives refreshes
- Light DOM solves Monaco/diff2html CSS issues permanently

**Negative:**

- Light DOM requires disciplined CSS scoping (all selectors prefixed)
- Single 1300+ line component — may need extraction as it grows
- `git grep` doesn't support regex across files as powerfully as ripgrep (acceptable for v1)

## Amendment 1 (2026-12-24): chat first

Structured chat gives a slot its own conversation, and most visits start and end there. Three statements above no longer hold:

| Before                                     | Now                                                                                                                        |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| The main area is always the editor (A)     | Chat is the main column. Files and diffs open in the workbench                                                             |
| The terminal is always at the bottom (A)   | The terminal is a workbench tab. It is the main column only when a slot has no structured chat                             |
| One saved layout applies to every slot (E) | Open state and tabs are saved per slot, or per run when an address pins another one. Position and size are saved per route |

The activity bar and sidebar of B are gone with them: Files, Search, Changes, Info and the other lists are workbench tabs, opened from one toolbar.

**The workbench** (`components/workbench/`) holds tabs beside the main column, above it, or in two stacked panes beside it. Slot View and Session Detail share it, and it never asks which screen it is on: a screen gives it the tabs it knows, how to render them and whose they are. A link opens its item in the focused pane, or in the other one with `Alt`. An open item gets the focus instead of a second tab. Leaving `split` puts the tabs of both panes into one.

**Only the operator or an address opens a panel.** A waiting ready or review gate shows a card in the chat and a badge. An address opens what it names for that visit, and is saved once the operator changes the workbench.

**Recipe evidence lives in Run Detail.** The Recipe drawer is gone: attempts, their files, the viewer, the quality report, learnings and replay are the Recipe panel of a run's evidence. A run keeps them after its slot moves on, and one screen shows them on every width. Old `#slot/<id>` addresses that name recipe evidence open the same evidence in the run. The ready gate keeps its own short recipe view.

**Storage** replaces the single key of E:

- `farmslot:workbench:v1:<scope>:slot:<slotId>`, `…:run:<runId>` and `…:native:<nodeId>:<sessionId>`: open state and tabs.
- `farmslot:workbench-prefs:v1:<scope>`: position and sizes per route. Sizes of the former layout move here once: the drawer's width becomes the workbench's, and the pinned folder and terminal keep theirs. The widths of the file sidebar and the terminal column have no counterpart and are dropped.

The single `slot-view` component, its one route and light DOM (A, F) stand.

## Amendment 2 (2026-12-24): IDE mode is the default

Chat first made reading source and diffs beside the conversation a matter of arranging tabs. Slot View now has two modes, chosen with `IDE | Chat` in its header. IDE is the default. Amendment 1 describes Chat mode, which is unchanged.

**IDE mode** brings back the activity bar and sidebar of B, and gives every kind of tab a fixed place:

| Place                                              | Holds                                                                               |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Activity bar and sidebar, left                     | Files, Search, Source Control, Branch Changes, Info. Open at first from 1024px wide |
| Editor, middle                                     | Files, diffs, drops and run steps as preview or pinned tabs, in one or two panes    |
| Streams, right of the editor                       | Devices. Closed until the operator or a link opens it                               |
| Panel, docked right (default) or bottom, or hidden | Chat or terminal, with Task, Problems, Comments, Gate and History as its other tabs |

Opening a file never closes the sidebar or the panel. A waiting gate still shows a card and a count only, and is decided in the panel. At 1000px and below one place is shown at a time, chosen from a row of buttons.

**One controller serves both modes.** `SlotLayout` extends the shared workbench and sends each tab to its place, so links, shortcuts and Quick Open call the same methods in either mode. Session Detail keeps the plain workbench.

**The address** names the mode as `layout` when a reader would otherwise see the other one. Slot View alone writes `file` and `tab`, in both modes: a gate it shows reads them and writes nothing, so a reload never opens the gate's file in place of the gate.

**Storage:** the mode, the sidebar, the dock and the sizes apply to every slot, under the `slot-ide` route of `farmslot:workbench-prefs:v1:<scope>`. The editor's tabs, the panel's tool and the streams are saved per slot or run, beside the tabs of Chat mode.

## Amendment 3 (2026-12-28): one view, with the chat docked

Two modes meant two places for the same chat, and a slot saved in Chat mode had no panel and no rail at all. Slot View now has one view: the IDE layout of Amendment 2. The `IDE | Chat` switch, Chat mode, its toolbar and the `layout` address field are gone. An old address that names them opens the one view.

**The panel docks `left`, `right` (default) or `bottom`.** Docked left, it sits between the sidebar and the editor. The dock and a size for each side apply to every slot and survive a reload. Moving the panel never reloads the chat.

**The panel and the rail keep their place when the room runs out.** Slot View goes by its own width, because the app sidebar can take 420px of the window:

| Room                                             | Shown                                                                                     |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| 740px or more, or the panel docked bottom        | Every open place                                                                          |
| Less than 740px, in a window wider than 1000px   | The panel and one other place: the sidebar, the editor or the streams, whichever was last |
| Less than 490px, or a window of 1000px and below | One place at a time, as in Amendment 2                                                    |

**The slot has one list of files.** Its chat has no `Files / Changes` drawer of its own. Every file the chat links to opens in the slot's editor. A file outside the checkout opens there read-only, and is never written into the address. Session Detail, Runs and Sessions keep the drawer.

This replaces the modes of Amendment 2 and what Amendment 1 says about Slot View's main column and toolbar. The shared workbench stays, for Session Detail.

## Amendment 4 (2026-12-28): the chat in a column of its own

Amendment 3 moved the whole panel, so a chat beside the editor took Terminal, Task and Problems with it, and none of them could be read next to the conversation. Now only the chat moves:

| Dock              | Layout, left to right                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `left`            | Chat, activity bar and sidebar, editor over the panel, rail                                    |
| `right` (default) | Activity bar and sidebar, editor over the panel, chat, rail                                    |
| `bottom`          | Activity bar and sidebar, editor over the panel, rail. The chat is the first tab of that panel |

**Beside the editor, the chat and the panel are independent.** The chat has the full height. The panel holds Terminal, Task, Problems and the other tools, never a second Chat tab, and is closed until the operator or a link opens it. Each has its own button in the rail and its own size. It opens with Task until another tool is chosen, never with a gate, and the address names the tool it shows.

**Changing the dock shows the chat and keeps the panel.** Docked below, the chat becomes the tab on screen. When it leaves, the panel has its last tool again if it was open. A slot without structured chat has its terminal in place of the chat.

**The chat has one place in the page.** Styles alone put it left, right or under the tabs of the panel, so it never mounts again and a half-typed message stays.

**Less room** works as in Amendment 3, with the chat in place of the panel: below 740px the chat stays and the panel comes with the editor or the streams. Where one place is shown at a time, the chat is a tab of the panel, whatever the dock.

**Storage:** under `slot-ide`, `panel` keeps saying whether the chat, or the panel that holds it, is open. `tools` says it for the panel beside a chat. `left`, `right` and `bottom` are the three sizes; the panel has `bottom` with and without the chat.

## References

- ADR-009: Slot Workspace Architecture (predecessor)
- ADR-003: Code Diff & Editor — Monaco + diff2html
- VS Code source: Activity Bar + Sidebar + Editor + Panel layout
