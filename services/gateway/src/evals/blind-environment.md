# Blind worker environment

Fresh launches and retained reloads use `withBlindTrialBoundary`. After machine,
project and task exports, `/usr/bin/env -i` constructs the worker's entire
environment from exact names. Non-blind launches keep their environment. `dev`,
`fix-bug` and proof trials build the same environment, and none of them runs under
macOS Seatbelt (ADR-030 Amendment 11; `no-seatbelt-eval-capsule.test.ts` fails if
`sandbox-exec` comes back). Every capsule worker gets
`FARMSLOT_BLIND_TRIAL=1`: recipes keep the trial CDP port through slot
hydration and Pi removes registered provider keys before tool shells start.
Unset names stay unset; empty values, whitespace and newlines are preserved.

No wildcard is admitted. In particular `*_PAT`, `*_TOKEN`, `GH_*`, `GITHUB_*`,
`NPM_*`, npm auth configuration, registry auth, cloud credentials and unknown
provider keys are absent unless an exact runner authentication exception below
requires the name. `GH_CONFIG_DIR` is replaced with an empty capsule directory.
`TMUX`, `TMUX_TMPDIR`, SSH agents, `NODE_OPTIONS`, shell startup variables and
inherited Git configuration cannot cross the boundary.

| Entry                                      | Reason                                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `PATH`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `HOME`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `USER`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `LOGNAME`                                  | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `SHELL`                                    | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `TMPDIR`                                   | Assigned by the boundary to the trial's private temporary directory.                                           |
| `TMP`                                      | Assigned by the boundary to the same private temporary directory.                                              |
| `TEMP`                                     | Assigned by the boundary to the same private temporary directory.                                              |
| `LANG`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `LC_ALL`                                   | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `LC_CTYPE`                                 | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `LC_MESSAGES`                              | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `TZ`                                       | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `TERM`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `COLORTERM`                                | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `NO_COLOR`                                 | Standard process identity, executable search, temporary storage, locale or terminal rendering.                 |
| `TMUX_PANE`                                | Identifies the pane for runner hooks; no socket access is granted.                                             |
| `DISABLE_OMC`                              | Keeps inherited runner plugins disabled.                                                                       |
| `DISABLE_OMX`                              | Keeps inherited runner plugins disabled.                                                                       |
| `FARMSLOT_HOME`                            | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_CONFIG_DIR`                      | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_ROOT`                            | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_CLI`                             | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_TASK_DIR`                        | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_SLOT_ID`                         | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_MACHINE`                         | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_RUN_ID`                          | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_WORKER_RUN_ID`                   | Lets slot cleanup identify the processes this worker started.                                                  |
| `FARMSLOT_NODE22_BIN`                      | Locates task tools, task state or slot identity.                                                               |
| `CORE_NODE_BIN`                            | Selects installed toolchains or project build mode.                                                            |
| `FARMSLOT_POOL_DIR`                        | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_RUNS_DIR`                        | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_NATIVE_STATE_DIR`                | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_LOG_DIR`                         | Locates task tools, task state or slot identity.                                                               |
| `FARMSLOT_SOURCE_RECEIPT`                  | Locates and verifies the admitted immutable task source.                                                       |
| `FARMSLOT_SOURCE_LOCK_DIGEST`              | Locates and verifies the admitted immutable task source.                                                       |
| `FARMSLOT_SOURCE_PACK_ID`                  | Locates and verifies the admitted immutable task source.                                                       |
| `FARMSLOT_SOURCE_PACK_ENTRY`               | Locates and verifies the admitted immutable task source.                                                       |
| `FARMSLOT_RECIPE_SOURCE_TRUST`             | Preserves the task recipe trust classification.                                                                |
| `FARMSLOT_RECIPE_SOURCE_KIND`              | Preserves the task recipe trust classification.                                                                |
| `FARMSLOT_RECIPE_SOURCE_NAME`              | Preserves the task recipe trust classification.                                                                |
| `PI_CODING_AGENT_DIR`                      | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `CODEX_HOME`                               | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `CLAUDE_CONFIG_DIR`                        | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR`          | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `CURSOR_CONFIG_DIR`                        | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `CURSOR_DATA_DIR`                          | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `XDG_CONFIG_HOME`                          | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `XDG_DATA_HOME`                            | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `XDG_CACHE_HOME`                           | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `GROK_HOME`                                | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `OPENCODE_CONFIG`                          | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `OPENCODE_CONFIG_DIR`                      | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `GROK_ASK_USER_QUESTION`                   | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `OPENCODE_PERMISSION`                      | Locates runner-owned configuration or preserves the runner question-tool policy.                               |
| `RECIPE_LIBRARY_PATH`                      | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_RUNTIME_DIR`                       | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_PROJECT_ROOT`                      | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_WALLET_FIXTURE`                    | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_WEB_DAPP_POLICY`                   | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_HARNESS_CHROME_BIN`                | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_HARNESS_BROWSER`                   | Locates project recipe inputs, browser binary or application development server.                               |
| `MM_HARNESS_BIN`                           | Selects the recipe harness version the node pins, instead of the one on `PATH`.                                |
| `TERMINAL_CHROME_BIN`                      | Locates project recipe inputs, browser binary or application development server.                               |
| `WATCHER_PORT`                             | Locates project recipe inputs, browser binary or application development server.                               |
| `METRO_PORT`                               | Locates project recipe inputs, browser binary or application development server.                               |
| `RECIPE_WATCHER_PORT`                      | Locates project recipe inputs, browser binary or application development server.                               |
| `TERMINAL_APP_PORT`                        | Locates project recipe inputs, browser binary or application development server.                               |
| `SIMULATOR_UDID`                           | Selects the assigned Mobile device.                                                                            |
| `DEVICE_UDID`                              | Selects the assigned Mobile device.                                                                            |
| `ADB_SERIAL`                               | Selects the assigned Mobile device.                                                                            |
| `ANDROID_SERIAL`                           | Selects the assigned Mobile device.                                                                            |
| `ANDROID_HOME`                             | Selects installed toolchains or project build mode.                                                            |
| `ANDROID_SDK_ROOT`                         | Selects installed toolchains or project build mode.                                                            |
| `JAVA_HOME`                                | Selects installed toolchains or project build mode.                                                            |
| `DEVELOPER_DIR`                            | Selects installed toolchains or project build mode.                                                            |
| `SDKROOT`                                  | Selects installed toolchains or project build mode.                                                            |
| `ASDF_DATA_DIR`                            | Selects installed toolchains or project build mode.                                                            |
| `ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY` | Resolves partial version aliases in project .nvmrc files under asdf.                                           |
| `NVM_DIR`                                  | Selects installed toolchains or project build mode.                                                            |
| `VOLTA_HOME`                               | Selects installed toolchains or project build mode.                                                            |
| `COREPACK_HOME`                            | Selects installed toolchains or project build mode.                                                            |
| `CI`                                       | Selects installed toolchains or project build mode.                                                            |
| `NODE_ENV`                                 | Selects installed toolchains or project build mode.                                                            |
| `PYTHONDONTWRITEBYTECODE`                  | Selects installed toolchains or project build mode.                                                            |
| `GH_CONFIG_DIR`                            | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | Assigned `1` by the boundary wrapper; stops background runner calls such as the PR badge's `gh`.               |
| `CLAUDE_CODE_TMPDIR`                       | Assigned the trial temporary directory, instead of Claude's default `/tmp/claude-<uid>`.                       |
| `TMPPREFIX`                                | Assigned `zsh` in the trial temporary directory, instead of zsh's default `/tmp/zsh`.                          |
| `ZDOTDIR`                                  | Assigned by the boundary wrapper to the empty `boundary/shell`; zsh reads no home rc.                          |
| `GIT_TERMINAL_PROMPT`                      | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `FARMSLOT_CI_BASE_REF`                     | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `FARMSLOT_BLIND_TRIAL`                     | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `FARMSLOT_BLIND_NO_SKILLS`                 | Assigned `1` in a code review trial only; an ambient value never enters.                                       |
| `FARMSLOT_BLIND_PI_GUARD`                  | Assigned the capsule's Pi `/tmp` guard while that file exists.                                                 |
| `FARMSLOT_BLIND_CLAUDE_GUARD`              | Assigned a native worker's Claude `/tmp` guard while that file exists.                                         |
| `CDP_PORT`                                 | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `RECIPE_CDP_PORT`                          | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_TRACE2_EVENT`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_TRACE2_EVENT_NESTING`                 | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_SSH_COMMAND`                          | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_CONFIG_COUNT`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_CONFIG_KEY_0`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_CONFIG_VALUE_0`                       | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_CONFIG_KEY_1`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_CONFIG_VALUE_1`                       | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                           |
| `GIT_CONFIG_KEY_2`                         | Assigned `commit.gpgsign`; the operator's signing setting cannot reach a key or agent.                         |
| `GIT_CONFIG_VALUE_2`                       | Assigned `false`, so worker commits never start a signing program.                                             |
| `RECIPE_RN_IDB_PATH`                       | Assigned `boundary/bin/idb`, which keeps idb state in the trial directory.                                     |
| `HTTP_PROXY`                               | Assigned `http://127.0.0.1:9` (plus lowercase `http_proxy`) to deny non-allowlisted egress.                    |
| `HTTPS_PROXY`                              | Assigned `http://127.0.0.1:9` (plus lowercase `https_proxy`) to deny non-allowlisted egress.                   |
| `ALL_PROXY`                                | Assigned `http://127.0.0.1:9` (plus lowercase `all_proxy`) to deny non-allowlisted egress.                     |
| `NO_PROXY`                                 | Loaded from `boundary/egress-allowlist` (plus `no_proxy`): loopback and allowlisted model hosts.               |
| `NODE_OPTIONS`                             | Assigned `--require <boundary>/node-egress-guard.cjs` while that file exists; ambient host values never enter. |

