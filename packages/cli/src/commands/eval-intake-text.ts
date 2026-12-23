// eval-intake-text.ts — ticket text rendering, link scrubbing and the anti-steering gate. No I/O.

export type RemovedTokenKind = 'jira-url' | 'jira-key' | 'github-url' | 'github-ref' | 'commit-sha';

export interface RemovedToken {
  kind: RemovedTokenKind;
  value: string;
  count: number;
}

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
  content?: AdfNode[];
}

const INLINE_PARENTS = new Set(['paragraph', 'heading', 'codeBlock', 'taskItem', 'decisionItem']);

function adfInline(node: AdfNode): string | undefined {
  const { attrs = {} } = node;
  if (node.type === 'text') {
    const text = node.text ?? '';
    const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
    if (node.marks?.some((mark) => mark.type === 'code')) return `\`${text}\``;
    return typeof href === 'string' && href !== text ? `[${text}](${href})` : text;
  }
  if (node.type === 'hardBreak') return '\n';
  if (['inlineCard', 'blockCard', 'embedCard'].includes(node.type ?? ''))
    return typeof attrs.url === 'string' ? attrs.url : '';
  if (['mention', 'emoji', 'status', 'date'].includes(node.type ?? ''))
    return String(attrs.text ?? attrs.shortName ?? attrs.timestamp ?? '');
  return undefined;
}

function adfText(node: AdfNode): string {
  const inline = adfInline(node);
  if (inline !== undefined) return inline;
  const children = (node.content ?? []).map(adfText);
  if (node.type === 'heading')
    return `${'#'.repeat(Number(node.attrs?.level) || 1)} ${children.join('')}`;
  if (node.type === 'codeBlock') return `\`\`\`\n${children.join('')}\n\`\`\``;
  if (INLINE_PARENTS.has(node.type ?? '')) return children.join('');
  if (node.type === 'listItem') return `- ${children.join('\n').replace(/\n/g, '\n  ')}`;
  if (node.type === 'tableRow') return children.join(' | ');
  if (['bulletList', 'orderedList', 'table', 'taskList'].includes(node.type ?? ''))
    return children.join('\n');
  return children.join('\n\n');
}

/** Jira REST v3 returns Atlassian documents; v2 and changelog values are plain text. */
export function jiraText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.replace(/\r\n/g, '\n').trim();
  return adfText(value as AdfNode).trim();
}

const URL_TAIL = String.raw`[^\s<>"'|\])}]*`;
/** Also without a scheme: a page resolves `//host/path` to its own. */
const LINK = String.raw`(?:\b[a-z][a-z0-9+.-]*:)?\/\/${URL_TAIL}`;
const MARKDOWN_LINK =
  /\[([^\]|\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\)))?\s*\)/g;
const GITHUB_HOST = String.raw`(?:[\w-]+\.)*(?:github\.com|githubusercontent\.com|github\.dev)`;
const JIRA_HOST = String.raw`(?:[\w-]+\.)*(?:atlassian\.(?:net|com)|jira\.com)`;
const BARE = String.raw`(?<![\w.-])(?:[\w.-]+@)?`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * A token as a browser or Markdown reads it: `github。com`, `github&#46;com` and `github\.com` are
 * all github.com, and a typographic hyphen still names the ticket.
 */
function canonical(token: string): string {
  return token
    .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));?/gi, (match, hex?: string, decimal?: string) => {
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(
      /&(period|sol|colon|num|hyphen|dash);/gi,
      (_match, name: string) => ENTITIES[name.toLowerCase()]!,
    )
    .normalize('NFKC')
    .replace(/[\u3002\uFF61]/g, '.')
    .replace(/\p{Pd}/gu, '-')
    .replace(/\p{Cf}/gu, '')
    .replace(/\\(?=[^\w\s])/g, '');
}
const ENTITIES: Record<string, string> = {
  period: '.',
  sol: '/',
  colon: ':',
  num: '#',
  hyphen: '-',
  dash: '-',
};

/** A redirect or tracking link carries its target percent-encoded, sometimes twice. */
function decoded(url: string): string {
  let current = url;
  for (let pass = 0; pass < 3; pass++) {
    const next = current.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) =>
      Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'),
    );
    if (next === current) break;
    current = next;
  }
  return current;
}

export interface ScrubTarget {
  /** The ticket's key; every key of the same Jira project is removed, as links name siblings. */
  key: string;
  /** The Jira site's host, when it is not an Atlassian one. */
  jiraHost?: string;
}

/**
 * Remove Jira keys and URLs, every GitHub URL, and PR and commit references. A labelled link
 * keeps its label. Other URLs stay: they are part of the problem, not a way to its answer.
 */
