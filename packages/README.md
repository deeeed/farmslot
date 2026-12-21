# Farmslot packages

`packages/` contains reusable libraries and command-line tools. Long-running runtime processes live under `services/`; product surfaces live under `apps/`.

| Package            | Owns                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `protocol/`        | Shared Farmslot API, event, run, slot, recipe, manifest, and artifact contracts.           |
| `recipe-runner/`   | Generic Recipe Protocol v1 runner, adapters, CLI runner support, and artifact writers.     |
| `recipe-cli/`      | Library-wide recipe/action discovery and the harness SDK behind `farmslot recipe`.         |
| `adapter-sdk/`     | The platform adapter contract: `ProjectRuntime`, `defineAdapter`, the adapter registry.    |
| `evidence-viewer/` | HTML for recipe run evidence, and publishing a frozen bundle as a static page.             |
| `adapter-node/`    | Headless Node adapter: `createNodeAdapter`, the dependency check, tsx workspace paths.     |
| `adapter-web/`     | Web platform pieces: browser resolve/launch, CDP-port ownership, extension loading, focus. |
| `adapter-rn/`      | React Native (Expo) adapter: scaffold, doctor, Metro bridge and native UI transports.      |
| `trace-scrubber/`  | The host-aware text scrubber for trace exports and evidence bundles, in CLI and Gateway.   |
| `cli/`             | Human/operator CLI for talking to a running Gateway and validating recipe artifacts.       |
| `capture-helper/`  | Generic window-capture CLI (macOS ScreenCaptureKit + Linux/X11) for screenshots and video. |
| `theme/`           | Shared color, label, lifecycle, flow, and runner presentation tokens for Farmslot clients. |

## Maintenance rules

1. **Packages are reusable.** Keep app/service-specific state and runtime orchestration outside `packages/`.
2. **Protocol is the contract.** Types shared across Gateway, Node, CLI, apps, and recipe tooling belong in `@farmslot/protocol`. Portable client controllers and the ADR-071 resource cache are explicit exceptions to keeping implementations outside protocol. They open no sockets and import no platform storage or framework state libraries.
3. **Runner is generic.** Project-specific recipe actions belong in project runners or adapters, not in `recipe-runner`.
4. **Every package has a README.** Each README must include `## Source layout`, `## Maintenance rules`, and `## Local quality` sections that explain ownership, source layout, quality commands, and what does not belong there.
   Every package must also expose `typecheck` and `quality` scripts.
5. **Prefer owner imports.** Import from the package/module that owns the symbol instead of creating convenience re-export piles.
6. **Run package quality before committing package changes:**

```bash
yarn workspace @farmslot/protocol quality
yarn workspace @farmslot/recipe-runner quality
yarn workspace @farmslot/recipe-cli quality
yarn workspace @farmslot/adapter-sdk quality
yarn workspace @farmslot/evidence-viewer quality
yarn workspace @farmslot/adapter-node quality
yarn workspace @farmslot/adapter-web quality
yarn workspace @farmslot/adapter-rn quality
yarn workspace @farmslot/trace-scrubber quality
yarn workspace @farmslot/cli quality
yarn workspace @farmslot/theme quality
```

## Package boundary guide

- Put shared schemas, RPC method names, event names, and cross-process data shapes in `protocol/`.
- Put recipe execution mechanics and generic adapters in `recipe-runner/`.
- Put recipe/action discovery and the harness SDK in `recipe-cli/`.
- Put the platform adapter contract in `adapter-sdk/`.
- Put evidence pages and evidence sinks in `evidence-viewer/`.
- Put the headless Node platform (dependency check, tsx workspace paths, overlay cleanup) in `adapter-node/`.
- Put browser process and CDP mechanics for web platforms in `adapter-web/`.
- Put Expo/React Native scaffolding, checks and transports in `adapter-rn/`.
- Put Gateway operator commands in `cli/`.
- Put generic OS window-capture, screenshot, and MP4 recording primitives in `capture-helper/`.
- Put UI-neutral visual tokens in `theme/`.
- Put daemon/service behavior in `services/*`, not here.
