# Compiled gateway service

Farmslot runs as compiled JavaScript in production: one Node process per role, no TSX loader, no
source watcher and no Vite dev server. Editing a `.ts` file never reloads it; a rebuild and a
restart do.

## Three nouns

- **Gateway.** One daemon, `node services/gateway/dist/index.js`. One port serves WebSocket RPC
  (`/ws`), `/health` and the built Command Center UI (`apps/command-center/ui/dist`), so the page
  and its `ws://` connection share an origin.
- **Node.** One per machine, running `node services/node/dist/index.js` when launched by compiled `farmslot up`; fleet nodes installed by `scripts/deploy-node.sh` run the same compiled build from their install's `dist/index.js`. It connects to the gateway and runs that machine's slots, tmux sessions and capture.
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
node scripts/build-ui-atomic.mjs                                        # apps/command-center/ui/dist
```

`farmslot gateway deploy` runs both and then restarts the service if it needs the new code.

`build-dist-atomic` builds each workspace dependency first, skips packages whose `dist/` already
matches their sources, and swaps each new `dist/` into place in one rename, so a running gateway
never sees it missing. `dist/` mirrors `src/` path for path. A package's own build
(`yarn workspace @farmslot/gateway build`) writes `dist/` in place and ends with
`scripts/finish-dist-build.mjs`, which records the same `dist/.build-hash` receipt. `farmslot up`,
`doctor` and `gateway install` treat a build as current only when its receipt, and the receipt of
every workspace package it builds against, matches the current sources. A dependency built
without a receipt keeps the service stale (the finish step warns); `build-dist-atomic` records
receipts for the whole chain. `farmslot update` runs both builds.

`build-ui-atomic` does the same for the Command Center UI: it skips a build whose receipt matches
the UI workspace, the sources of the workspace packages it depends on and `yarn.lock`, and
otherwise builds beside `dist/` and swaps it in, so pages load throughout. A failed build leaves
the served UI as it was. Shell settings such as `VITE_*` never reach this build; put them in
`apps/command-center/ui/.env.local`. `--force` rebuilds either one. A plain `vite build` empties `dist/` for the
whole build and records no receipt, so `doctor` judges it by modification times and the next
deploy replaces it.

## Service commands (macOS)

| Command                                      | Effect                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `farmslot gateway install [--port] [--host]` | Writes `~/Library/LaunchAgents/com.farmslot.gateway.plist` and starts the gateway.          |
| `farmslot gateway start`                     | Starts the installed service and waits until its own process serves `/health`.              |
| `farmslot gateway stop`                      | Boots the job out of launchd and waits until its process has exited.                        |
| `farmslot gateway restart`                   | `stop`, then `start`. Never builds; warns when the gateway or UI build is stale or missing. |
| `farmslot gateway deploy`                    | Rebuilds what is stale in this checkout, then restarts the service if it needs it.          |
| `farmslot gateway logs [--follow] [--lines]` | Prints the installed job's log (`<FARMSLOT_HOME>/logs/gateway.log` of the installing home). |
| `farmslot gateway uninstall`                 | Stops the service and removes its plist. The log stays.                                     |

`--instance dev` selects `com.farmslot.gateway.dev`, beside the node's `com.farmslot.node.dev`.
The installed plist records what runs: the checkout, Farmslot home, port, bind address and log.
`start`, `stop`, `restart`, `logs` and `doctor` read them from it. The service counts as up only
when launchd's process for the label listens on that port and answers `/health` on an address that
process itself is bound to (the checkout `.env` can change the bind the plist names).

`install` refuses a stale or missing compiled gateway, and a port another process holds; a
running installation is then left unchanged. The previous definition is kept at
`<plist>.previous` until the replacement serves. A replacement that does not serve is stopped and
the previous definition put back, started again only if it was running. If the failed replacement
cannot be stopped, the error says so and the previous definition stays at `<plist>.previous`. Until an operator restores or removes that file, `install` refuses to run again.

A reinstall keeps environment values it does not set itself, such as a hand-added
`FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS` or `FARMSLOT_GATEWAY_DPOP`
([device keys](../reference/identity-and-credentials.md#device-keys)), and prints their names, never their values. It always sets
the port, host, home and `PATH`. The `FARMSLOT_GATEWAY_TLS_*` values follow the certificates found at
install time, so a removed certificate is dropped.

`deploy` builds gateway, node and UI from the checkout it runs in, and refuses when the installed
service runs another checkout. It restarts the service when the gateway was rebuilt, or when the
running process started before the current build. The gateway reads the UI from disk, so a UI-only
change is live at once and nothing restarts. A stopped service stays stopped. `--restart` restarts
anyway, `--force` also rebuilds everything, `--skip-ui` leaves the UI, and `--drain` waits for
in-flight steps before the restart. Node services run a deployed copy, which
`scripts/deploy-node.sh` updates. `scripts/deploy-gateway.sh` is the same command from the
checkout's own CLI.

`farmslot update` restarts a gateway service only when its plist runs the updated checkout with
the same Farmslot home. A node service runs a deployed copy, and redeploying stops it while its
slots may still admit runs, so `update` never redeploys it. For a node that dials one of those
gateways on a loopback `ws://` endpoint, `update` prints the exact
`scripts/deploy-node.sh --home <its home>` command to run when the machine has no runs, after
deploy-node's own `--dry-run` confirms that command writes back its label and URL; a definition
deploy-node would rewrite (a `wss://` URL, another label) is reported as unsupported. Uninstalling
a workspace unloads the gateway services installed from it, and removes nothing when one cannot
be unloaded. One `install` per label runs at a time (`<plist>.install-claim`).