`node-egress-guard.cjs` enforces the capsule allowlist at DNS lookup and native
`TCP.prototype.connect` / `connect6`. Real outbound and passthrough connections
to non-allowlisted hosts or IP literals stay blocked and logged, while
in-process HTTP mock interceptors (`nock`, `@mswjs/interceptors`, `msw`) that
replace lookup with loopback and stub `handle.connect` keep working.

The runner registry's `blindModelEnvironment` capability adds the runner's
model authentication, endpoint and provider configuration variables. Authentication
entries are deliberate credential exceptions. Native runner keys stay visible to
that model's tools just as its own login files are. Pi's provider extension holds
the router, LiteLLM and Ollama keys it registers and removes them from its
environment before any tool shell starts; Pi's built-in providers read their keys
from the environment per request, so those remain visible to Pi's tool shells.

| Runner or selected provider            | Additional exact entries                                                                     | Reason                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Claude                                 | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` | Authenticate the Claude runner and select its endpoint.                                                  |
| Codex                                  | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_KEY`, `CODEX_LB_API_KEY`                     | Authenticate the Codex runner and its configured model endpoint.                                         |
| Cursor                                 | `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN`                                                        | Authenticate Cursor.                                                                                     |
| Grok                                   | `GROK_API_KEY`, `XAI_API_KEY`                                                                | Authenticate Grok.                                                                                       |
| Pi or OpenCode, `openai/…`             | `OPENAI_API_KEY`, `OPENAI_BASE_URL`                                                          | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `anthropic/…`          | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`                                                    | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `xai/…`                | `XAI_API_KEY`, `XAI_BASE_URL`                                                                | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `groq/…`               | `GROQ_API_KEY`                                                                               | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `google/…`             | `GEMINI_API_KEY`                                                                             | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `openrouter/…`         | `OPENROUTER_API_KEY`                                                                         | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `litellm/…`            | `LITELLM_API_KEY`, `LITELLM_BASE_URL`                                                        | Authenticate only the selected provider.                                                                 |
| Pi or OpenCode, `codex-lb/…`           | `CODEX_LB_API_KEY`                                                                           | Authenticate only the selected provider.                                                                 |
| Pi, configured router id or `router/…` | `FARMSLOT_PI_ROUTER_KEY`                                                                     | Authenticate only the selected router.                                                                   |
| Pi, `ollama/…`                         | `OLLAMA_API_KEY`                                                                             | Authenticate only Ollama.                                                                                |
| Other providers                        | None                                                                                         | Use runner-owned model/auth configuration; never infer credential names from arbitrary parent variables. |

Pi admits shared non-secret timeout, mode, debug and workspace trust settings
from `PI_CONFIG_ENVIRONMENT`. The extension's `piProviderEnvironment` export adds
only the selected provider's endpoint, authentication and context, token, image,
reasoning and per-model limit settings. Router selection uses the configured
machine router id, including `sparks` or `localsparks`, or its `router` alias.
Unselected provider configuration and keys remain absent. Blind discovery uses
`FARMSLOT_MODEL` to restrict sources, including default Ollama discovery, and
never falls back from the router key to the LiteLLM key.

Pi's default model (`litellm/deepseek-v4p1-flash-1214`) resolves to `litellm/…` and unqualified `grok-*`
models resolve to `xai/…` through its shared model adapter. Custom providers that require another
environment name must add an exact capability entry and a regression test. Prefer the runner's own
config for custom provider authentication.

## Node pool

Core setup resolves its slot with `farmslot internal resolve-slot`, which reads the
node pool. A worker can read the node installation's `pool/*.json`, `env` sections
included, so real credentials must not live there. Today the only credential-named
entry, `FARMSLOT_PI_ROUTER_KEY`, holds the placeholder `local`.

## Ignored leftovers

Trials run on regular slots, whose checkouts keep gitignored state from earlier
runs: task folders under `temp/tasks`, the harness runtime (`status.json`, the
`operations/` ledger, proof output) and env files. A clean `git status` does not
show them. Isolation lists the ignored paths with `git ls-files --others --ignored
--exclude-standard --directory`, in the checkout and in each initialized submodule,
and moves each one into the capsule (`original-ignored/`), outside the checkout. The journal records the list before the first move, and any failure before
the Git swap moves the paths back. Restore, including restore after a killed
isolate, moves each path back; finished-trial cleanup with no Git marker still finishes an unfinished journal (an isolate stopped before its swap, or a restore stopped before the ignored files returned). If the trial created a file at the same path, that file is moved
to the capsule's `trial-ignored/` before the original returns, so nothing is
deleted.

Some paths stay in place (a [code review trial](#code-review-trials) keeps no skills): the project's `blind_keep_ignored` list, plus the
run's own task folder. The default list (`DEFAULT_BLIND_KEEP_IGNORED` in
`ignored-parking.ts`) keeps dependency and build caches (`node_modules`, `.yarn/*`,
iOS Pods and build, Android build and Gradle, `build`, `dist`, `.yalc`,
`.metamask/cache`), the farm-installed agent tooling (`.agents/skills`,
`.claude/skills`, `.skills-cache`, `.cursor/rules`, `.skills.local`,
`.tool-versions`) and local toolchain state (Mobile's
`temp/farmslot/deps-setup.stamp`, `ios/.xcode.env.local`). None of these is an
earlier run's output.

Generated sources move: an earlier run may have built them from its own fix.
Mobile's deps step finds `app/core/InpageBridgeWeb3.js` and the terms-of-use
files missing and reruns `yarn setup` from the base, which costs a setup per
trial. Extension's generated `development/` build files,
`shared/lib/manifestFlags.*` and `development/.webpack` have no prepare step
that regenerates them yet: Extension blind trials need one before they run. Each pattern also matches below any directory, so
`temp/generated-app/node_modules` and `packages/a/.yarn/cache` stay; isolation
enters an ignored directory that holds a kept path and moves only its other
entries. For a `recipeLibraries: []` trial the recipe paths that dispatch deletes
(`recipeCheckoutRoots`) move whole instead, kept entries included, so the slot's originals
return on restore. Git lists a folder that ignores itself together with each entry in it;
isolation moves the folder once. Prepare writes everything else this run uses (runtime
context, `prepare.json`, fixtures, readiness) after isolation, in the fixtures
phase and later. Before isolation it writes the node-support selection outside
the checkout (`.farmslot-runtime`) and, on a local slot, the signing log under
the runtime dir; that log moves aside with the older logs, and later phases
write new ones.

Ignored operator config that prepare does not write is moved aside as well, for
example `android/local.properties` (Android SDK path) or `ios/.xcode.env.local`
(Node path for Xcode builds). The Mobile and Extension packs write their env
files (`.js.env`, `.ios.env`, `.android.env`, `.e2e.env`, `.metamaskrc`) as
fixtures after isolation, and neither writes nor reads those two files. Gradle
then takes the SDK from `ANDROID_HOME`, and Xcode uses the tracked
`ios/.xcode.env`. A slot that relies on either file needs it in the project's
`blind_keep_ignored`.

## Code review trials

A blind review trial's worker reads one change with no skill, from the operator's home or the
checkout, and Claude reads none of the
operator's own instructions. `FARMSLOT_BLIND_NO_SKILLS=1` and the matching runner argument reach that
worker only:

| Runner | Argument                                     | Without it, the runner loads                            |
| ------ | -------------------------------------------- | ------------------------------------------------------- |
| Pi     | `--no-skills`                                | `~/.agents/skills`, `.agents/skills`, `.pi/skills`      |
| Claude | `--disable-slash-commands`                   | `~/.claude/skills`, `.claude/skills`, plugins' skills   |
| Claude | `--setting-sources project`                  | `~/.claude/CLAUDE.md`, `~/.claude/rules`, user settings |
| Codex  | `--config skills.include_instructions=false` | `~/.agents/skills`, even with an isolated `CODEX_HOME`  |

Codex still loads a skill that a prompt names as `$skill`, and has no switch for that. The farm's
prompt to the worker names none, and a mention in the task file is not one.

The trial's record keeps this choice from isolation on, so a trial that was already running when the
farm was upgraded keeps the launch it started with.

Claude keeps its login, the checkout's own `CLAUDE.md` and the `--settings` guard hook. A login set
only in the user's `settings.json` (`env` or `apiKeyHelper`) is not loaded. An operator's
`skipDangerousModePermissionPrompt` reaches a terminal worker through the farm's `--settings` file,
so Claude does not stop at that warning. Both launches also name the operator's `CLAUDE.md` and rules
in the `claudeMdExcludes` setting: Claude reads every parent directory's `.claude/CLAUDE.md`, so a
checkout below the home directory would find them again. The terminal launch also leaves out the
operator's `UserPromptSubmit` hooks, and does not start if its settings cannot be installed. Its `/compact` command is off as well;
automatic compaction still runs. Other runners have no such switch here.

Prepare uses the built-in `blind-review` profile, unless the run names one: the `git` and `deps`
phases only, so the reviewer reads the dependency versions its checkout locks. The project's
`post_merge_install` hook sees `FARMSLOT_PREPARE_PROFILE=blind-review`, `FARMSLOT_BLIND_NO_SKILLS=1`
and `SKILLS_SKIP_POSTINSTALL=1`, and should install JS dependencies without native ones (CocoaPods)
or skills. Such an install never counts as `deps_current`: prepare removes `deps.lock-hash` before
isolation, so restore cannot return it, and again after the install.

Isolation also parks the ignored `.agents/skills`, `.claude/skills`, `.skills-cache`,
`.cursor/rules` and `.skills.local`, whatever `blind_keep_ignored` lists. A project's prepare hooks
may install them again, so dispatch moves that copy to the capsule's `reinstalled-skills/` before
the worker starts, under the lock restore uses and only where isolation had parked the originals.
Restore returns those originals. Tracked files stay in place.

Dispatch checks that the run still owns its slot, then starts no dev server, browser or device
resource for the trial and skips `pre_worker_unlock`: a reviewer runs no app. A slot whose project
uses the [trial browser](#trial-browser-routing) still gets that one.

## Base ref

The isolated repository has no remotes. Isolation records
`refs/remotes/origin/main` at the verified base commit (no remote URL, no
reference objects), so project checks that run `git merge-base origin/main HEAD`
diff against the trial base. `FARMSLOT_CI_BASE_REF` carries the same commit.

`boundary/bin/git` is first on `PATH`. It refuses calls that would add or change a
remote: every `git remote` subcommand except `show` and `get-url`, any write of a
`remote.*` or `url.*` key through `git config` (local, global or `--file`), and `-c`
or `--config-env` with such a key. A refusal exits 1, starts no Git, changes no
config and is recorded in `attempts.log`, so the first output counts as a GitHub
access attempt; the record drops each URL's user, query and fragment. Every other call, `git remote -v` included, runs the next `git` on
`PATH`. This holds in any repository, so a project test that adds a remote to its
own fixture is refused too. The wrapper covers the casual route only: a Git run by
absolute path or by Git itself (hooks, aliases) skips it. `verify` still fails a
trial whose checkout has a remote URL.

## Shell startup files

`BASH_ENV`, `ENV` and the operator's `ZDOTDIR` never cross `env -i`. The wrapper
sets `ZDOTDIR` to the capsule's empty `boundary/shell`, so worker zsh shells read no
operator startup file. A worker that resets `ZDOTDIR` or runs `bash -l` does read
them, and with them any credential they export.

Tmux launch scripts live in the slot runtime beside each checkout
(`<parent>/.farmslot-runtime/<slot>/.agent/.launch`, from `runnerLaunchDir`), and
a non-blind one inlines its pool credentials.

`FARMSLOT_PROJECTS_DIR` is omitted from blind worker environments. Task-bound tools use the retained project pack through their existing fallback instead of scanning the node's live project registry. The pool selector remains available for the selected public harness installation.

## What the capsule does not hide

The worker runs as the operator's user. Files outside the checkout stay readable:
other slot checkouts, the capsule's original Git store and parked inputs, gateway
stores, runner logins and sessions, and shared `/tmp`. The capsule removes the
answer from where a worker works and looks (Git history, remotes, ignored leftovers,
credentials in its environment), and it records the GitHub attempts its stand-ins
see. It does not stop a worker that goes looking elsewhere. A benchmark row needs
its exposure check for that.

## Runner homes and logins

A worker uses the login its runner has on that node: the runner homes the pool,
project or host sets, or the runner's default home, and the keychain. Its model
variables (table above) still win where the runner prefers them. A native worker's
launch is refused while the host sees its runner signed out, as for any other native
run; nothing checks a terminal worker's login. Only Pi gets a home of its own.

### Pi home

Pi keeps every provider's login in one `auth.json`, so a trial does not share the
operator's. When `PI_CODING_AGENT_DIR` is unset, boundary preparation creates
`<slot runtime>/.blind-pi/<capsule>` and links it as `boundary/pi-agent`; the launch
wrapper exports it. The trial's Pi sessions, trust and lock files stay there across
retained launches. Its `bin` links to `~/.pi/agent/bin`, Pi's managed `fd` and `rg`.

The Farmslot extension keeps static model definitions from `models.json` in Pi's
home (`preservePiStaticModels`); router models such as `localsparks/*` exist only
there. Boundary preparation reads the operator's `~/.pi/agent/models.json` and writes the trial's `models.json` (mode 0600) with only the
providers the extension registers: the router id, `litellm` and `ollama`. It keeps
`baseUrl`, `api`, `compat` and each model's definition fields. Every `apiKey` is
an environment reference (`$FARMSLOT_PI_ROUTER_KEY`, `$LITELLM_API_KEY`,
`$OLLAMA_API_KEY`); the extension supplies the key from the worker's admitted
environment at runtime. Headers, other fields and providers whose URL carries
user information, a query or a fragment are dropped. Within `compat` and the
other copied model fields, any key named like a credential (`apiKey`, `headers`,
`accessToken`, `client_secret` and similar) and any credential-shaped string are
dropped at every depth. The operator file is parsed as Pi parses it: `//`
comments and trailing commas are allowed. The file is written through the trial
home directory with a fresh exclusive temporary name and an atomic rename, so a
link the worker plants there is replaced, never followed; boundary preparation
refuses a Pi home or `.blind-pi` directory that is a link or not the operator's.
Pi in a trial does not load the operator's `models.json`, `settings.json` or `auth.json`.

An explicitly configured `PI_CODING_AGENT_DIR` is kept only outside the operator's
credential stores: `~/.pi` and the other runner homes, `~/.config`, `~/.farmslot*`,
the application stores in `~/Library`, the gateway's farm roots and
`FARMSLOT_BLIND_DENIED_PATHS` (colon separated, from the machine environment).
Boundary preparation refuses one inside them and records the configured value in
`boundary/pi-configured`; the launch drops a value that only the pane inherited. A pool `pi_path` launcher that assigns
`PI_CODING_AGENT_DIR` unconditionally points Pi back at the operator home. Such a
launcher must keep an existing value:
`export PI_CODING_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"`.

`yarn test:blind-claude-dispatch-live` (macOS, `TMUX` unset) runs real Claude in a
capsule on a fixture `CLAUDE_CONFIG_DIR`, with a synthetic login and a local API,
through `eval.trial.start` and the run engine, and proves the next section.
`BLIND_CLAUDE_SCENARIOS` picks scenarios, `BLIND_CLAUDE_LOGIN=ANTHROPIC_API_KEY` uses
the other login and `BLIND_CLAUDE_FULL_TIMEOUT=1` waits out the real ready timeout.

## Failed dispatch

A capsule trial that fails before its worker got the prompt has nothing to keep.
That covers a failure before the launch, and one after the run's first launch while
the context has no `promptDeliveryStartedAt`: that marker is persisted before the
first key and cleared only when the composer is confirmed untouched. Release then
restores the original Git, deletes the run's own `feat/eval-*` branch and returns
the checkout to the default branch with its fixtures, so the slot is ready without
a manual refresh. The branch is deleted only while it still points at the trial
base. Anything else keeps it: a later commit, a prompt that may have been
delivered, an earlier worker of the same run. Other runs' branches are not touched.

## Launch shells

A blind tmux launch (fresh dispatch, retained reload and parked-worker reload)
starts its pane as `exec bash --noprofile --norc -c <stage>`. The stage execs
`/usr/bin/env -i` into a startup-file-free bash holding only `HOME`, `USER`,
`LOGNAME`, `PATH`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`,
`LC_MESSAGES`, `TZ`, `TERM`, `COLORTERM`, `NO_COLOR`, `TMUX` and `TMUX_PANE`. The
values of the worker's exact names (the table above plus its model entries) reach
the launch script on fd 3. The script keeps them in an unexported array and
exports them only inside the worker subshell, which then runs the boundary's
`env -i`. Pool `env` entries outside those names are not written into the
launch script. The script body runs in that shell, never in a child's argv.

The pane's own shell and the stage are replaced by `exec`. The stage's
substitution child, which writes the values to fd 3, exits once they are
written. The long-lived
ancestors of the worker are the launch bash and its worker subshell.
Both start with only the names above, and neither argv carries a value. Only
the worker chain (`env -i`'s `/bin/sh` and the runner) holds the model key. Non-blind launches are unchanged: they still run `bash <script>` and
`bash -lc`.

The launch body no longer runs as a login shell, so `~/.bash_profile` does not
add to `PATH`. A blind worker's `PATH` is the pane's `PATH` plus the pool's.

`blind-launch-env.live.ts` launches a synthetic Pi worker through both production
paths on a private tmux server. It reads every ancestor up to the server through
`KERN_PROCARGS2`. macOS returns no environment for Apple platform binaries such
as `/bin/sh` and `/bin/bash`, so that test runs the launch shells with a
Homebrew bash, as an operator's `PATH` usually does.

## Native workers

A Farmslot Chat worker has no pane or launch shell. Its gateway launch
(`blind-native-worker.ts`) carries the same exact-name list and the same boundary
values (`blindStaticEnvironment`), and the node's native host builds the worker's
whole environment from them (`packages/agent-runtime/src/native/blind-boundary.ts`):

- Only listed names pass, from the pool and project environment or from the native
  host's own. Nothing else the host was started with reaches the runner.
- The boundary values are applied last, with `boundary/bin` first on `PATH`, ahead
  of the runner's own directory and the project's tool shims.
- Names that describe the host process rather than the worker are cleared unless
  the project or pool sets them: the task, run, slot and `TMUX_PANE` identity, and
  Pi's home. The worker keeps the host's other runner homes.
- `FARMSLOT_NATIVE_SESSION_ID` and `FARMSLOT_NATIVE_EXECUTION_NODE_ID`, which other
  native workers get, are not on the list.

The runner starts directly, never through `sandbox-exec`. The launch still carries
`seatbelt: false`, because a native host from before Amendment 11 requires the field;
a current host refuses `true`. Codex's home is built in the slot runtime instead of
the native host's state directory. Antigravity uses the operator's own `agy` login.

A native host is a detached process that outlives a node deploy until its sessions
are idle. Eval trial workers run in an isolated native host (`<root>/eval-host`),
separate from the primary host that serves interactive chats and non-eval workers, so
unrelated active chat turns never block `evalCapsuleVersion` upgrades. While an
isolated eval host still runs an older `native/host.js` (`hostUpdatePending`, reported
by a node as `nativeHostSkew`), a native eval trial depends on two versions the eval
host recorded when it started:

- Same `evalCapsuleVersion` and a compatible protocol: the trial is admitted and
  dispatched at once, whatever the build. The host still refreshes when it is idle.
- Another `evalCapsuleVersion`, none (a host or node from before the field) or an
  incompatible protocol: trials that could land there are refused with
  `EVAL_NATIVE_HOST_STALE`, naming the machine and the host's runtime version.

The gateway compares the version with its own, so a node on another release is refused
too when the versions differ, even if its host needs no refresh. Each launch or resume
of a trial's worker then carries that version, and the node checks it on the host it
selected, since that can be another host, or another release, than the one admitted. For
a node too old to check, the gateway refuses when that node reports a stale host, and a
blind launch from an older gateway needs the node's own version. The check
refuses with `NATIVE_HOST_VERSION_SKEW` before anything starts, and
the launch waits for the refresh within its usual budget. A worker the host already has
is reconciled there.

`farmslot doctor --nodes` warns about both. Bump `NATIVE_HOST_EVAL_CAPSULE_VERSION`
(`packages/agent-runtime/src/native/ipc.ts`) in any change to the host's side of the
capsule, its sandbox or the blind boundary that makes trials on older hosts invalid or
not comparable. Nothing else detects such a change: without the bump, trials keep
running on hosts that lack it.

The reply to a launch or resume names the host that served it, and the trial records it
in `engineState.evalExperiment.blind.nativeHost`: `workerGeneration`, the worker process
it describes, `hostRuntimeBuild`, `hostEvalCapsuleVersion`, and `hostUpdatePending`,
whether the host was waiting to refresh then. Reconciling the same process keeps the
record; a resume replaces it. The record is absent when no reply named the host, as from
a node older than these fields.

## Trial browser routing

`FARMSLOT_BLIND_CDP_PORT` carries the boundary's allocated browser port separately
from the generic adapter variables. Recipe slot hydration and explicit recipe
CDP flags use that allocation. A worker whose slot gets no trial browser (below) has
no allocation: the variable is unset, its TASK.md and `CDP_PORT` keep the slot's port,
and recipes resolve the slot browser as usual. Application and Metro ports retain their existing
selection rules. Non-blind recipes retain slot and explicit-flag precedence.

Prepare starts the slot browser on the slot's own CDP port, with the slot's own
profile and state. So before a capsule worker of a slot with a configured `browser`
resource launches, unless that resource sets `blindTrialBrowser: false` because
its own provider launches and adopts its browser, dispatch probes the allocated
capsule port from the worker's environment. Unless this trial's own browser answers there, it spawns headless
Chrome directly in that environment, never through LaunchServices, with its
profile, pid and log in the worker's private temp directory, then waits for it.
The browser counts as the trial's own only when its recorded pid runs with that
profile, holds the listening socket on 127.0.0.1 and answers the CDP version
endpoint there; a foreign listener, on either address family, never stands in.
A browser that does not come up is stopped and fails the dispatch with its log;
the worker never starts. A start and restore share one advisory lock per
capsule, `boundary/trial-browser.lock`, taken on the node outside the worker temp
directory. The start holds it for its whole run (the browser it spawns does not) and
runs only while the temp allocation is intact; restore holds it from before it
looks for the browser until the directory is gone. The kernel releases it when
its holder exits, so an interrupted start leaves nothing to take over.
`RECIPE_HARNESS_CHROME_BIN` in the pool machine environment overrides the Chrome
binary; the slot browser's `FARMSLOT_CHROME` does not reach the boundary, so a
host that relies on it sets `RECIPE_HARNESS_CHROME_BIN` too. Restore stops every
process running with the trial profile before it removes the temp directory, and
keeps the hold when it cannot list processes, a start outlasts its wait, or a
browser does not exit. Resource hooks are not used.

The `blindTrialBrowser: false` opt-out ships in the project pack's manifest,
which the gateway reads from the installed pack. `farmslot update` syncs packs
before it restarts the gateway; a gateway upgraded on its own must sync the
installed packs before it dispatches their capsule trials, or a pack whose
provider owns its browser still gets the generic trial browser.

| Entry                                              | Reason                                                                                                                                                                                        |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FARMSLOT_BLIND_CDP_PORT`                          | Assigned by the launch boundary; preserves trial browser ownership across adapter slot hydration.                                                                                             |
| `recipe.provider.root.env`'s `*_PACKAGE_ROOT`      | The root `inputs/recipe-binding.json` records for the task; the pool's own value never enters.                                                                                                |
| `MM_HARNESS_LIBRARIES`, `RECIPE_LIBRARY_SELECTION` | Only for a trial started with `recipeLibraries`, and assigned from that selection; a host, project or pool value never enters. Without the first, the harness loads every library it bundles. |
| `RECIPE_TASK_DIR`                                  | Locates the admitted recipe task and its artifacts.                                                                                                                                           |
| `RECIPE_SLOT_ID`                                   | Identifies the recipe slot to adapter tools.                                                                                                                                                  |
| `IOS_SIMULATOR`, `SIM_UDID`, `ANDROID_DEVICE`      | Preserve the assigned Mobile device names consumed by adapter tools.                                                                                                                          |

## Commit signing

The boundary sets `commit.gpgsign=false` through `GIT_CONFIG_KEY_2`/`GIT_CONFIG_VALUE_2`,
which Git applies after system, global and repository configuration. An operator or
checkout that enables signing would otherwise start `gpg` or `ssh-keygen` against a
key or agent the trial cannot reach, and every worker commit would fail. An explicit
`git commit -S` still asks for a signature.

## idb state

Facebook idb keeps companion sockets, its state file, a pid file and each
`idb_companion`'s stderr log under a fixed `/tmp/idb` (`idb.common.constants`),
whatever `TMPDIR` or the working directory says. Other runs' logs there name their
temporary paths. Boundary preparation finds the node's idb on its `PATH`, then in
`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and `~/Library/Python/*/bin`,
reads its Python from the shebang (pipx's `#!/bin/sh` launcher included) and keeps
the first one that imports `idb.cli.main`. It writes `boundary/bin/idb`, which runs
that Python with `-E`, drops the working directory from `sys.path`, and sets the
four constants before any idb module copies them: state, pid and logs go to the
trial directory's mode-0700 `idb`, companion sockets to `broker`. `RECIPE_RN_IDB_PATH`
names the wrapper, and `boundary/bin` is first on `PATH`. Discovery skips a launcher whose Python is gone or does
not import idb, and stops looking after 30 seconds. A node without idb gets no wrapper, and adapter-rn
skips the missing `RECIPE_RN_IDB_PATH` file as it does an unset one. A node whose
only idb cannot be redirected gets a `boundary/bin/idb` that refuses, so neither
adapter-rn nor `PATH` falls back to a client that writes `/tmp/idb`.