export function scrubTicketText(
  source: string,
  target: ScrubTarget,
): { text: string; removed: RemovedToken[] } {
  const counts = new Map<string, RemovedToken>();
  const record = (kind: RemovedTokenKind, value: string) => {
    const id = `${kind}\0${value}`;
    const known = counts.get(id);
    if (known) known.count++;
    else counts.set(id, { kind, value, count: 1 });
  };
  const project = escapeRegExp(target.key.replace(/-\d+$/, ''));
  const jiraKey = String.raw`(?<![a-z0-9])${project}-\d+(?!\d)`;
  const jiraHost = target.jiraHost
    ? `(?:${JIRA_HOST}|${escapeRegExp(target.jiraHost)})`
    : JIRA_HOST;
  const github = new RegExp(`(?<![\\w.-])${GITHUB_HOST}(?![\\w.-]*\\w)`, 'i');
  const jira = new RegExp(
    `(?<![\\w.-])${jiraHost}(?![\\w.-]*\\w)|/browse/[a-z][a-z0-9_]*-\\d+|${jiraKey}`,
    'i',
  );
  const named = (value: string) => github.test(value) || jira.test(value);
  const urlKind = (url: string): RemovedTokenKind | undefined => {
    // The parsed host is where the link goes, however its host was written.
    const absolute = url.startsWith('//') ? `https:${url}` : url;
    const host = URL.canParse(absolute) ? new URL(absolute).hostname : '';
    const plain = `${host} ${canonical(decoded(url))}`;
    return github.test(plain) ? 'github-url' : jira.test(plain) ? 'jira-url' : undefined;
  };
  const rules: Array<[RemovedTokenKind, string]> = [
    ['github-url', `${BARE}${GITHUB_HOST}(?:[/:]${URL_TAIL})?(?![\\w-])`],
    ['jira-url', `${BARE}${jiraHost}(?:[/:]${URL_TAIL})?(?![\\w-])`],
    ['github-ref', String.raw`(?<![\w/.-])[\w.-]+\/[\w.-]+#\d+\b`],
    [
      'github-ref',
      String.raw`\b(?:PRs?|pull[ \t]+requests?)[ \t]*:?[ \t]*#?\d+\b(?:[ \t]*(?:,|&|and)[ \t]*#\d+\b)*`,
    ],
    ['github-ref', String.raw`\bpull[ \t]*(?:\/|#)[ \t]*\d+\b`],
    ['commit-sha', String.raw`\bcommits?[ \t]+(?=[a-f]*\d)[0-9a-f]{7,40}\b|\b[0-9a-f]{40}\b`],
    ['jira-key', jiraKey],
  ];
  const drop = (
    text: string,
    pattern: string,
    kindOf: (value: string) => RemovedTokenKind | undefined,
  ) =>
    text.replace(
      new RegExp(`[ \\t]?(?:\\([ \\t]*(${pattern})[ \\t]*\\)|<(${pattern})>|(${pattern}))`, 'gi'),
      (match: string, inParens?: string, inAngles?: string, plain?: string) => {
        const value = inParens ?? inAngles ?? plain ?? '';
        const kind = kindOf(value);
        if (!kind) return match;
        record(kind, value);
        return '';
      },
    );
  const label = (match: string, text: string, url: string) => {
    const kind = urlKind(url);
    if (!kind) return match;
    record(kind, url);
    return text;
  };
  // Invisible characters can split a link so that no pattern sees it.
  let text = source.replace(/[\u00AD\u200B\u2060\uFEFF]/g, '');
  // Removing one token can join its neighbours into another, so scrub until nothing is left.
  for (let previous = ''; previous !== text; ) {
    previous = text;
    text = text.replace(MARKDOWN_LINK, label);
    text = text.replace(/\[([^\]|\n]*)\|([^\]\s]+)\]/g, label);
    text = drop(text, LINK, urlKind);
    // What is still disguised is written out so the rules below see it; other text keeps its bytes.
    text = text.replace(/\S+/g, (token) => {
      const plain = canonical(decoded(token));
      return !named(token) && named(plain) ? plain : token;
    });
    for (const [kind, pattern] of rules) text = drop(text, pattern, () => kind);
  }
  return { text: text.replace(/[ \t]+$/gm, '').trim(), removed: [...counts.values()] };
}

export interface AntiSteeringCheck {
  status: 'not-applicable' | 'passed' | 'rejected';
  /** File paths, file names, globs and URLs the original text does not contain. */
  introducedPaths: string[];
  /** Code identifiers the original text does not contain. */
  introducedSymbols: string[];
}

const FILE_NAME =
  /\.(?:[cm]?[jt]sx?|json|mdx?|feature|swift|kts?|java|mm?|h|rb|py|sh|ya?ml|s?css|html|sol|snap|gradle|xml|toml|lock|go|rs)$/i;
