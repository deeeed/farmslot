- Extend `NativeWorkspaceReadResult` with optional media metadata (`encoding`, `mimeType`, `mediaKind`, `sizeBytes`, `truncated`, `totalLines`) for raster image, SVG, audio, and video previews, and add `noSymlinks` to `NodeFsPathParams`.
- Enrich `NativeSessionSubagentMetric` with optional `model` and `description` extracted from `invoke_subagent` and `Agent`/`Task` calls, prefer explicit `role`/`Role`/`name` over `description` for subagent labels, and settle still-running subagents on `turn.completed` (including interrupted/failed turns).

