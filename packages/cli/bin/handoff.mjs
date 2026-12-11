#!/usr/bin/env node
// The handoff CLI this CLI ships, for provider closeout hooks that spawn HANDOFF_BIN. The
// launcher sees this file's name and loads handoff's entry with the CLI's own runtime (TSX or
// the snapshot's prebuilt sources): the node CLI install builds no handoff dist/.
await import('./farmslot.mjs');