/** Files known by their whole name, and dotfiles such as `.gitignore`. */
const NAMED_FILE =
  /^(?:(?:Docker|Container|Make|GNUmake|Pod|Gem|Fast|App|Proc|Jenkins|Rake|Brew|Vagrant|Just|Tilt|Cart)file(?:\.[\w.-]+)?|CODEOWNERS|\.[a-z][\w.-]*)$/;
const PROSE_SLASHES = new Set(['and/or', 'n/a', 'w/o']);
const WORD = /[A-Za-z_$][\w$]*/g;

const matches = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map((match) => match[1] ?? match[0]);

function pathTokens(text: string): string[] {
  return matches(text, /[@\w~.*\\/[\]-]+/g)
    .map((token) => token.replace(/\\/g, '/').replace(/^[[\]]+|[[\].]+$/g, ''))
    .filter(
      (token) =>
        FILE_NAME.test(token) ||
        NAMED_FILE.test(token) ||
        (/[A-Za-z]/.test(token) &&
          /[^/]\/+[^/]|^\.{0,2}\/\w/.test(token) &&
          !PROSE_SLASHES.has(token.toLowerCase())),
    );
}

function codeWords(text: string): string[] {
  const shaped = matches(text, WORD).filter((word) =>
    /[a-z][A-Z]|[A-Z]{2,}[a-z]{2,}|[^_]_+[^_]|^[_$]./.test(word),
  );
  // Whatever an author marks up as code is code, even one lowercase word.
  const marked = [
    ...matches(text, /```([\s\S]*?)```/g),
    ...matches(text, /`([^`\n]+)`/g),
    ...matches(text, /\{\{(.+?)\}\}/g),
    ...matches(text, /\{code[^}]*\}([\s\S]*?)\{code\}/g),
  ].flatMap((code) => matches(code, WORD));
  const called = [
    ...matches(text, /([A-Za-z_$][\w$]*)\((?!e?s\))/g),
    // With a space before it only an empty list is a call; `price (late)` is an aside.
    ...matches(text, /([A-Za-z_$][\w$]*)\s+\(\s*\)/g),
  ];
  const tags = matches(text, /<\/?([A-Za-z][\w$]*)/g);
  return [...shaped, ...marked, ...called, ...tags];
}

/** `cache["invalidate"]` names the same member as `cache.invalidate`. */
const BRACKET_MEMBER = /(?<=[\w$)\]])(?:\?\.)?\[\s*(["'`])([\w$-]+)\1\s*\]/g;

const memberTokens = (source: string) => {
  const text = source.replace(BRACKET_MEMBER, '.$2');
  // After a call or an index there is no name to join the member to.
  const loose = [...source.matchAll(BRACKET_MEMBER)]
    .filter(({ index }) => /[)\]]/.test(source[index - 1] ?? ''))
    .map((match) => `[${match[2]}]`);
  return [
    ...loose,
    ...matches(text, /[A-Za-z_$][\w$]*(?:(?:\??\.|::|->|#)[A-Za-z_$][\w$]*)+/g).filter(
      (token) => !/^(?:e\.g|i\.e|a\.k\.a)$/i.test(token) && !FILE_NAME.test(token),
    ),
  ];
};

/**
 * A rewrite may only drop or rephrase. A path or identifier that the pre-PR ticket never named
 * would point the worker at the answer. Plain English words are not judged.
 */
export function checkAntiSteering(original: string, candidate: string): AntiSteeringCheck {
  const originalPaths = pathTokens(original);
  const knownPaths = new Set(originalPaths);
  const knownWords = new Set(matches(original, WORD));
  const knownMembers = new Set(memberTokens(original));
  const introducedPaths = pathTokens(candidate).filter(
    (token) =>
      !knownPaths.has(token) && !originalPaths.some((known) => known.endsWith(`/${token}`)),
  );
  const introducedSymbols = [
    ...codeWords(candidate).filter((word) => !knownWords.has(word)),
    ...memberTokens(candidate).filter((token) => !knownMembers.has(token)),
  ];
  return {
    status: introducedPaths.length || introducedSymbols.length ? 'rejected' : 'passed',
    introducedPaths: [...new Set(introducedPaths)],
    introducedSymbols: [...new Set(introducedSymbols)],
  };
}

/** A one-hunk unified diff with every line, so a reviewer sees each change in its place. */
export function textDiff(before: string, after: string): string {
  if (before === after) return '';
  const a = before.split('\n');
  const b = after.split('\n');
  // common[i][j]: longest common subsequence of a[i..] and b[j..].
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i]![j] =
        a[i] === b[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const lines = ['--- original', '+++ cleaned', `@@ -1,${a.length} +1,${b.length} @@`];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(` ${a[i++]}`);
      j++;
    } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!))
      lines.push(`-${a[i++]}`);
    else lines.push(`+${b[j++]}`);
  }
  return lines.join('\n');
}
