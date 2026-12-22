# Settings scopes

Every setting or saved view choice has exactly one of three owners. Pick the scope before adding a
storage key.

| Scope                           | Owner                          | Where it is kept                                                     | Examples                                                                                                                                                            |
| ------------------------------- | ------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Per user, synced**            | One exact principal generation | Gateway, one file per identity; each device holds an offline copy    | Composer delivery and shortcut, account-profile visibility, last machine and recent launch folders, pinned slots, runs and sessions, Co-Pilot placement, Quick Asks |
| **Per session, on the gateway** | One native session             | The session's own record on the gateway                              | Session name, approval mode, links                                                                                                                                  |
| **Per window or device**        | One browser or one phone       | `localStorage`, `AsyncStorage` or the URL; never sent to the gateway | Sidebar width, split-view layout, density, filters, notification permission, feature flags, gateway profiles                                                        |

Farm configuration, approval policy and safety policy are not personal settings. They belong to the
gateway configuration and its admin methods.

## Choosing a scope

1. Does it describe one conversation? Keep it on the session.
2. Would the same person expect it on their other devices? Sync it per user.
3. Otherwise it depends on a screen, a window or the device: keep it local.

## Per-user records

| Record      | Methods                                            | Event                        | Shape                                                            |
| ----------- | -------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------- |
| Preferences | `operator.prefs.get`, `operator.prefs.set`         | `operator.prefs.updated`     | Closed list of keys in `packages/protocol/src/operator-prefs.ts` |
| Pins        | `operator.pins.get`, `operator.pins.set`           | `operator.pins.updated`      | Ordered entries in `packages/protocol/src/operator-lists.ts`     |
| Quick Asks  | `operator.quickAsks.get`, `operator.quickAsks.set` | `operator.quickAsks.updated` | Ordered entries in `packages/protocol/src/operator-lists.ts`     |

- **The caller is the only subject.** No method takes an identity, so an administrator cannot read or
  change another person's record. Events reach only sockets of that exact principal id and generation.
  A reissued id starts empty.
- **Lists are changed per entry.** A client sends the entries it added, removed or moved since the last
  gateway record. Two devices editing at once, or one editing offline, keep each other's entries. When
  both change the same entry, the last write wins.
- **Older device copies are handed over once**, with `onlyIfUnset`, so they add what the gateway lacks
  and never replace a saved entry. The old copy names no owner, so the first identity to sign in on each
  gateway address takes it over, and later ones on that address do not see it. It stays on the device. A
  device that connects for the first time, or through a new address, can therefore bring back a pin
  removed elsewhere.
- **Pins name their target, not the device.** Anything that depends on a browser's gateway URL or role is
  added when the list is read.
- **The device copy is the offline fallback.** Clients render it first and never wait for the gateway.
  Companion hides it, and refuses edits, while no identity is known.

`farmslot pins` lists the pins of the identity the CLI signs in as.