## One-click update

**Update checkout** in the Command Center banner calls `gateway.update`. It fast-forwards a clean
default branch. For a compiled gateway that launchd or systemd starts again, it then:

1. Installs dependencies when they changed. A checkout installed without Companion gets only the
   packages the builds need.
2. Builds the gateway, node and UI. If the install or a build fails, it restores the previous
   commit and the old gateway keeps running.
3. Holds new disruptive steps, waits up to 5 minutes for those in flight, and restarts. If they do
   not finish, the gateway stays up and the banner asks for a restart.

Any other gateway stops after the fast-forward and refuses a dependency change.

The checkout must be on the default branch, not a detached commit. The service needs `yarn` on its
`PATH` and a writable `HOME`. The job that `farmslot gateway install` writes restarts as is. A
systemd unit also needs:

- `Restart=always` or `Restart=on-failure`.
- A `MemoryMax` (and `MemorySwapMax` backed by swap on small hosts) that fits the build, which runs
  in the gateway's own cgroup. Build steps default to a `3072` MB V8 old-space floor; set
  `FARMSLOT_BUILD_MAX_OLD_SPACE_MB` on the service to override it.

## Bind address

On `0.0.0.0` without TLS, credentials and terminal traffic cross the network in clear text. The
gateway logs a `[security]` warning when it starts that way, and `farmslot doctor` reports it.
Bind one private interface instead, such as the machine's Tailscale address:

```bash
farmslot gateway install --port <port> --host "$(tailscale ip -4)"
```

A gateway bound to one interface opens `127.0.0.1` first, on the plaintext and the TLS port, so the
local CLI, node, browser and Tailscale Serve keep working. If the machine does not have the address
yet, as before Tailscale starts, the gateway keeps serving `127.0.0.1` and retries every 5 seconds.
Until then `/health` and `gateway.status` list that listener as `waiting`, `farmslot doctor` warns,
and pairing offers no direct URL for it. This also means `install --host` with a mistyped address
starts and waits. Any other failure of the plaintext
port, such as a port in use, still stops the gateway; a TLS failure leaves `ws://` serving.

Everything else has to reach that address: first point each remote node's gateway URL
at it (`scripts/deploy-node.sh`), then switch. To go back:

```bash
farmslot gateway install --port <port> --host 0.0.0.0
```

`farmslot certs setup` adds a `wss://` port and ends the warning, but the plaintext port stays
open on the same address. Only a narrower bind closes it.

## Without the service

`farmslot up` starts the same compiled gateway and node in the background when their `dist/` is
current, and from source with TSX otherwise. Without TLS it opens
`http://localhost:<port>#connect=…`, the Command Center the gateway serves: a hosted HTTPS page
refuses `ws://` as mixed content. When that UI is not built yet it opens nothing and prints the
build command. With TLS (`farmslot certs setup`) it opens the hosted Command Center over `wss://`.