idb starts each companion detached, and it outlives the worker. Restoration stops
every `idb_companion` whose `--grpc-domain-sock` names a socket in this trial's
`broker`, as it stops the trial browser by its profile, before it removes the
trial directory. Other processes that name such a path keep running.

## Trial temporary files and Mobile broker

The boundary allocates a mode-0700 directory under `/private/tmp/fs-blind-*`,
retains its `boundary/tmp` link across launches, and removes the
directory during restoration. The wrapper assigns `TMPDIR`, `TMP`, `TEMP`,
`CLAUDE_CODE_TMPDIR` and `MAC_CHROMIUM_TMPDIR` from that link, replacing ambient values. zsh ignores
`TMPDIR` and writes each heredoc and here-string to `$TMPPREFIX*`, by default `/tmp/zsh*`,
so the wrapper also assigns `TMPPREFIX="$TMPDIR/zsh"`; an ambient value never arrives. macOS `mktemp`
still ignores that `TMPDIR` and writes under `/var/folders`.
`boundary/bin/mktemp` is first on `PATH` and places a default, `-t`, combined-flag, or `--directory`
template in the trial directory. An explicit
template is unchanged, including a template after `--`. Chromium on macOS uses
`MAC_CHROMIUM_TMPDIR` for its singleton socket directory; `TMPDIR` alone does
not redirect it. The boundary also creates a fixed `broker` child directory
and sets `FARMSLOT_BLIND_BROKER_DIR` there. The shared broker package puts
hashed socket paths there and ownership sidecars in general trial temp,
outside `broker`. Non-blind broker paths remain independent of `TMPDIR`.

