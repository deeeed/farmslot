import { createServer } from 'node:http';

/** The commits of a review case, answered here so its launch never reads GitHub. */
const github = createServer(({ url, headers }, response) => {
  const commit = /\/git\/commits\/([0-9a-f]{40})$/.exec(url)?.[1];
  const base = /\/compare\/([0-9a-f]{40})\.\.\.[0-9a-f]{40}$/.exec(url)?.[1];
  const diff =
    'diff --git a/cart.ts b/cart.ts\n--- a/cart.ts\n+++ b/cart.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const pull = {
    number: 77,
    title: 'fix: cart total',
    merged: true,
    merged_at: '2026-01-01T00:00:00Z',
    merge_commit_sha: 'b'.repeat(40),
    base: { ref: 'main', sha: 'a'.repeat(40) },
    head: { ref: 'fix/cart', sha: 'b'.repeat(40) },
  };
  const files = [{ filename: 'cart.ts', status: 'modified', additions: 1, deletions: 1 }];
  const body = commit
    ? { sha: commit, tree: { sha: commit }, parents: [{ sha: 'a'.repeat(40) }] }
    : base
      ? { merge_base_commit: { sha: base } }
      : { '/repos/example/shop/pulls/77': pull, '/repos/example/shop/pulls/77/files': files }[
          url.split('?')[0]
        ];
  if (base && headers.accept?.includes('diff')) return response.end(diff);
  response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body ?? { message: 'Not Found' }));
});

/** Listens on a free local port for as long as the proof runs, and returns its address. */
export async function startGithubStub() {
  await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));
  github.unref();
  return `http://127.0.0.1:${github.address().port}`;
}
