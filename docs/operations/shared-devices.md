# Share one device between slots on one laptop

Several worktree slots can use one simulator, emulator or Android phone. One run holds it at a
time. The others wait in the order they asked, and the next one is served when the holder
finishes, fails, is cancelled or has its slot reset. Leases are runtime capabilities (ADR-080
Part B); there is nothing else to start.

Use a dedicated device. Its app data is wiped between borrowers.

## 1. Declare the device in the pool

In `pool/<machine>.json`, list the device once and let each slot borrow it with `$shared`:

```json
{
  "machine": "laptop",
  "platform": "ios",
  "shared_resources": {
    "ios-sim-1": {
      "identity": { "simulator": "<simulator UDID>" },
      "meta": { "kind": "simulator", "platform": "ios", "dedicated": true },
      "isolation": "wipe-app"
    }
  },
  "slots": [
    {
      "id": "laptop-1",
      "resources": {
        "ios-sim": { "$shared": "ios-sim-1" },
        "dev-server": { "port": 8085, "metro_port": 8086 }
      }
    },
    {
      "id": "laptop-2",
      "resources": {
        "ios-sim": { "$shared": "ios-sim-1" },
        "dev-server": { "port": 8105, "metro_port": 8106 }
      }
    }
  ]
}
```

The other slot fields (`repo`, `session`) stay as they are. For Android use `"platform":
"android"`, `"kind": "device"` or `"emulator"`, and an `adb_serial` identity.

The pool refuses to load a shared device when:

- `dedicated` is not `true`, or `isolation` is missing;
- two slots that share it use the same port;
- a slot names the same device inline as well as through `$shared`;
- a slot borrows more than one shared device; or
- it is a physical iPhone, which is not supported yet.

## 2. Name the isolation policy in the project

`isolation` names an entry of `isolation_policies` in `projects/<name>/project.json`. It says how
one borrower's app is removed, and what is checked before the next one starts:

```json
{
  "isolation_policies": {
    "wipe-app": {
      "requiresDedicated": true,
      "outgoing": [
        { "step": "clear-app-data", "bundleIds": ["com.example.app"] },
        { "step": "uninstall-app", "bundleIds": ["com.example.app"] },
        { "step": "remove-port-mappings" }
      ],
      "postconditions": [
        { "check": "apps-absent", "bundleIds": ["com.example.app"] },
        { "check": "stores-empty" },
        { "check": "no-lease-port-mappings" },
        { "check": "device-healthy" }
      ],
      "incoming": [
        { "check": "trusted-preflight" },
        { "check": "marker-absent" },
        { "check": "marker-written" },
        { "check": "endpoint-bound", "expect": "borrower-metro-port" }
      ]
    }
  }
}
```

If the device cannot be cleaned, it is not handed to the next run.