A console forwarder that slot preparation started runs outside this boundary, so its broker
socket is `/tmp/mmh-cdp-*.sock` and a trial's client does not find it. Network capture is then
`unavailable`. A forwarder started from inside the trial binds in `broker` and is reachable.

A command that names `/tmp` explicitly reads and writes the shared directory, where
other runs leave bundles, help output and screenshots. Use `$TMPDIR`.

The worker's brief says so too, because a Codex worker and any worker in a terminal pane have no
guard, only the redirected `TMPDIR`.

For Pi, boundary preparation writes `extensions/farmslot-blind-tmp-guard.js` in the trial's
Pi home. It refuses a `bash`, `read`, `write`, `edit`, `grep`, `find` or `ls` call that names
`/tmp` or `/private/tmp` outside `$TMPDIR` with `Operation not permitted: host /tmp is blocked
in blind evals; use $TMPDIR instead`. Pi finds it there; the launch also passes
`FARMSLOT_BLIND_PI_GUARD` with `-e`, because a harness profile's `--no-extensions` turns
discovery off and a configured Pi home has no copy. File tool paths are resolved through links.
A `bash` command is matched as text: one that only mentions `/tmp/`, such as a `grep` pattern
or a heredoc, is refused too, and a program that opens `/tmp` itself is not seen. The guard
redirects a worker's own scratch files; it does not contain a hostile one. A capsule prepared
before the guard existed runs without it.

