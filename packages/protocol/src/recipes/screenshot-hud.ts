/** What a screenshot shows, stamped on its artifact-manifest.json entry when the run ends. */
export interface RecipeScreenshotHud {
  /** Position in trace.json, 0-based; the same index a recording timeline marker carries. */
  traceIndex: number;
  /** 1-based position among the steps the run executed; the number in a generated filename. */
  stepIndex: number;
  stepTotal: number;
  nodeId: string;
  intent?: string;
  ok: boolean;
  durationMs: number;
  /** Criteria the step proves or the capture is bound to. */
  criteria?: string[];
  /** The size-bounded WebP copy of this screenshot. */
  previewPath?: string;
}
