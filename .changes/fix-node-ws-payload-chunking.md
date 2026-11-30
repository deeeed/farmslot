---
'@farmslot/gateway': patch
---

Bound `node-support` bundle uploads (`NODE_SUPPORT_UPLOAD_CHUNK_BYTES = FILE_TRANSFER_CHUNK_MAX_BYTES`) and remote `slotWriteFiles` / `slotWriteFile` frames under `NODE_LINK_LIMITS.frameBytes` (1 MiB), splitting multi-file batches and transparently falling back to chunked `fs.writeChunk` for oversized files so nodes running persistent `node-link` never disconnect with `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH` (`Max payload size exceeded`).
