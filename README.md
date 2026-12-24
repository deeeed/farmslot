<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/farmslot-readme-banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/brand/farmslot-readme-banner-light.svg" />
  <img alt="Farmslot, project-agnostic orchestration for autonomous coding agent fleets" src="assets/brand/farmslot-readme-banner-dark.svg" width="100%" />
</picture>

# farmslot

[![GitHub stars](https://img.shields.io/github/stars/deeeed/farmslot?style=flat&color=yellow)](https://github.com/deeeed/farmslot/stargazers)

Run many coding agents at once and trust what they deliver. Each agent gets an isolated checkout on your own machines, proves its work, and brings you the evidence. You decide what ships.

Farmslot is a framework. It defines open specs for agent work and ships the implementation we recommend.

**Install with one command.**

```bash
curl -fsSL https://raw.githubusercontent.com/deeeed/farmslot/main/install.sh | bash
```

The installer checks your tools, sets up `~/farmslot/`, and ends with a green `farmslot doctor`. [Getting started](https://farmslot.io/docs/guides/getting-started) explains each step.

> [!WARNING]
> **Active development preview.** Expect experimental features, rough edges, and changing APIs. Some docs may run ahead of the code. Use Farmslot as an early developer tool, not as a stable production dependency.

> Why the name? I know. It stuck because it means farming out agent work across many isolated slots. Naming is harder than scheduling the agents.

## Why use it

Agents write good code, and they write more of it than you can review. Your attention is the limit. Farmslot helps you get more agent work done without lowering your guard.

- **Run more at once.** Each slot is an isolated environment with its own checkout, ports, and runtime files. Several copies of your app can run side by side, on one machine or several.
- **Trust the output.** A trust layer sits between the agent and you. Recipes check how the real app behaves and store the evidence. A separate session can review the change before you do.
- **Work with many models in one place.** One model writes, another reviews, and you compare them on the same task.
- **Use what you pay for.** Spread work across your model subscriptions before their limits reset.
- **Spend less.** Agents reuse recipes from a library instead of working out your app again. A replay needs no model.
- **Unblock from anywhere.** Approve, answer, or redirect an agent from the Companion phone app.

[Why Farmslot?](https://farmslot.io/docs/concepts/why-farmslot) explains each one and says when you do not need it.

Farmslot runs on your own machines, with no hosted service in between. Runs, evidence, and credentials are stored there by default. Agents still send what they read to your model providers, and runs can push code and evidence to GitHub or to storage that you configure.

## What it does

You ask for a change. Farmslot gives an agent its own checkout, makes it prove the change, and brings the result to you. Three layers explain the rest.

<p align="center">
  <a href="https://farmslot.io/docs/concepts/mental-model">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="apps/docs/static/img/mental-model-dark.svg" />
      <img alt="Farmslot in three layers. Where work runs, how work gets proven, and how you steer and measure it." src="apps/docs/static/img/mental-model-light.svg" width="560" />
    </picture>
  </a>
</p>

1. **Where work runs.** One gateway holds the state. A node on each machine does the work. A project pack describes your app. Scheduled runs use prepared **slots**, and a **standalone workspace** is any other folder where you chat with an agent.
2. **How work gets proven.** This is the trust layer. A development run prepares a slot, lets the agent work, and runs a recipe against the real app. A separate session reviews the change. You approve it, and then the gateway publishes and follows CI. Your project's policy can change these steps. A work graph orders several tasks.
3. **How you steer and measure it.** Native Chat talks to Claude, Codex, Cursor, OpenCode, and Pi, and to Gemini models through Antigravity. Drops share pages and images at a stable link. Evals compare setups on the same task. You work from Command Center, the Companion phone app, or the CLI.

[The mental model](https://farmslot.io/docs/concepts/mental-model) explains each part with a picture.

### Specs first

Recipes, task folders, worker signals, and the gateway API are documented specs. You can implement them in any client, worker, or runner. Workers report progress as data, so a client can follow a run without parsing terminal text. The gateway, Command Center, Companion, and CLI in this repo are the recommended implementation. [The framework](https://farmslot.io/docs/concepts/agentic-engineering-framework) lists the specs.

## Try it

```bash
farmslot project add <pack-dir-or-git-url>   # register your project and create its slots
farmslot up                                  # start the gateway and Command Center
farmslot dispatch                            # pick a task and a slot, then start the run
farmslot doctor                              # check the setup, with a fix for each failure
farmslot update                              # get the latest version, which changes daily
```

[Getting started](https://farmslot.io/docs/guides/getting-started) and [onboarding](docs/operations/onboarding.md) have the details. The [pack contract](docs/reference/project-packs.md) lists what a pack can declare, and `packs/example-app/` is a working one.

If a project takes long to build, add `--no-setup` to register it first. Build one farm later with `--project <name>`.

<details>
<summary>Installer options</summary>

- On macOS, the installer offers to install missing common tools with Homebrew. Set `FARMSLOT_AUTO_INSTALL=1` to accept those prompts.
- It uses your existing `asdf` or `nvm` Node setup.
- It checks for the `capture-helper` CLI, which records live evidence, and can install it.
- If you are signed in to the [GitHub CLI](https://cli.github.com/), it may ask once to star this repo.

</details>

### Try the Command Center from a checkout

```bash
yarn install
cp .env.ports.example .env.ports   # change the ports if something else uses them
bash scripts/dev.sh
```

Open the UI address that the script prints. With the default ports it is [http://localhost:5174](http://localhost:5174). You can look around the demo pool right away. Its slots start disabled, so running a task there takes more setup. [Local demo and CLI access](https://farmslot.io/docs/guides/local-demo-and-cli) covers the CLI and agents.

### Hosted Command Center → local gateway (wss)

The hosted Command Center at [https://farmslot.io/cc](https://farmslot.io/cc) uses HTTPS. Since Chrome 150, an HTTPS page cannot open a plain `ws://` connection to a local gateway. The "Insecure content" site setting does not change that. A `wss://` connection works, so give your gateway a trusted certificate.

```bash
farmslot certs setup   # one time, writes certificates to ~/.farmslot/certs
farmslot up            # serves wss:// on --port + 1, which is 7778 by default
```

`certs setup` creates up to two certificates, and the gateway serves both on one port.

- **Tailscale.** If you are signed in, `tailscale cert` issues a publicly trusted certificate for `<host>.<tailnet>.ts.net`. Turn on HTTPS certificates in the Tailscale admin console first. The connect link and `farmslot pair` put this address first.
- **mkcert.** If [mkcert](https://github.com/FiloSottile/mkcert) is installed, it issues a locally trusted certificate for `localhost` and this machine's LAN and VPN addresses. Add more names with `--name <host>` and `--ip <addr>`. You can repeat both flags.

To use another port, pass `farmslot up --tls-port <port>` or set `FARMSLOT_GATEWAY_TLS_PORT`. Without a certificate the gateway serves only `ws://`, so open the local UI at `http://localhost:7777` instead.

Chrome also asks for permission before a public page reaches a local address. Click "Allow local network access" in Command Center and accept the prompt. If you denied it earlier, allow "Local network access" in the site settings and click "Check again".

## Learn more

- [The mental model](https://farmslot.io/docs/concepts/mental-model) for the ideas, with pictures
- [What is Farmslot?](https://farmslot.io/docs/intro) for the feature tour
- [Adoption path](https://farmslot.io/docs/guides/adoption-path) for starting small
- [Local demo and CLI access](https://farmslot.io/docs/guides/local-demo-and-cli)
- [Gateway API](https://farmslot.io/docs/reference/gateway-api) for scripts and tools
- [Architecture overview](ARCHITECTURE.md) for the system topology and package layers
- [Code quality standard](CODE_QUALITY.md) for the checks each change must pass
- [Documentation website](https://farmslot.io)

## Reference integrations

Your project keeps its own commands, fixtures, and recipes. Two public projects show how that looks.

- **AudioLab.** [github.com/deeeed/audiolab](https://github.com/deeeed/audiolab) is an Expo and React Native monorepo. It uses Recipe Protocol v1 to test its audio and native modules through its own recipe runner. Start here if you want to adapt an existing app.
- **Farmslot itself.** This repo includes `projects/farmslot-farm/project.json` and `pool/farmslot-demo.json`, so Farmslot can run work on its own code. The dev script shows the demo pool. An installed gateway hides it until you set `FARMSLOT_DEMO_POOL=1`.

## Adding a project

`farmslot project add` is the short way. To write the files by hand, create a Git repository for each project inside `projects/`.

```bash
cd projects/
mkdir my-app-farm && cd my-app-farm
git init
```

Create `project.json`:

```json
{
  "name": "my-app-farm",
  "default_branch": "main",
  "hooks": {
    "preflight": "npm install && npm start &",
    "health_check": "curl -s http://localhost:{{METRO_PORT}}/health",
    "dev_server_check": "lsof -i :{{METRO_PORT}} >/dev/null 2>&1"
  },
  "health": {
    "ready_indicator": "ok",
    "parse_health": "python3 -c \"import json,sys; print(json.load(sys.stdin).get('status',''))\"",
    "dev_server_name": "DevServer"
  },
  "fixtures": {
    "templates": [{ "src": ".env.template", "dst": ".env", "vars": ["PORT"] }],
    "files": []
  },
  "platforms": {}
}
```

Then reference it in your pool JSON:

```json
{ "machine": "my-server", "project": "my-app-farm", ... }
```

You do not need to change any lifecycle script.

## Adding a machine

Create `pool/<machine>.json`:

```json
{
  "machine": "my-server",
  "project": "my-app-farm",
  "platform": "linux",
  "host": "my-server.local",
  "ssh_user": "deploy",
  "dispatch_cmd": "cd {repo} && {claude_path} --dangerously-skip-permissions",
  "env": { "MY_APP_HARNESS_BIN": "/home/deploy/.local/bin/my-app-harness" },
  "slots": [
    {
      "id": "my-server-1",
      "repo": "~/dev/my-app",
      "metro_port": 3000,
      "session": "my-server-1",
      "slot_vars": { "PORT": "3000" }
    }
  ]
}
```

Put the location of machine-specific tools in `env`, so that `project.json` works on every machine. The gateway exports `env` for these commands.

- Runner launches and reloads
- The prepare install, preflight, health, and unlock hooks
- The `health_ok` probe of a profile
- Recipe runs

A value in `env` wins over the same name in a project's `command_env`.

## Development (multi-worktree)

Several worktrees can run dev servers at the same time when each one has its own ports.

1. Run `yarn install` at the root of the worktree. Each worktree needs its own `node_modules`, so do not symlink it from another checkout.
2. Copy `.env.ports.example` to `.env.ports` at the repo root.
3. Set ports that no other worktree uses. The main worktree needs this file too, because the launchers have no shared default.
   ```bash
   GATEWAY_PORT=7778
   METRO_PORT=7848
   VITE_PORT=5175
   ```
4. Run `bash scripts/dev.sh`. Running `yarn dev` directly skips your port file.

| Worktree | Gateway | Metro | Vite UI |
| -------- | ------- | ----- | ------- |
| main     | 7777    | 7677  | 5174    |
| farm     | 7778    | 7848  | 5175    |
| next     | 7779    | 7849  | 5176    |

A remote node connects to one gateway only, which is the main one on port 7777. A worktree gateway reads the fleet over SSH when it first starts. Live commands and terminal streaming work only on the main gateway.

Connected nodes watch their resources, so the gateway has fresh data. To turn that off, set `FARMSLOT_RESOURCE_WATCHES=0` or `FARMSLOT_RESOURCE_WATCHES=false` before you start the gateway. You can also pause and resume the watches in Command Center's fleet resource view. The same view can preview and clean up idle resources through your project's shutdown hooks.

## Architecture

[ARCHITECTURE.md](ARCHITECTURE.md) has the system diagram. [docs/README.md](docs/README.md) and [docs/adr/](docs/adr/) have the full design. These decisions shape most of the code.

- The pool file owns the machine. It holds SSH settings, ports, and devices.
- The project file owns the app. It holds the commands to boot, check, and recycle it.
- Scripts know nothing about a project. They read `project.json`.
- Local slots run without SSH. Farmslot detects them by hostname.
- Each `projects/<name>-farm/` is its own Git repository.

```
farmslot/
  apps/              # Command Center, desktop app, Companion, docs
  services/          # Gateway and node
  packages/          # Shared contracts, recipe engine, `farmslot` CLI
  scripts/           # Lifecycle scripts used by the gateway and CLI
  pool/              # Machines, with their slots, ports, and devices
  projects/          # Your project configs, each in its own Git repo
    <name>-farm/
      project.json   # Hooks, health checks, fixture mappings
      fixtures/      # Env templates, config files, test data
      templates/     # Task templates for workers and orchestrators
  docs/              # Architecture, protocols, reference
```

## Monorepo package boundaries

Keep code with its owner. The protocol defines contracts, recipe packages run recipes, services orchestrate, and apps render.

| Area                          | Owns                                                           | Does not own                                   |
| ----------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
| `apps/command-center`         | The web UI and repo-level quality scripts                      | Contracts, local execution, or reusable APIs   |
| `apps/command-center-desktop` | The Mac app around the same UI                                 | UI source or a gateway                         |
| `apps/companion`              | The phone app                                                  | Orchestration or project behavior              |
| `apps/docs`                   | This documentation site                                        | Contracts, unless a spec says so               |
| `services/gateway`            | Runs, state, task rendering, policy, and publication gates     | Local execution that a node can own            |
| `services/node`               | Execution, files, processes, tmux, and screens on one machine  | Scheduling across machines, or UI              |
| `packages/protocol`           | Data, RPC, and recipe contracts with pure validators           | Running recipes, reading task folders, or UI   |
| `packages/capabilities`       | Local operations shared by the node and the gateway fallback   | Orchestration policy                           |
| `packages/recipe-runner`      | Running recipe graphs, plus generic adapter helpers            | Task closeout, dispatch, or project meaning    |
| `packages/recipe-cli`         | Recipe discovery and the SDK behind `farmslot recipe`          | Recipe execution or platform adapters          |
| `packages/agent-runtime`      | `mark`, `SIGNAL.json`, terminal contracts, and artifact checks | Recipe execution, schemas, or skill text       |
| `packages/skills`             | Agent instructions, their packaging, and installers            | Runtime scripts or validators                  |
| `packages/cli`                | The `farmslot` command and operator workflows                  | Long-running orchestration or local execution  |
| `packages/handoff`            | Handoff and report helpers for moving run context              | UI or changes to run state                     |
| `packages/run-bundle`         | Run bundle contracts, with scrub and export helpers            | Live runs, task execution, or UI               |
| `packages/adapter-rn`         | Recipe helpers for Expo and React Native                       | App meaning, which belongs in the project pack |
| `packages/theme`              | Shared visual tokens and components                            | Product state, contracts, or runtime behavior  |
| Other `packages/*`            | Small reusable libraries, each with a named owner              | Code that only one app or service uses         |

Moving a folder does not rename its package. The folder shows who owns the code, and the `@farmslot/*` name is what other code imports.

---

Created by [Arthur Breton](https://siteed.net)

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=deeeed/farmslot&type=date&legend=top-left)](https://www.star-history.com/#deeeed/farmslot&type=date&legend=top-left)

## License

MIT. See [LICENSE](LICENSE).
