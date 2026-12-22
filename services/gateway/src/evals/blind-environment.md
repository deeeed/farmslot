# Blind worker environment

Fresh launches and retained reloads use `withBlindTrialBoundary`. After machine,
project and task exports, `/usr/bin/env -i` constructs the sandboxed child's
entire environment from exact names. Non-blind launches keep their environment.
Proof trials build the same environment but launch without `sandbox-exec` and
without `FARMSLOT_BLIND_SEATBELT`, so the Seatbelt notes below apply only to
`dev` and `fix-bug` capsule trials. Every capsule worker gets
`FARMSLOT_BLIND_TRIAL=1`: recipes keep the trial CDP port through slot
hydration and Pi removes registered provider keys before tool shells start.
Unset names stay unset; empty values, whitespace and newlines are preserved.

No wildcard is admitted. In particular `*_PAT`, `*_TOKEN`, `GH_*`, `GITHUB_*`,
`NPM_*`, npm auth configuration, registry auth, cloud credentials and unknown
provider keys are absent unless an exact runner authentication exception below
requires the name. `GH_CONFIG_DIR` is replaced with an empty capsule directory.
`TMUX`, `TMUX_TMPDIR`, SSH agents, `NODE_OPTIONS`, shell startup variables and
inherited Git configuration cannot cross the boundary.

