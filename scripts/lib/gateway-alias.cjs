// Classifies the stored gateway profiles (`farmslot --json gateway list` on stdin) against a
// gateway URL, the way the CLI routes an explicit URL: scheme, host, effective port, exact path
// and query, the active profile winning a tie.
//
//   node gateway-alias.cjs <gateway-url>
//
// Prints `exact\t<name>` for the profile storing that URL. Otherwise one line per logged-in
// profile on the same scheme, port, path and query under another host name (macpro.local vs a
// MagicDNS name): `alias\t<name>\t<host>\t<identity>\t<profile url>`, where identity is `same`
// when both hosts answer /health with one gateway process instance id, `different` when they
// answer with two, and `unknown` when either does not answer; `same` lines come first. Names and URLs only, never credentials. A port is never
// crossed, so a dev gateway URL never resolves to the prod one.
'use strict';

const defaultPort = (u) => u.port || (u.protocol === 'wss:' ? '443' : '80');
// Exact path and query, as the CLI matches them: `/` and `//` may be different proxy routes.
const place = (u) => `${u.protocol}${defaultPort(u)}${u.pathname}${u.search}`;
const exactKey = (u) => `${u.protocol}//${u.hostname}:${defaultPort(u)}${u.pathname}${u.search}`;

// The gateway's unauthenticated /health names its process instance (a random UUID per start).
async function instanceAt(u) {
  const health = new URL('/health', u);
  health.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  try {
    // A redirect would prove the identity of wherever it leads, not of this host.
    const response = await fetch(health, {
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const { instance } = await response.json();
    return typeof instance === 'string' && instance ? instance : undefined;
  } catch {
    // Unreachable, not a gateway, or a certificate this host does not trust: identity unknown.
    return undefined;
  }
}

async function classify(input, gatewayUrl) {
  let parsed;
  try {
    parsed = JSON.parse(input);
  } catch {
    return [];
  }
  const target = new URL(gatewayUrl);
  // The shell reads tab-separated lines and invokes the printed URL verbatim: a name or URL with
  // whitespace or control characters (which new URL() would silently strip) is never offered.
  const listed = ((parsed.data ?? parsed).gateways ?? [])
    .filter(
      (p) =>
        typeof p.name === 'string' &&
        typeof p.url === 'string' &&
        !/[\s\p{Cc}]/u.test(p.name + p.url) &&
        URL.canParse(p.url),
    )
    .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));
  const exact = listed.find((p) => exactKey(new URL(p.url)) === exactKey(target));
  if (exact) return [`exact\t${exact.name}`];
  // The CLI takes the first profile per exact URL (active first); a logged-out one shadows the rest.
  const seen = new Set();
  const aliases = listed.filter((p) => {
    const u = new URL(p.url);
    if (seen.has(exactKey(u))) return false;
    seen.add(exactKey(u));
    return p.loggedIn && u.hostname !== target.hostname && place(u) === place(target);
  });
  if (!aliases.length) return [];
  const [own, ...theirs] = await Promise.all(
    [target, ...aliases.map((p) => new URL(p.url))].map(instanceAt),
  );
  const rank = { same: 0, unknown: 1, different: 2 };
  return aliases
    .map((p, i) => ({
      p,
      identity:
        own === undefined || theirs[i] === undefined
          ? 'unknown'
          : own === theirs[i]
            ? 'same'
            : 'different',
    }))
    .sort((a, b) => rank[a.identity] - rank[b.identity])
    .map(
      ({ p, identity }) => `alias\t${p.name}\t${new URL(p.url).hostname}\t${identity}\t${p.url}`,
    );
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', async () => {
  for (const line of await classify(input, process.argv[2])) console.log(line);
});
