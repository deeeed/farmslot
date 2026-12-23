# RFC: chat-first Slot View and a workspace file index

**Status:** approved plan, 2026-12-23. PR 1 is implemented; PRs 2 to 4 are not started.
**Scope:** Slot View layout and panel state, the workspace file index, and Quick Open in Command Center.
**Supports:** [Command Center PRD](../PRD-command-center-canonical.md), feature C7.
**Amends:** [ADR-010](../adr/010-slot-view-layout.md) in PR 3. See [ADR-010 amendment plan](#adr-010-amendment-plan).
**Prototype:** the Drop `slot-view-chat-first-prototype`.
**Lifecycle:** delete this plan when PR 4 ships. ADR-010 then holds the decisions.

"What the code does today" describes `842bb153bc`, before PR 1.

## Decisions

Approved 2026-12-23.

1. **New ready or review gate:** nothing opens by itself. A chat card and a badge announce it.
2. **What is remembered:** open state per slot, dock position and size per route.
3. **Recipe replay:** Run Detail only.
4. **`Cmd+O`:** opens the same Quick Open as `Cmd+P` for now.
5. **Companion file search and `@` mentions:** later. Desktop Command Center comes first.
6. **Phasing:** four PRs, listed under [Rollout](#rollout).

## ADR-010 amendment plan

PR 3 adds a dated amendment to ADR-010. No new ADR. It replaces three statements and keeps the rest:

| ADR-010 today                          | Amendment                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The main area is always the editor     | Chat is the main column. Files and diffs open in the workbench                                 |
| The terminal is always at the bottom   | The terminal is a workbench tab. It is the main column only when a slot has no structured chat |
| One saved layout applies to every slot | Open state is saved per slot. Position and size are saved per route                            |

It also records that only the operator or an address opens a panel. The single `slot-view` component, its one route and light DOM stand.

## Summary

1. Slot View stays its own screen. Chat becomes its main column. Files, diffs, Drops, run steps, gates and the simulator open in a workbench beside or above it.
2. The Recipe drawer goes, in two steps. Today it also holds the ready and review gates and the only recipe replay available without a pending gate. Those need a new home before we delete it.
3. Panel state is lost because Slot View never saves it. The load-time overrides are a second cause. Removing them alone fixes nothing after a reload.
4. One file index serves `Cmd+P`, `Cmd+O` and `@` mentions, in Slot View and in `#native`.

## What the code does today

### Panel state

`slot-view-layout.ts` saves sizes, the sidebar, the terminal and the activity. It has no field for `_taskPanelOpen`, `_resourcePanelOpen`, `_reviewPanelOpen` or `_runPanelOpen`. Several handlers call `_saveLayout()` after changing one of them, and the change is dropped.

The comment at `slot-view-data-effects.ts:30` says it "overrides stale localStorage". There is no stored value to override.

These places set a panel without the operator asking:

| Where                                     | Effect                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| `slot-view-data-effects.ts:28-32`         | Opens Task on every load of a slot with active work                      |
| `slot-view-data-effects.ts:66,78-81`      | Opens resources after a slot action rereads them, if the slot is working |
| `slot-view-update-effects.ts:47`          | Resets resources from the URL on each slot switch                        |
| `slot-view-url-effects.ts:264-267`        | Closes resources whenever the URL has no `resource`                      |
| `slot-view-connection-effects.ts:34`      | Opens the drawer when the URL has `runId`                                |
| `slot-view-url-effects.ts:80-83`          | Same, on a hash change                                                   |
| `slot-view-update-effects.ts:173-176`     | Opens the drawer when a gate or recipe appears                           |
| `slot-view-recipe-run-effects.ts:156-159` | Opens the drawer when recipe runs load                                   |
| `slot-view-recipe-command-effects.ts:102` | Opens the drawer again when a replay finishes                            |

Line 78 no longer opens resources on a plain load. `bindSlotViewResources` allows it only when the URL names a resource. It still fires after a slot action.

`#native` has the same gap. `workspace` starts `false` in `native-session-view-state.ts`. Only the split ratio is saved.

### File search

- `git.files` runs plain `git ls-files`. It omits untracked files, so a file the worker just created cannot be found. Without `-z`, Git quotes non-ASCII names.
- A directory outside Git returns an empty list, and the UI skips the request. There is no fallback.
- The cache entry has `live: false` and no dependencies. Worker changes do not refresh it.
- The scorer sorts every match and gives all scattered matches the same score. On this repository `svdata` does not return `slot-view-data-effects.ts` in its first five results. `slot-view-data-effects.ts:78` returns nothing.
- `#native` has no file search.

## Slot View and Session Detail stay separate

|                 | Slot View `#slot/<id>`                                      | Session Detail `#native`                     |
| --------------- | ----------------------------------------------------------- | -------------------------------------------- |
| Subject         | A place: machine, checkout, resources, current run          | A conversation, in any directory             |
| Lives           | As long as the slot, across many runs and sessions          | As long as the session                       |
| Owns            | Lifecycle actions, health, lease, run steps, gates, devices | Transcript, model, cost, subagents, rollover |
| With no session | Shows the slot, its last run and a start action             | Shows the launcher                           |

They share these components, each with one owner:

- `native-session-view`, already embedded by Slot View through `terminal-view`.
- A new `workbench-panes`: tabs, panes, position and resize. It extends the split code in `native-session-split*.ts`.
- `native-workspace` readers for files, diffs and Drops, behind one `WorkspaceTarget` of slot or session.
- The file index store, scorer, Quick Open dialog and mention list.

Slot View passes in slot-only tab types: run step, gate, device, host terminal. `workbench-panes` never checks which screen it is on.

A slot whose worker runs in plain tmux has no structured chat. The main column then shows its terminal, and file paths there open the workbench the same way.

## Chat-first layout

Chat fills the screen until something opens. Opening always comes from the operator: a link, Quick Open or a toolbar button.

| Click in chat     | Opens                                            |
| ----------------- | ------------------------------------------------ |
| `path/file.ts:61` | File at line 61                                  |
| Changed-file row  | Diff                                             |
| Drop link         | Drop                                             |
| Run step          | Step output, with a link to run evidence         |
| Simulator link    | Live device stream                               |
| Gate card         | Existing `ready-workspace` or `review-workspace` |

- **Positions.** Side is one pane on the right. Top is one pane above chat, for wide diffs. Split is two stacked panes on the right, such as a diff over the simulator.
- **Target pane.** A link opens in the focused pane. Alt+click uses the other one. An item already open is focused, not duplicated.
- **Leaving Split.** Tabs from both panes merge. None close.
- **Phone width.** The workbench covers chat, and Close returns to it.
- **A new gate.** It adds a chat card and a count on the workbench button. It does not open a pane.

The activity bar becomes tabs: Files, Changes, Search, Info, Terminal, Problems, Comments. Task progress becomes the run-step rows in chat plus a Task tab.

## Remove the Recipe drawer

| Today in the drawer                                                 | Decision                                                                      |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `ready-workspace`, `review-workspace`                               | Move to a Gate tab. Components unchanged                                      |
| Recipe attempts, node evidence, artifact preview, lightbox          | Run Detail evidence                                                           |
| Quality report, worker learnings                                    | Run Detail evidence                                                           |
| Replay for a live or selected recipe                                | Add to Run Detail evidence first. Today only a ready gate offers it elsewhere |
| `isVisualRecipeArtifact`                                            | Move to `workspace/`. `review-evidence.ts` imports it                         |
| Drawer shell, collapsed rail, dismiss keys, auto-open rules         | Delete                                                                        |
| Recipe fields in `slot-view-state.ts` and `SlotViewRecipePresenter` | Delete. `SlotView` extends the state class directly                           |

The drawer and its `slot-view-recipe-*` modules are 14 files and 2,976 lines, plus 962 lines of tests. Some logic moves, so the net deletion will be smaller.

Old links must still work. `packages/protocol/src/surfaces/view-links.ts` builds `#slot/<id>` links with `recipeRun`, `recipeArtifact`, `recipeViewer` and `reviewDrawer=recipe`. Change that builder to target the run, and redirect old addresses when they carry `runId`. Companion uses `recipeRun` on its own routes, so the parameter stays registered.

## Save panel state

### The fix (PR 1)

1. Remove every opener in the table above. The Task panel's `true` default goes too, so a slot starts with its panels closed.
2. Save Task, resources, run steps and the drawer for each slot when the operator opens or closes one. A click saves that panel only, so a panel an address opened is not saved by accident.
3. Restore them on load, on a slot switch, and when the signed-in owner becomes known.
4. A closed drawer leaves the address, along with its `recipe*` and `reviewDrawer` parameters. Otherwise a reload would open it again. `runId` alone no longer opens it.
5. Show a count on the closed drawer while a ready or review gate waits. The chat card follows in PR 3, when chat has the space.
6. `#native` remembers Workspace for each session. Closing it takes `nativeFile` and `nativeDrop` out of the address. Opening it again puts them back.

### Keys

| Key                                                         | Holds                                                   | Added in |
| ----------------------------------------------------------- | ------------------------------------------------------- | -------- |
| `farmslot:workbench:v1:<scope>:slot:<slotId>`               | Which panels are open. Later panes, tabs and active tab | PR 1     |
| `farmslot:workbench:v1:<scope>:native:<nodeId>:<sessionId>` | Same                                                    | PR 1     |
| `farmslot:workbench:v1:<scope>:run:<runId>`                 | Same                                                    | PR 3     |
| `farmslot:workbench-prefs:v1:<scope>`                       | Position and size for each route                        | PR 3     |

`<scope>` comes from the existing `resolveDispatchPreferenceScope`. Opening a pane on one slot leaves the others alone, while your preferred position follows you across slots.

Slots and sessions each keep their 50 most recently changed entries, so a run of new sessions cannot push out a slot. Store tab references only, never file content.

Until PR 3, sizes stay in `farmslot:slot-view-prefs:v2`, which already applies to the whole route. PR 3 imports them once, then removes that key.

### Order of authority

1. The URL wins when it names a file, resource, recipe item or position. This keeps shared links and Back working.
2. Otherwise use the saved entity state.
3. Otherwise start closed.

A shared link opens its item for that visit. It changes the saved state only once the operator changes the workbench. In PR 3 the URL gains one parameter, `workbench` with `side`, `top`, `split` or `closed`, registered in `view-links.ts` and omitted when it matches the default.

## Workspace file index

### Gateway and node

Replace `git.files` with two methods that share one implementation in `packages/capabilities`: `fs.index` takes a slot, and `native.session.workspace.index` takes a session. Both run on the node that holds the files and keep the authorization of their neighbouring read methods.

```ts
interface WorkspaceIndexResult {
  revision: string; // hash of the sorted path list
  source: 'git' | 'rg' | 'walk';
  truncated: boolean;
  full?: string[]; // first read, or the delta base is gone
  delta?: { from: string; added: string[]; removed: string[] };
}
```

1. In Git: `git --no-optional-locks ls-files -z --cached --others --exclude-standard`, minus `ls-files -z --deleted`.
2. Outside Git: `rg --files --hidden --null --no-require-git -g '!.git'`.
3. Without `rg`: a Node directory walk with a fixed ignore list. Nodes are not guaranteed to have `rg`.
4. Always add the current run's task directory. It is normally gitignored, and it is where `TASK.md` and the artifacts are.

The cap is 200,000 paths. The UI says when a list is cut.

On this checkout of 12,714 tracked files, `git ls-files` with untracked files took 255 ms and `rg --files` took 76 ms. That was one run each on a busy host.

### Invalidation

Reuse `WorkspaceObservations`, which already watches the workspace. Its callback discards the event type and filename, so it cannot tell a new file from an edit.

- A workspace event marks the index dirty. It does not list files.
- If a client is subscribed, relist 300 ms after the last event and at most once every 2 seconds.
- Hash the new list. If the revision is unchanged, publish nothing. Editing a file therefore costs clients no traffic.
- If it changed, publish the revision. Clients ask with `since` and get a delta. Keep the last 4 revisions.
- With no watcher, compare the Git index mtime and `HEAD` when Quick Open opens, and relist if either moved or the list is over 30 seconds old. The mtime check alone misses untracked files.

### Client store

Use the persisted resource cache that holds `git.files` now, with its limit of 8 workspaces and 40 MB. Quick Open shows the saved list at once and refreshes behind it. Offline, it shows the saved list with its age. A file with no saved content says so when opened.

### Scorer

The prototype contains a working version in its `scorer` script block, with no DOM access.

1. A 32-bit character mask rejects most paths without reading them.
2. A cheap right-to-left score keeps the best 100. A heap replaces the full sort.
3. An alignment pass orders those 100 and picks the highlighted characters.
4. Typing another character searches only the previous matches.

| Signal                                        | Weight                                  |
| --------------------------------------------- | --------------------------------------- |
| Start of a path segment                       | +10                                     |
| After `-`, `_` or `.`                         | +8                                      |
| CamelCase start                               | +7                                      |
| Consecutive characters                        | +14                                     |
| Character in the filename                     | +6                                      |
| Whole match in the filename                   | +20                                     |
| Exact filename, or filename without extension | +60, +40                                |
| Changed in Git                                | +12                                     |
| Recently opened                               | +24, falling by 2 per place, minimum +4 |

Spaces separate terms that must all match. `:line` and `:line:col` set the position.

### Latency

Each row searches 50,000 paths. The host was overloaded, with a load average between 24 and 31 on 18 cores.

| Scorer                 | Measure                                | p95                    |
| ---------------------- | -------------------------------------- | ---------------------- |
| Today, Node            | Six queries, 30 runs each              | 74 to 272 ms, by query |
| New, headless Chromium | All 592 keystrokes                     | 14.9 ms                |
| New, headless Chromium | Best of 8 runs for each keystroke      | 7.4 ms                 |
| New, headless Chromium | A pasted query with no earlier matches | 28.3 ms                |

The path sets differ: today's scorer ran on this repository's paths repeated, the new one on the prototype's sample tree repeated. The best-of-8 row filters out time lost to other processes. The 15 ms budget needs a repeat on an idle machine before we enforce it.

### Quick Open and mentions

- `Cmd+P` and `Cmd+O` open it, or `Ctrl` off a Mac. Register `find.file` in `keyboard-shortcuts-registry.ts` as customizable and editable. Set `terminal: 'mac'`, because `Ctrl+P` and `Ctrl+O` belong to the shell elsewhere. No current shortcut uses either chord.
- An empty box lists recent files, then changed files.
- Enter opens in the focused pane. Cmd+Enter uses the other pane.
- `@` at the start of a word opens the same results above the composer. Enter or Tab inserts `@path`. The message carries plain text, so every runner can read it.
- `/` commands and skills keep their current behavior.

## Rollout

Four PRs are approved. Each works alone.

| PR                   | Contents                                                                                            | Done when                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Save panel state  | [The fix](#the-fix-pr-1) on the current layout and in `#native`                                     | CDP: close Task on a busy slot, visit Runs and `#native`, return, reload. It stays closed                                                   |
| 2. File index        | Both methods, invalidation, store, scorer, Quick Open, mentions. Removes `git.files`                | Live: a file the worker creates appears within 3 s. An edit sends no index traffic. Works on a remote node, a non-Git directory and offline |
| 3. Chat-first layout | `workbench-panes`, tab types, Gate tab, `workbench` parameter. Gate card in chat. ADR-010 amendment | CDP: every link in the table above opens. A ready gate and a review gate are decided from the workbench                                     |
| 4. Remove the drawer | Replay and attempts in Run Detail, link redirects, deletion                                         | Old links reach the same evidence. Replay runs from Run Detail                                                                              |

PR 4 must follow PR 3, or the slot loses its gates. PRs 1 and 2 can go in either order.

| Budget                                                   | Limit       |
| -------------------------------------------------------- | ----------- |
| Filter a keystroke, 50,000 paths, p95 on an idle machine | 15 ms       |
| Open Quick Open from the saved list, p95                 | 50 ms       |
| First index, 50,000 files, local node, p95               | 1 s         |
| Relists per busy workspace                               | 1 every 2 s |
| Git processes per keystroke                              | 0           |

Each PR also needs a living recipe whose new nodes are shown to fail when the path is broken. The scorer is pure, so it gets unit tests on a fixed path list. Companion needs the link change in PR 4.

## Prototype limits

File contents, runs, the terminal and the simulator are samples. In the Drops viewer, the frame blocks `localStorage`, so state survives route switches but not a reload. Open the HTML file directly to test a reload.