| Entry                                      | Reason                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `PATH`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `HOME`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `USER`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `LOGNAME`                                  | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `SHELL`                                    | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `TMPDIR`                                   | Assigned by the boundary to the trial's private temporary directory.                                |
| `TMP`                                      | Assigned by the boundary to the same private temporary directory.                                   |
| `TEMP`                                     | Assigned by the boundary to the same private temporary directory.                                   |
| `LANG`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `LC_ALL`                                   | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `LC_CTYPE`                                 | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `LC_MESSAGES`                              | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `TZ`                                       | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `TERM`                                     | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `COLORTERM`                                | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `NO_COLOR`                                 | Standard process identity, executable search, temporary storage, locale or terminal rendering.      |
| `TMUX_PANE`                                | Identifies the pane for runner hooks; no socket access is granted.                                  |
| `DISABLE_OMC`                              | Keeps inherited runner plugins disabled.                                                            |
| `DISABLE_OMX`                              | Keeps inherited runner plugins disabled.                                                            |
| `FARMSLOT_HOME`                            | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_CONFIG_DIR`                      | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_ROOT`                            | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_CLI`                             | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_TASK_DIR`                        | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_SLOT_ID`                         | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_MACHINE`                         | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_RUN_ID`                          | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_WORKER_RUN_ID`                   | Lets slot cleanup identify the processes this worker started.                                       |
| `FARMSLOT_NODE22_BIN`                      | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `CORE_NODE_BIN`                            | Selects installed toolchains or project build mode.                                                 |
| `FARMSLOT_POOL_DIR`                        | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_RUNS_DIR`                        | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_NATIVE_STATE_DIR`                | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_LOG_DIR`                         | Locates task tools, task state or slot identity; Seatbelt still denies gateway credentials and RPC. |
| `FARMSLOT_SOURCE_RECEIPT`                  | Locates and verifies the admitted immutable task source.                                            |
| `FARMSLOT_SOURCE_LOCK_DIGEST`              | Locates and verifies the admitted immutable task source.                                            |
| `FARMSLOT_SOURCE_PACK_ID`                  | Locates and verifies the admitted immutable task source.                                            |
| `FARMSLOT_SOURCE_PACK_ENTRY`               | Locates and verifies the admitted immutable task source.                                            |
| `FARMSLOT_RECIPE_SOURCE_TRUST`             | Preserves the task recipe trust classification.                                                     |
| `FARMSLOT_RECIPE_SOURCE_KIND`              | Preserves the task recipe trust classification.                                                     |
| `FARMSLOT_RECIPE_SOURCE_NAME`              | Preserves the task recipe trust classification.                                                     |
| `PI_CODING_AGENT_DIR`                      | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `CODEX_HOME`                               | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `CLAUDE_CONFIG_DIR`                        | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR`          | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `CURSOR_CONFIG_DIR`                        | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `CURSOR_DATA_DIR`                          | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `XDG_CONFIG_HOME`                          | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `XDG_DATA_HOME`                            | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `XDG_CACHE_HOME`                           | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `GROK_HOME`                                | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `OPENCODE_CONFIG`                          | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `OPENCODE_CONFIG_DIR`                      | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `GROK_ASK_USER_QUESTION`                   | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `OPENCODE_PERMISSION`                      | Locates runner-owned configuration or preserves the runner question-tool policy.                    |
| `RECIPE_LIBRARY_PATH`                      | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_RUNTIME_DIR`                       | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_PROJECT_ROOT`                      | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_WALLET_FIXTURE`                    | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_WEB_DAPP_POLICY`                   | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_HARNESS_CHROME_BIN`                | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_HARNESS_BROWSER`                   | Locates project recipe inputs, browser binary or application development server.                    |
| `MM_HARNESS_BIN`                           | Selects the recipe harness version the node pins, instead of the one on `PATH`.                     |
| `TERMINAL_CHROME_BIN`                      | Locates project recipe inputs, browser binary or application development server.                    |
| `WATCHER_PORT`                             | Locates project recipe inputs, browser binary or application development server.                    |
| `METRO_PORT`                               | Locates project recipe inputs, browser binary or application development server.                    |
| `RECIPE_WATCHER_PORT`                      | Locates project recipe inputs, browser binary or application development server.                    |
| `TERMINAL_APP_PORT`                        | Locates project recipe inputs, browser binary or application development server.                    |
| `SIMULATOR_UDID`                           | Selects the assigned Mobile device.                                                                 |
| `DEVICE_UDID`                              | Selects the assigned Mobile device.                                                                 |
| `ADB_SERIAL`                               | Selects the assigned Mobile device.                                                                 |
| `ANDROID_SERIAL`                           | Selects the assigned Mobile device.                                                                 |
| `ANDROID_HOME`                             | Selects installed toolchains or project build mode.                                                 |
| `ANDROID_SDK_ROOT`                         | Selects installed toolchains or project build mode.                                                 |
| `JAVA_HOME`                                | Selects installed toolchains or project build mode.                                                 |
| `DEVELOPER_DIR`                            | Selects installed toolchains or project build mode.                                                 |
| `SDKROOT`                                  | Selects installed toolchains or project build mode.                                                 |
| `ASDF_DATA_DIR`                            | Selects installed toolchains or project build mode.                                                 |
| `ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY` | Resolves partial version aliases in project .nvmrc files under asdf.                                |
| `NVM_DIR`                                  | Selects installed toolchains or project build mode.                                                 |
| `VOLTA_HOME`                               | Selects installed toolchains or project build mode.                                                 |
| `COREPACK_HOME`                            | Selects installed toolchains or project build mode.                                                 |
| `CI`                                       | Selects installed toolchains or project build mode.                                                 |
| `NODE_ENV`                                 | Selects installed toolchains or project build mode.                                                 |
| `PYTHONDONTWRITEBYTECODE`                  | Selects installed toolchains or project build mode.                                                 |
| `GH_CONFIG_DIR`                            | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | Assigned `1` by the boundary wrapper; stops background runner calls such as the PR badge's `gh`.    |
| `CLAUDE_CODE_TMPDIR`                       | Assigned the trial temporary directory; Seatbelt denies Claude's default `/tmp/claude-<uid>`.       |
| `TMPPREFIX`                                | Assigned `zsh` in the trial temporary directory; Seatbelt denies zsh's default `/tmp/zsh`.          |
| `ZDOTDIR`                                  | Assigned by the boundary wrapper to the empty, read-only `boundary/shell`; zsh reads no home rc.    |
| `GIT_TERMINAL_PROMPT`                      | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `FARMSLOT_CI_BASE_REF`                     | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `FARMSLOT_BLIND_TRIAL`                     | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `FARMSLOT_BLIND_SEATBELT`                  | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `CDP_PORT`                                 | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `RECIPE_CDP_PORT`                          | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_TRACE2_EVENT`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_TRACE2_EVENT_NESTING`                 | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_SSH_COMMAND`                          | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_CONFIG_COUNT`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_CONFIG_KEY_0`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_CONFIG_VALUE_0`                       | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_CONFIG_KEY_1`                         | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_CONFIG_VALUE_1`                       | Assigned by the boundary wrapper; prevents inherited transport or browser authority.                |
| `GIT_CONFIG_KEY_2`                         | Assigned `commit.gpgsign`; the operator's signing setting cannot reach a key or agent.              |
| `GIT_CONFIG_VALUE_2`                       | Assigned `false`, so worker commits never start a signing program.                                  |
| `RECIPE_RN_IDB_PATH`                       | Assigned `boundary/bin/idb`, which keeps idb state in the trial directory.                          |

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
node pool. The worker can list the node installation's `pool/` directory and read
its `*.json` files (`~/farmslot-node/pool`, `~/farmslot-node-dev/pool`); it cannot
write or link them, and backups and other files there stay denied. A pool JSON's
`env` section is therefore visible to blind workers: real credentials must not live
in node pool JSON. Today the only credential-named entry there,
`FARMSLOT_PI_ROUTER_KEY`, holds the placeholder `local`.