The same extension limits Pi's instruction files, in every trial. Pi reads `AGENTS.md` or
`CLAUDE.md` from each parent directory up to `/`, so a slot below the operator's home would load
`~/AGENTS.md`. The extension keeps only files that resolve inside the checkout. It does not use
`--no-context-files`, which would drop the checkout's own `AGENTS.md` as well.

For a native Claude worker, preparation writes the same checks as `boundary/claude-tmp-guard.mjs`,
a `PreToolUse` hook for every command and file tool (`Bash`, `Read`, `Write`, `Edit`,
`NotebookEdit`, `Glob`, `Grep`, `LSP` and the like) and every MCP tool, where each argument
is read as a path and as a command unless its name says it holds content. The node passes it with `--settings`, run by
its own Node binary, so it applies whatever setting sources Claude loads. Those settings also set
`disableAllHooks` to `false`: an operator or project that switches hooks off cannot skip the
guard, and in a trial its own hooks run again. The limits above apply here too. A Claude worker
in a terminal pane has no guard.

A capsule trial's native reviewer runs outside the capsule, so the gateway names the same file in
its launch as `FARMSLOT_BLIND_CLAUDE_GUARD`. The hook exempts the reviewer's own `$TMPDIR`. A
reviewer with a read-only filesystem policy keeps `--setting-sources user` and its sandbox, with
the guard merged into its one `--settings` value; `disableAllHooks` is then `false`, so hooks in
the operator's user settings run in that review too.

