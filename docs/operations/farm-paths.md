# Migrating a machine to one farm root

Operator procedure for [ADR-039 Amendment 6](../adr/039-run-portable-bundles.md#amendment-6-2026-11-09-one-farm-root-per-instance-one-path-resolver). Keep with the migration command.

Stop the instance's gateway and node. From its existing checkout, retain its legacy per-store environment overrides and use the local CLI. For example, from `apps/command-center`:

```sh
nice -n 15 yarn farmslot paths migrate --home /path/to/farm --data /volume/farm --plan
nice -n 15 yarn farmslot paths migrate --home /path/to/farm --data /volume/farm --apply
nice -n 15 yarn farmslot paths --home /path/to/farm --json
```

`--data` defaults to `FARMSLOT_DATA`, then `<target home>/data`. Use a separate data subdirectory per instance. Planning writes nothing. `--json` lists moves, bytes to copy, volume methods, rewrites, retained paths and conflicts. A same-volume rename copies nothing, so it shows 0 bytes.

## Options

- **`--target-home <dir>`** renames the home, for example `--home ~/.farmslot-dev --target-home ~/.farmslot`. It defaults to `--home`. The target must be absent or empty (journals left by a rolled-back migration are allowed) and must not overlap the source. Every source entry needs a destination, otherwise the plan reports a conflict. Directories the migration empties are removed, including the old home. Repeat the same `--target-home` to resume.
- **`--root <dir>`** selects the farm checkout whose state migrates and overrides `FARMSLOT_ROOT`. Set one of them when running the installed CLI: it refuses to treat its own install directory as the farm root.
- **`GATEWAY_PORT`** (environment) is the port that must not be listening. It defaults to 7777, so set it for an instance on another port.

Check `farmRoot`, `sourceHome`, `targetHome`, `runArchiveRoot` and `gatewayPort` in the `--plan` output before applying:

```sh
GATEWAY_PORT=7780 farmslot paths migrate --home ~/.farmslot-dev --target-home ~/.farmslot --root /path/to/checkout --plan
```

Only values that are entirely a path are rewritten, including `~/` and `file://` forms. Old paths inside prose, such as chat text, keep their original bytes. The one exception is stored review prompts, where the quoted `TASK.md` and `mark` paths a resumed review needs are rewritten.

## Safety checks

Apply and rollback refuse while a native chat host or supervisor uses either home, or a gateway or node does, wherever it is installed. A gateway or node whose environment cannot be read also refuses. A recorded PID counts only if its command line still looks like the process that wrote it, so reused PIDs and dependency lockfiles do not block.

They also refuse live PID/lock holders, a listening gateway port, non-terminal runs, staged archives, `.retention-*` bundles, redirected targets, collisions and insufficient space. No new symlinks are created.

Every symlink in a moved tree is checked, and the plan lists all problems at once:

- A link the migration would break or redirect is a conflict. So is a link that is already broken and points into the old home or a moved tree.
- A link that is already broken and points anywhere else does not block. The plan lists it as a `Warning:` among the retained paths, and it moves with its text unchanged.

The journal is `<target home>/backups/migrate-<timestamp>-<id>.json`. Moves rename on the same volume. Planning reads only names and symlinks there, not file contents, and neither apply nor rollback hashes the renamed files. Rolling back such a tree therefore also returns files that changed after the migration. Absolute links inside a renamed tree are pointed at its new location; if one sits in a read-only directory, the tree is copied instead. Copies, including all cross-volume moves, verify file lists, bytes, permissions and SHA-256 before removing sources. Atomic rewrites keep original bytes beside the journal. Repeat `--apply` after interruption.

Older archive roots are discovered through run-manifest links and media availability paths. Their run directories merge into `data/run-archive`, with every manifest entry preserved, including duplicates. Payload collisions refuse. Bundle ownership/settings, archive paths/links, media availability, pin provenance/receipts and moved JSON/JSONL references follow the new roots.

Slot checkouts and runtime directories stay in place, as do already placed data and shared legacy prepare scratch. Code deployment and service operations remain separate. Provision the instance's code before restarting.

While stopped, roll back with:

```sh
nice -n 15 yarn farmslot paths migrate --home /path/to/farm --rollback
```

Before changing anything, rollback checks that each original volume has room for what it copies back, and refuses if one does not. Free space there and run `--rollback` again.

After a rename, pass the new home as `--home`; the journal names the original. Rollback restores original bytes and locations and removes `config/instance.json`. Repeating it is harmless. Keep the journal and its directory. Run history and learning files are never discarded.