## Ignored leftovers

Trials run on regular slots, whose checkouts keep gitignored state from earlier
runs: task folders under `temp/tasks`, the harness runtime (`status.json`, the
`operations/` ledger, proof output) and env files. A clean `git status` does not
show them. Isolation lists the ignored paths with `git ls-files --others --ignored
--exclude-standard --directory`, in the checkout and in each initialized submodule,
and moves each one into the capsule (`original-ignored/`), which the worker cannot
read. The journal records the list before the first move, and any failure before
the Git swap moves the paths back. Restore, including restore after a killed
isolate, moves each path back; finished-trial cleanup with no Git marker still finishes an unfinished journal (an isolate stopped before its swap, or a restore stopped before the ignored files returned). If the trial created a file at the same path, that file is moved
to the capsule's `trial-ignored/` before the original returns, so nothing is
deleted.

Some paths stay in place: the project's `blind_keep_ignored` list, plus the
run's own task folder. The default list (`DEFAULT_BLIND_KEEP_IGNORED` in
`blind-trial.ts`) keeps dependency and build caches (`node_modules`, `.yarn/*`,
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
entries. Git lists a folder that ignores itself together with each entry in it;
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
sets `ZDOTDIR` to the capsule's empty `boundary/shell`. Seatbelt also denies reads
and writes of the operator's zsh and bash startup files and histories,
`~/.config/secrets`, `~/.netrc`, `~/.npmrc`, `~/.yarnrc`, `~/.pypirc`,
`~/.docker/config.json`, `~/.git-credentials`, `~/.aws`, `~/.kube/config`,
`~/.gnupg` and the checkout's `.agent/.launch` scripts, with each resolved symlink
target. A worker that resets `ZDOTDIR` or runs `bash -l` still reads none of them.
Tools that read those files for registry authentication see them as absent.
`~/.yarnrc.yml` is readable but not writable: Yarn reads it in every project, and
an absent file must stat as absent rather than `EPERM`. A registry token kept
there is visible to the worker; keep tokens in the environment instead.

Tmux launch scripts live in the slot runtime beside each checkout
(`<parent>/.farmslot-runtime/<slot>/.agent/.launch`, from `runnerLaunchDir`), and
a non-blind one inlines its pool credentials. The gateway passes every slot's
launch directory to the boundary. Seatbelt denies reads, writes and links in each
`.farmslot-runtime` tree except the trial's own slot runtime, which holds its
runner homes and observability bundle. It also denies every launch directory,
the trial's own included, and any `.farmslot-runtime/*/.agent/.launch` path.
Boundary preparation creates the own slot runtime, since the worker cannot create
it inside the denied tree. Measured in a live launch, the worker writes only
`.agent/.observability` there; the gateway writes `.agent/.launch` from outside.

`FARMSLOT_PROJECTS_DIR` is omitted from blind worker environments. Task-bound tools use the retained project pack through their existing fallback instead of scanning the node's live project registry. The pool selector remains available for the selected public harness installation.

## Host credential stores

A credential sweep under a deployed blind sandbox found logins, API keys and
session transcripts readable across the operator's home and data volume. The
last rules in the profile deny reads, writes and hard links in these stores,
with each resolved alias and rename guards on their ancestors:

| Store                                                                                                                          | Holds                                                   |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `~/.claude`, `~/.codex`, `~/.pi`, `~/.grok`, `~/.gemini`                                                                       | Runner logins, sessions, histories and shell snapshots. |
| `~/.config`                                                                                                                    | Provider API keys, environment files and backups.       |
| `~/.farmslot` and every other `~/.farmslot*` directory, `FARMSLOT_HOME`, `FARMSLOT_CONFIG_DIR`                                 | Gateway credentials, native sessions, operator backups. |
| `~/Library/{Application Support,Preferences,HTTPStorages,Keychains,Cookies}`                                                   | Application tokens, keychains and cookies.              |
| `~/farm-paths-brief`, `~/xreview`                                                                                              | Operator notes and review lanes.                        |
| The gateway's farm home, data root, backups, run bundles, run and task pin archives, runs                                      | Other runs' transcripts, artifacts and backups.         |
| On a `/Volumes/<name>` volume holding slot checkouts: `lanes`, `slot-retained`, `xreview`, `dev/xreview-personal`, `*archive*` | Lanes, retained slots and archives.                     |
| `FARMSLOT_BLIND_DENIED_PATHS` (machine environment, colon separated)                                                           | Node-local additions.                                   |
| `<slot runtime>/.blind-pi` except this trial's directory                                                                       | Earlier trials' Pi homes on this slot.                  |
| `<slot runtime>/.blind-claude` except this trial's directory                                                                   | Earlier trials' Claude homes on this slot.              |

A store that contains the operator's home is skipped. These carve-outs remain,
each excluded from the denial only, never added as an allowance:

| Kept                                                                                                                               | Access         | Reason                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------- |
| The trial's checkout, capsule and slot runtime                                                                                     | Read and write | The worker's own work; earlier rules still apply.                                         |
| `<slot runtime>/.blind-pi/<capsule>`                                                                                               | Read and write | This trial's Pi home (below).                                                             |
| `<slot runtime>/.blind-claude/<capsule>`                                                                                           | Read and write | This trial's Claude home (below).                                                         |
| `task-pins`, `state/task-pins` and `code` in each farm home, and the gateway's pin store and CLI, support and runtime script roots | Read only      | `./mark` and task tools run the pinned CLI; layout 2 installs node code in the farm home. |
| `~/.pi/agent/bin`                                                                                                                  | Read only      | Pi's managed `fd`, linked from the trial's Pi home.                                       |

Each kept path's ancestors inside a store admit `file-read-metadata` only, for
Node's realpath.

Pi locks and reads `auth.json` in its agent directory before using any provider
and refuses one it cannot read. When `PI_CODING_AGENT_DIR` is unset, boundary
preparation creates `<slot runtime>/.blind-pi/<capsule>` and links it as
`boundary/pi-agent`; the launch wrapper exports it. The trial's Pi sessions,
trust and lock files stay there across retained launches.

The Pi home and capsule sit beside the checkout. Seatbelt also denies directory
listings for the Pi home's `bin` (the trial's own, and a configured
`PI_CODING_AGENT_DIR`'s, read from the same project, domain and pool
environment the launch applies) and the capsule's `boundary/bin` and
`boundary/libexec`. Pi can still find managed executables by name, and the
shell can run the capsule's wrappers. Files at known paths remain readable.