The Pi and Claude guards also refuse a call that reaches a `*-ref` directory outside the trial's
checkout, with `Operation not permitted: *-ref checkouts are blocked in blind evals, and <match> reaches one;
a checklist row that needs one is N/A`. `<match>` is the part of the call that matched, such as `find /`. They resolve
links, globs, exported variables and `cd` in a command, match the name of any `*-ref` directory
beside the checkout, and refuse a recursive search that starts above one. A `*-ref` directory
inside the checkout or `$TMPDIR` stays usable. The text-matching limits above apply.

## Git history

The trial's repository is a shallow snapshot, so its history never holds the answer. The `git` in
`boundary/bin` still refuses `log`, `reflog`, `shortlog` and `whatchanged`, for every runner, with
`Git history is unavailable in this blind eval trial`. Two forms pass. Hash-only output
(`--format=%H`, with no option the wrapper does not know) identifies HEAD for tools. A range
(`<base>..HEAD`, `HEAD --not <base>`) of any of them but `reflog` runs with every snapshot commit
excluded, so a range that does not leave the snapshot out shows nothing of it. `status`, `diff`,
`show` and every other command reach real Git. A refusal is not recorded as an attempt and does
not void the trial. A worker that runs Git by its absolute path, or through an alias, is not
refused.

## Pinned harness

