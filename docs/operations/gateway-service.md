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
never sees it missing. `dist/` mirrors `src/` path for path. `farmslot update` runs both builds.
`farmslot doctor` reports each output as current, stale or missing.

## Service commands (macOS)

| Command                                      | Effect                                                                             |
| -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `farmslot gateway install [--port] [--host]` | Writes `~/Library/LaunchAgents/com.farmslot.gateway.plist` and starts the gateway. |
| `farmslot gateway start`                     | Starts the installed service and waits for `/health`.                              |
| `farmslot gateway stop`                      | Boots the job out of launchd and waits until the port is released.                 |
| `farmslot gateway restart`                   | `stop`, then `start`.                                                              |
| `farmslot gateway logs [--follow] [--lines]` | Prints `<FARMSLOT_HOME>/logs/gateway.log`.                                         |
| `farmslot gateway uninstall`                 | Stops the service and removes its plist. The log stays.                            |

`--instance dev` selects `com.farmslot.gateway.dev`, beside the node's `com.farmslot.node.dev`.
`start`, `stop` and `restart` read the port from the installed plist. `install` refuses a stale or
missing compiled gateway and a port another process holds.

`farmslot update` restarts a running gateway service after it rebuilds. The node service runs a
deployed copy, so `update` names the `scripts/deploy-node.sh` call that applies the new code.

## Without the service

`farmslot up` starts the same compiled gateway and node in the background when their `dist/` is
current, and from source with TSX otherwise. Without TLS it opens
`http://localhost:<port>#connect=…`, the Command Center the gateway serves: a hosted HTTPS page
refuses `ws://` as mixed content. With TLS (`farmslot certs setup`) it opens the hosted Command
Center over `wss://`.