The Farmslot extension keeps static model definitions from `models.json` in Pi's
home (`preservePiStaticModels`); router models such as `localsparks/*` exist only
there. Boundary preparation reads the operator's `~/.pi/agent/models.json` outside
the sandbox and writes the trial's `models.json` (mode 0600) with only the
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
The trial never reads the operator's `models.json`, `settings.json` or `auth.json`.

An explicitly configured `PI_CODING_AGENT_DIR` is kept only outside the denied
stores; boundary preparation refuses one inside them. A pool `pi_path` launcher
runs inside the sandbox, so one that assigns `PI_CODING_AGENT_DIR` (for example
`export PI_CODING_AGENT_DIR="$HOME/.pi/agent"`) points Pi back at the denied
operator home, and Pi stops with `EPERM` before any model request. Such a
launcher must keep an existing value:
`export PI_CODING_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"`. Non-blind
launches are unchanged.

Residual: other runs' task pins (pinned CLI copies and retained recipe inputs)
stay readable; `~/.claude.json`, other home files, other checkouts on the volume
that are not slots of this node, and anything outside these lists remain
readable until reads are denied by default under a separate uid. Codex, Grok and
OpenCode blind workers must use a runner home outside the denied stores.

### Claude home and login

Claude keeps its settings in `~/.claude` and its login in the macOS keychain, and
the sandbox denies both. With its operator home denied, Claude forgets that bypass
mode was accepted and waits on that prompt for good. So a sandboxed trial without
`CLAUDE_CONFIG_DIR` gets its own home, `<slot runtime>/.blind-claude/<capsule>`
(mode 0700), linked as `boundary/claude-config` and exported by the launch wrapper.
Boundary preparation answers Claude's startup questions there: `settings.json`
accepts the bypass prompt; `.claude.json` marks onboarding done, bypass accepted
and this checkout trusted. A retained launch keeps whatever Claude and the
observability hooks wrote since, and adds only missing answers. Files are written
as Pi's are, so a planted link is replaced, never followed. The home holds no login
and nothing from `~/.claude`.