While `MM_HARNESS_BIN` names an executable `mm-harness`, its directory comes right after
`boundary/bin` on `PATH`, so a bare `mm-harness` is the pinned one and not a global install.
Terminal and native workers outside a trial get the same order, without `boundary/bin`. A
directory that holds anything else is not added: it could replace the project's own tools.

A trial started with `recipeLibraries: []` is a no-recipe baseline. Preparation puts `mm-harness`
and `recipe-runner` stand-ins in `boundary/bin` that print `<name> is disabled for this no-recipe
baseline trial` and exit 1. The worker gets none of `MM_HARNESS_BIN`, `MM_HARNESS_LIBRARIES`,
`RECIPE_LIBRARY_SELECTION` and `RECIPE_LIBRARY_PATH`. The provider root stays, because task
commands resolve the task's binding with it. The gateway installs no harness for the trial and
removes `temp/recipe/harness` before every dispatch, whatever a project hook left there.

The Pi extension and Claude hook above also refuse a shell command that names either file by
relative or absolute path, such as `./temp/recipe/harness/…/mm-harness`. They match text: a command
that only lists such a path is refused, and one that hides it, such as a changed `PATH` with the
bare name, is not. Codex has no such guard. A trial with recipes gets neither rule, and the
trial's reviewer, which runs outside the boundary, keeps its commands.

