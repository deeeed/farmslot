# Compiled gateway service

Farmslot runs as compiled JavaScript in production: one Node process per role, no TSX loader, no
source watcher and no Vite dev server. Editing a `.ts` file never reloads it; a rebuild and a
restart do.

## Three nouns

- **Gateway.** One daemon, `node services/gateway/dist/index.js`. One port serves WebSocket RPC
  (`/ws`), `/health` and the built Command Center UI (`apps/command-center/ui/dist`), so the page
  and its `ws://` connection share an origin.
- **Node.** One per machine, `node services/node/dist/index.js`. It connects to the gateway and
  runs that machine's slots, tmux sessions and capture.
- **Project.** Configuration, not a process: `projects/<name>/project.json` plus its hooks and
  templates. The gateway reads it and the node runs its hooks.

```mermaid
flowchart LR
  browser["Browser<br/>http://localhost:7777"] -- "GET / (UI) + ws:// /ws" --> gateway
  cli["farmslot CLI"] -- "ws:// RPC" --> gateway
  subgraph host["Gateway host"]
    launchd["launchd<br/>com.farmslot.gateway"] -- "runs" --> gateway["Gateway<br/>services/gateway/dist/index.js"]
  end
  node["Node<br/>services/node/dist/index.js"] -- "ws:// register" --> gateway
  gateway -- "reads" --> project["Project<br/>projects/&lt;name&gt;/project.json"]
  node -- "runs hooks of" --> project
```

## Build

```bash
node scripts/build-dist-atomic.mjs . @farmslot/gateway @farmslot/node   # dist/ for both + their packages
yarn workspace @farmslot/command-center-ui build                        # apps/command-center/ui/dist
```

`build-dist-atomic` builds each workspace dependency first, skips packages whose `dist/` already
matches their sources, and swaps each new `dist/` into place in one rename, so a running gateway
never sees it missing. `dist/` mirrors `src/` path for path. A package's own build
(`yarn workspace @farmslot/gateway build`) writes `dist/` in place and ends with
`scripts/finish-dist-build.mjs`, which records the same `dist/.build-hash` receipt. `farmslot up`,
`doctor` and `gateway install` treat a build as current only when its receipt matches its sources
and those of the packages it builds against. `farmslot update` runs both builds.

## Service commands (macOS)

| Command                                      | Effect                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `farmslot gateway install [--port] [--host]` | Writes `~/Library/LaunchAgents/com.farmslot.gateway.plist` and starts the gateway.          |
| `farmslot gateway start`                     | Starts the installed service and waits until its own process serves `/health`.              |
| `farmslot gateway stop`                      | Boots the job out of launchd and waits until its process has exited.                        |
| `farmslot gateway restart`                   | `stop`, then `start`.                                                                       |
| `farmslot gateway logs [--follow] [--lines]` | Prints the installed job's log (`<FARMSLOT_HOME>/logs/gateway.log` of the installing home). |
| `farmslot gateway uninstall`                 | Stops the service and removes its plist. The log stays.                                     |

`--instance dev` selects `com.farmslot.gateway.dev`, beside the node's `com.farmslot.node.dev`.
The installed plist records what runs: the checkout, Farmslot home, port, bind address and log.
`start`, `stop`, `restart`, `logs` and `doctor` read them from it. The service counts as up only
when launchd's process for the label holds that port and answers `/health` on that bind.

`install` refuses a stale or missing compiled gateway, and a port another process holds; a
running installation is then left unchanged. A replacement that does not start is rolled back to
the previous definition.

`farmslot update` restarts a gateway service only when its plist runs the updated checkout with
the same Farmslot home. A node service runs a deployed copy: when it dials one of those gateways,
`update` redeploys it with `scripts/deploy-node.sh`, keeping its gateway URL. While that gateway
has active runs, or their count cannot be read, the redeploy is deferred and `update` prints the
command to run later. Uninstalling a workspace unloads the gateway services installed from it.

## Without the service

`farmslot up` starts the same compiled gateway and node in the background when their `dist/` is
current, and from source with TSX otherwise. Without TLS it opens
`http://localhost:<port>#connect=…`, the Command Center the gateway serves: a hosted HTTPS page
refuses `ws://` as mixed content. When that UI is not built yet it opens nothing and prints the
build command. With TLS (`farmslot certs setup`) it opens the hosted Command Center over `wss://`.