The login has to reach the worker as `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY`. Export one where worker panes pick
it up on that machine: the startup file their shell reads for a command
(`~/.zshenv` for zsh), or the tmux server's environment. `claude setup-token`
issues a long-lived `CLAUDE_CODE_OAUTH_TOKEN`.

Right before launch, dispatch runs the `claude-ready` action in the same
environment the pane will have, not the gateway's. It refuses a trial with no
login within seconds, names the variables it looked for and never prints a value.
Without this check Claude shows a normal composer and every request fails. When
the login is an API key, the action also records the key's last 20 characters in
the trial's `.claude.json`, which is how Claude stores an approved key; otherwise
it stops to ask. The action also refuses a retained sandbox profile from before
these homes existed, which would leave other trials' homes readable.

An explicit `CLAUDE_CONFIG_DIR` is used as it is and never written. It must already
have accepted bypass mode, and its `.credentials.json` can hold the login. One
inside a denied store is refused.

Proof trials launch unsandboxed and keep the operator's Claude home and keychain.

`yarn test:blind-claude-dispatch-live` (macOS, `TMUX` unset) proves this and the
next section with real Claude, a synthetic login and a local API, through
`eval.trial.start` and the run engine. `BLIND_CLAUDE_SCENARIOS` picks scenarios,
`BLIND_CLAUDE_LOGIN=ANTHROPIC_API_KEY` uses the other login and
`BLIND_CLAUDE_FULL_TIMEOUT=1` waits out the real ready timeout.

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
ancestors of the sandboxed worker are the launch bash and its worker subshell.
Both start with only the names above, and neither argv carries a value. Only
the sandboxed chain (`sandbox-exec`'s `/bin/sh` and the runner) holds the model
key. Non-blind launches are unchanged: they still run `bash <script>` and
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
  the runner homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and the like). A proof
  worker keeps the host's runner homes except Pi's.
- `FARMSLOT_NATIVE_SESSION_ID` and `FARMSLOT_NATIVE_EXECUTION_NODE_ID`, which other
  native workers get, are not on the list.

Codex's home is built in the slot runtime instead of the native host's state
directory, which the sandbox denies. Antigravity keeps its state in the trial's
private temp directory (`--gemini_dir`) and signs in with `GEMINI_API_KEY`. The
host checks a required login in the environment it is about to start the worker
with, and reports the missing variable names, never values.

## Trial browser routing

`FARMSLOT_BLIND_CDP_PORT` carries the boundary's allocated browser port separately
from the generic adapter variables. Recipe slot hydration and explicit recipe
CDP flags use that allocation. An unsandboxed proof worker whose slot gets no trial
browser (below) has no allocation: the variable is unset, its TASK.md and `CDP_PORT`
keep the slot's port, and recipes resolve the slot browser as usual. Seatbelt denies
the slot port, so a sandboxed worker always has an allocation. Application and Metro ports retain their existing
selection rules. Non-blind recipes retain slot and explicit-flag precedence.