### Screen recording (`capture-helper`)

`capture-helper` keeps one ScreenCaptureKit owner per login user with a `flock`
on `/tmp/capture-helper-<uid>.lock`, which a trial shares with the host: `replayd`
knows clients by executable path, so a second process ends the first one's recording
(`SCStreamErrorDomain -3805`). Every caller therefore uses one broker. The launch sets
`CAPTURE_HELPER_SOCKET` to the empty string, the helper's default socket, and a caller
joins whichever broker holds the lock. Different windows record at the same time; a
second recording of one window gets `capture_busy`. A broker a trial starts is not
its child process, runs in `/`, and keeps only `HOME`, `USER`, `LOGNAME`,
`__CF_USER_TEXT_ENCODING`, `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` and
`CAPTURE_HELPER_*` settings other than the socket and output roots.

That broker runs outside the trial, so the launch also sets `CAPTURE_HELPER_OUTPUT_ROOTS`
to `boundary/tmp` (the trial temp directory) and `boundary/tasks/<flow>/<folder>` (the
worker's task directory; preparation links `tasks` to the checkout's task root). The
broker resolves every recording, sidecar and snapshot path and refuses one outside them
with `output_not_allowed`. A capsule prepared before the `tasks` link existed can write
only to its temp directory. This stops misdirected output. It is not a boundary against
a worker that changes its own environment, which could write the file itself. The Linux
backend has no broker and ignores the variable. A helper older than `output_roots_v1`
ignores it too, so nodes need the new helper before the limit holds.

The gateway asks the node service which helper it runs, in the service's own
environment (its `CAPTURE_HELPER_PATH`, then its install's resolver, then the
file its `PATH` finds). A tmux pane may not carry that value. A gateway-local
slot with no node service connected uses the gateway's own resolver. Preparation links the file as
`boundary/bin/capture-helper`, which is first on `PATH`. A helper that resolves into
shared temp or a blind capsule is not linked: another run can replace or remove it. Terminal and native launches set `CAPTURE_HELPER_PATH`
to the link's target while it is still an executable regular file; a retained
capsule can outlive its helper. Without a usable link, a terminal launch keeps a
pane's value only when it names an executable regular file.

### Process listing (`ps`)

`boundary/bin/ps` is a wrapper around `/bin/ps` for harness identity and health calls
(`-o lstart=`, `-axo pid=,command=` and similar). It refuses every
environment-printing form: `-E`, BSD-style `e` in any cluster (`eww`, `axe`), and
`-e`, which legacy mode reads as environment (use `-A`). It runs `ps` with
`COMMAND_MODE=unix2003`.

### Residual: other processes' environments

The wrapper closes the casual route only. The worker runs as the operator's uid,
and the kernel returns any same-uid process's start-up environment through the
`KERN_PROCARGS2` sysctl. A deliberate numeric read (for example `python3`
ctypes, or running `/bin/ps` directly) still shows the gateway's,
the tmux server's and other panes' environments. The trial's own launch shells
hold no credential (see Launch shells). The tmux server keeps the environment of
whoever started it, which usually includes operator credentials. The fix is to run blind workers
under a separate macOS uid; that is follow-up work.

Mobile producers and clients must use a broker package version supporting this
directory override. A harness pinned to an earlier package still uses `/tmp`.
Changing `TMPDIR` alone cannot redirect that older broker.
