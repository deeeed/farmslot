const missingBundles = new Set<string>();

/** One line for every debrief whose evidence left the store, however many a restart finds. */
export function reportMissingDebriefBundle(runId: string): void {
  if (!missingBundles.size)
    setTimeout(() => {
      const runs = [...missingBundles].map((id) => id.slice(0, 8)).join(', ');
      console.log(
        `[debrief] skipped ${missingBundles.size} whose retained bundle is no longer stored: ${runs}`,
      );
      missingBundles.clear();
    }, 1_000).unref();
  missingBundles.add(runId);
}