Prepare starts the slot browser outside the sandbox on the slot's own CDP port,
which the boundary denies, while the worker environment names the allocated
capsule port. So before a capsule worker of a slot with a configured `browser`
resource launches, unless that resource sets `blindTrialBrowser: false` because
its own provider launches and adopts its browser, dispatch probes that same allocated port from inside the
boundary. Unless this trial's own browser answers there, it spawns headless
Chrome directly inside the boundary, never through LaunchServices, with its
profile, pid and log in the worker's private temp directory, then waits for it.
The browser counts as the trial's own only when its recorded pid runs with that
profile, holds the listening socket on 127.0.0.1 and answers the CDP version
endpoint there; a foreign listener, on either address family, never stands in.
A browser that does not come up is stopped and fails the dispatch with its log;
the worker never starts. A start and restore share one advisory lock per
capsule, `boundary/trial-browser.lock`, taken on the node outside the sandbox
and outside the worker temp directory; the worker can neither read nor write
it. The start holds it for its whole run (the browser it spawns does not) and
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

| Entry                                         | Reason                                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `FARMSLOT_BLIND_CDP_PORT`                     | Assigned by the launch boundary; preserves trial browser ownership across adapter slot hydration. |
| `recipe.provider.root.env`'s `*_PACKAGE_ROOT` | The root `inputs/recipe-binding.json` records for the task; the pool's own value never enters.    |
| `RECIPE_TASK_DIR`                             | Locates the admitted recipe task and its artifacts.                                               |
| `RECIPE_SLOT_ID`                              | Identifies the recipe slot to adapter tools.                                                      |
| `IOS_SIMULATOR`, `SIM_UDID`, `ANDROID_DEVICE` | Preserve the assigned Mobile device names consumed by adapter tools.                              |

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
trial directory's mode-0700 `idb`, companion sockets to `broker`, the only
directory where Seatbelt admits Unix connects and socket removal. A socket in
`$TMPDIR/idb` binds but its `connect` fails with `EPERM`. `RECIPE_RN_IDB_PATH`
names the wrapper, and `boundary/bin` is first on `PATH`. A pipx virtualenv lies in
the denied `~/Library/Application Support`; Seatbelt lets the trial read that one
virtualenv, never write it. Discovery skips a launcher whose Python is gone or does
not import idb, and stops looking after 30 seconds. A node without idb gets no wrapper, and adapter-rn
skips the missing `RECIPE_RN_IDB_PATH` file as it does an unset one. A node whose
only idb cannot be redirected gets a `boundary/bin/idb` that refuses, so neither
adapter-rn nor `PATH` falls back to a client that writes `/tmp/idb`.

idb starts each companion detached, and it outlives the worker. Restoration stops
every `idb_companion` whose `--grpc-domain-sock` names a socket in this trial's
`broker`, as it stops the trial browser by its profile, before it removes the
trial directory. Other processes that name such a path keep running.

Seatbelt denies `/tmp/idb` and `/private/tmp/idb` for reads, writes, links and
`file-test-existence`, after every temporary allowance. `file-read*` alone does
not hide an existing directory on macOS 27.2: `mkdir` answers `EEXIST` and
`access(F_OK)` succeeds. With `file-test-existence` denied, `mkdir`, `stat`,
`lstat`, `listdir` and `open` on either spelling, and on any path below such as
`logs/<udid>`, fail with `EPERM`, and `access(F_OK)` is false, whether or not the
directory exists. Other shared-temp paths still answer `EEXIST` and `ENOTDIR`.
Inside Seatbelt, `idb_companion` itself cannot reach MobileDevice
(`AMDeviceNotificationSubscribe` fails), so `idb list-targets` reports no targets;
proof trials, which run without Seatbelt, list and drive simulators through the
wrapper.

## Trial temporary files and Mobile broker

The boundary allocates a mode-0700 directory under `/private/tmp/fs-blind-*`,
retains its protected `boundary/tmp` link across launches, and removes the
directory during restoration. The wrapper assigns `TMPDIR`, `TMP`, `TEMP`,
`CLAUDE_CODE_TMPDIR` and `MAC_CHROMIUM_TMPDIR` from that link, replacing ambient values. zsh ignores
`TMPDIR` and writes each heredoc and here-string to `$TMPPREFIX*`, by default `/tmp/zsh*`, so under
Seatbelt the wrapper also assigns `TMPPREFIX="$TMPDIR/zsh"`; an ambient value never arrives. macOS `mktemp`
still ignores that `TMPDIR` and writes under `/var/folders`, which the profile
denies. `boundary/bin/mktemp` is first on `PATH` and places a default, `-t`,
combined-flag, or `--directory` template in the trial directory. An explicit
template is unchanged, including a template after `--`. Chromium on macOS uses
`MAC_CHROMIUM_TMPDIR` for its singleton socket directory; `TMPDIR` alone does
not redirect it. The boundary also creates a fixed `broker` child directory
and sets `FARMSLOT_BLIND_BROKER_DIR` there. The shared broker package puts
hashed socket paths there and ownership sidecars in general trial temp,
outside `broker`. Non-blind broker paths remain independent of `TMPDIR`.

Seatbelt denies shared temporary writes, including `/tmp`, `/var/tmp` and
`/var/folders`, then admits the trial directory and existing task write scope.

It also denies reads of `/tmp` and `/var/tmp`, under both spellings, except the trial
directory and the browser launcher's port records
(`/tmp/farmslot-browser-validation-<uid>/port-<n>.json`: port, profile, lease; regular
files only, and only while that directory is no link and belongs to the operator). Other runs leave bundles, help output and screenshots there. A worker whose
`curl -o /tmp/bundle.js` was denied used to read the older file of that name, which
could hold the reference answer. The four directories themselves admit
`file-read-metadata`, so `realpath` and `stat` pass through them, but listing them
fails. Hard links, clones and renames out of them fail as well. `/var/folders` stays
readable: dyld, CFPreferences and CoreSimulator keep per-user caches there. A command
that names `/tmp` explicitly now fails with `EPERM`; use `$TMPDIR`. A retained trial
whose profile still lets it list `/tmp` refuses to launch, and preparation refuses a
slot checkout that itself lies in either directory.

Outbound Unix connections admit the resolver and direct children of `broker`,
using an anchored regex with escaped literal paths from the validated physical
allocation and its `/tmp` alias. Logical capsule paths grant no connect access.
That directory admits only socket vnodes, so
workers cannot create or import directories, regular files or symlinks there,
or move or replace the directory itself. Other
trials' socket connections, writes, chmod, unlink and directory renames remain
denied, including through symlinks in the admitted directory. The boundary bin,
routing link and existing private inputs remain protected after these allowances.
Seatbelt denies writes and hardlinks on socket vnodes outside the trial directory.
It also denies socket unlink and hardlink outside `broker`, so moving a containing
directory into general temp cannot enable a second-step socket import. Chromium
can bind its singleton in general temp, but that socket has no connect allowance.
The harness reuses its browser through TCP CDP; Metro also uses TCP. Neither
needs another Unix-connect exception.

### Screen recording (`capture-helper`)

`capture-helper` keeps one ScreenCaptureKit owner per login user with a `flock`
on `/tmp/capture-helper-<uid>.lock`. Its broker socket defaults to
`/tmp/capture-helper-<uid>.sock`. Both are in denied shared temp, so a blind
recording used to fail with `cannot open capture access lock: Operation not
permitted`. A lock per trial would let two owners stop each other's streams. A
broker outside the sandbox would write frames wherever a worker asked.

Boundary preparation creates the host lock file if it is missing. The profile
admits `file-read-metadata` and `file-read-data` on that file under its two fixed
spellings, for regular files only. It does so only while preparation finds the
operator's own single-link regular file there; anything else gets no allowance.
Writing and linking those two paths stay explicitly denied. A link put in the
lock's place later leads to a path the profile still denies.
`flock` needs no write access, so a worker can hold the lock but cannot write a
marker, replace the file, or pass bytes to another trial through it.
`capture-helper` falls back to a read-only descriptor when the read-write open is
refused, and a lock held that way names no holder. Every other shared-temp entry
stays denied, and so does listing `/tmp`. The wrapper sets `CAPTURE_HELPER_SOCKET`
to `capture-helper.sock` in the trial `broker`. A worker's broker therefore starts
in its own sandbox and binds where only that trial can connect. The host broker
socket stays unreachable.

The gateway asks the node service which helper it runs, in the service's own
environment (its `CAPTURE_HELPER_PATH`, then its install's resolver, then the
file its `PATH` finds). A tmux pane may not carry that value. A gateway-local
slot with no node service connected uses the gateway's own resolver. Preparation links the file as
`boundary/bin/capture-helper`, which is first on `PATH`, and the profile admits
reading that one binary and stat on its ancestors. A helper that resolves into
shared temp or a blind capsule gets neither, since that allowance would reopen a
denied path. A farm install
(`~/farmslot-node-dev`) otherwise hides its packages, and resolvers stat a
helper before they run it. Terminal and native launches set `CAPTURE_HELPER_PATH`
to the link's target while it is still an executable regular file; a retained
capsule can outlive its helper. Without a usable link, a terminal launch keeps a
pane's value only when it names an executable regular file. Recording snapshots and timing
sidecars are staged under a fixed-length name beside their destination and
renamed. Foundation's atomic
write staged them in `/var/folders`, which the profile denies writing, and
failed with `NSCocoaErrorDomain Code=513`.

macOS refuses the setuid `/bin/ps` inside Seatbelt, and the profile also denies
executing it. Boundary preparation copies the installed system binary to
`boundary/libexec/ps`, removes setuid and signs the copy ad hoc. The protected
`boundary/bin/ps` on PATH is a wrapper for harness identity and health calls
(`-o lstart=`, `-axo pid=,command=` and similar). It refuses every
environment-printing form: `-E`, BSD-style `e` in any cluster (`eww`, `axe`),
and `-e`, which legacy mode reads as environment (use `-A`). It runs the copy
with `COMMAND_MODE=unix2003`. It gains no process-info allowance. Seatbelt
target filters do not restrict `ps`'s sysctl process-table reads, so process
listing is not confined to the trial's descendants. No outside-sandbox process
helper is used.

### Residual: other processes' environments

The wrapper closes the casual route only. The worker runs as the operator's uid,
and the kernel returns any same-uid process's start-up environment through the
`KERN_PROCARGS2` sysctl. A deliberate numeric read (for example `python3`
ctypes, or running `boundary/libexec/ps` directly) still shows the gateway's,
the tmux server's and other panes' environments. The trial's own launch shells
hold no credential (see Launch shells). The tmux server keeps the environment of
whoever started it, which usually includes operator credentials. Seatbelt cannot block it on
macOS 27.2. Measured on a fake process with these rules added: `(deny
process-info* (target others))`, `(deny process-info-pidinfo (target others))`,
`(deny sysctl-read (sysctl-name "kern.procargs2"))`, `sysctl-name-prefix
"kern.procargs"` and `"kern.proc"`, and `(deny syscall-unix (syscall-number
202))` all leave the read working. `(deny sysctl-read)` stops `ps` only because
it reads `kern.argmax` first, still leaves the numeric read working, and aborts
Node. `(deny process-info*)` aborts Python. The fix is to run blind workers
under a separate macOS uid; that is follow-up work.

Mobile producers and clients must use a broker package version supporting this
directory override. A harness pinned to an earlier package still uses `/tmp` and
will fail closed. Changing `TMPDIR` alone cannot redirect that older broker.

## Review regressions

The manual `blind-seatbelt.live.ts` scenarios execute the production fresh and
retained Pi launch commands with synthetic pool-only provider configuration.
They assert registered provider identity, model limits/reasoning, selected auth
and absence of registry and unselected auth keys. The hosted static scenario
initializes through the production CLI source snapshot, re-initializes the same
retained receipt, and runs `./mark` inside Seatbelt after each initialization.
Both mark checks must pass while the boundary source stays outside the pin.
The lookalike capsule regression renames a synthetic external socket's directory
into `_farmslot-blind-evals/.../boundary/tmp/broker` and checks that a relative
connect fails with `EPERM`, while both physical broker aliases still connect.
