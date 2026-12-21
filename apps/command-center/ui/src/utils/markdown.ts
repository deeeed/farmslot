import DOMPurify from 'dompurify';
import { Marked, marked, Renderer, type Token, type TokensList } from 'marked';

import {
  type ChatSessionMentionIndex,
  type ChatSessionRef,
  dropTextLinkParts,
  dropViewHash,
  extractDropKeyFromUrl,
  resolveChatSessionMention,
} from '@farmslot/protocol';
import { viewRouteFromLink } from '@farmslot/protocol/surfaces/view-links';
import { needsChatPathResolution } from '@farmslot/protocol/t3-links';

import { type FilePathPosition, formatFilePathPosition } from './t3/fileLinks.js';
import {
  inlineCodeFilePathCandidate,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
} from './t3/markdownLinks.js';
import { fileBasename } from './t3/path.js';
import { highlightedCodeHtml, highlightGeneration } from './code-highlight.js';

marked.setOptions({ breaks: true, gfm: true });

export function renderMarkdown(md: string): string {
  const raw = marked.parse(md, { async: false }) as string;
  return DOMPurify.sanitize(raw);
}

const escapeText = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// An image anywhere inside a link (a badge, or one wrapped in emphasis) is that link's text.
// `fallback` is the link's URL when nothing else in it would show, else empty.
const markLinkedImages = (tokens: Token[] | undefined, fallback: string) => {
  for (const child of tokens ?? []) {
    if (child.type === 'image') Object.assign(child, { inLink: fallback });
    else if (child.type === 'codespan') Object.assign(child, { inLink: true });
    else if ('tokens' in child) markLinkedImages(child.tokens, fallback);
  }
};

// A chat link opens beside Command Center instead of replacing the conversation.
const NEW_TAB = 'target="_blank" rel="noopener noreferrer"';

const showsText = (tokens: Token[] | undefined): boolean =>
  (tokens ?? []).some((child) =>
    child.type === 'image'
      ? Boolean(child.text.trim())
      : 'tokens' in child && child.tokens
        ? showsText(child.tokens)
        : 'text' in child && Boolean(String(child.text).trim()),
  );

// A chat message is text: a tag written in it is shown, never rendered, and keeps its lines.
// An image is a link: model output must not make the page fetch a URL it chose. An image
// inside a link is that link's text, or the link's URL when it has no alt text, so the link
// stays visible. marked has already escaped an image's alt text.
/** Options for chat markdown: `fileLinks` turns file paths into workspace file chips. */
export interface ChatMarkdownOptions {
  fileLinks?: boolean;
  /**
   * Files that relative paths resolved to on the session's node, by path as written. When given,
   * a relative path missing here is plain text; absolute, `~/` and `..` paths link as written.
   */
  pathTargets?: ReadonlyMap<string, string>;
  /** Sessions a single-token inline code span may name, linking it to that session. */
  sessionMentions?: ChatSessionMentionIndex;
  /** The conversation's own session, which a mention never links to. */
  currentSession?: ChatSessionRef;
}

// The options of the message being parsed; parsing is synchronous, so one message at a time.
let parsingPathTargets: ReadonlyMap<string, string> | undefined;
let parsingMentions: Pick<ChatMarkdownOptions, 'sessionMentions' | 'currentSession'> = {};

function linkedFile(target: FilePathPosition | null): FilePathPosition | null {
  if (!target || !parsingPathTargets || !needsChatPathResolution(target.path)) return target;
  const resolved = parsingPathTargets.get(target.path);
  return resolved ? { ...target, path: resolved } : null;
}

function withParseOptions<T>(options: ChatMarkdownOptions, parse: () => T): T {
  parsingPathTargets = options.pathTargets;
  parsingMentions = options;
  try {
    return parse();
  } finally {
    parsingPathTargets = undefined;
    parsingMentions = {};
  }
}

/** A cache key part for `pathTargets`: rendered links change when a path resolves. */
export const chatPathTargetsKey = (targets: ReadonlyMap<string, string> | undefined) =>
  targets ? `:${JSON.stringify([...targets])}` : '';

/** A cache key part for session mentions: inline code links change with the session list. */
export const chatSessionMentionsKey = ({ sessionMentions, currentSession }: ChatMarkdownOptions) =>
  sessionMentions?.key
    ? `:s${sessionMentions.key}/${currentSession?.executionNodeId ?? ''}/${currentSession?.id ?? ''}`
    : '';

/** A cache key for everything in `options` that changes how a message renders. */
export const chatMarkdownKey = (options: ChatMarkdownOptions) =>
  `${options.fileLinks ? `f${chatPathTargetsKey(options.pathTargets)}` : ''}${chatSessionMentionsKey(options)}`;

function sessionMention(code: string) {
  const { sessionMentions, currentSession } = parsingMentions;
  return sessionMentions && resolveChatSessionMention(code, sessionMentions, currentSession);
}

/**
 * A chip naming a workspace file, as T3 Code shows one: the basename and line, the full target in
 * its title. The chat view that shows it handles the click (`data-file-path`); elsewhere it is an
 * inert link.
 */
function fileChip(target: FilePathPosition, label: string): string {
  const position = `${target.line ? ` data-file-line="${target.line}"` : ''}${
    target.column ? ` data-file-column="${target.column}"` : ''
  }`;
  return `<a href="#" class="cm-file" data-file-path="${escapeText(target.path)}"${position} title="${escapeText(
    formatFilePathPosition(target),
  )}">${label}</a>`;
}

function fileChipLabel(target: FilePathPosition): string {
  return escapeText(
    [fileBasename(target.path), target.line ? `L${target.line}` : undefined]
      .filter(Boolean)
      .join(' · '),
  );
}

/**
 * A fenced code block in T3 Code's frame: the language, a wrap toggle and a copy button above
 * the highlighted code. Until the language's highlighter has loaded, the code shows as plain text.
 */
function codeBlock(text: string, fence: string | undefined): string {
  const language = fence?.trim().split(/\s+/)[0] ?? '';
  const body =
    highlightedCodeHtml(text, language || 'text') ?? `<pre><code>${escapeText(text)}</code></pre>`;
  return `<div class="cm-code" data-wrap="true"><div class="cm-code-head"><span class="cm-code-lang">${escapeText(
    language || 'text',
  )}</span><span class="cm-code-actions" role="toolbar" aria-label="Code block actions"><button type="button" data-code-action="wrap" aria-pressed="true" title="Wrap lines">Wrap</button><button type="button" data-code-action="copy" title="Copy code">Copy</button></span></div>${body}</div>`;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Whether a fenced block's closing line has arrived: the same character as its opening fence, at
 * least as many of them, and nothing else. Until then the block is still streaming.
 */
function fenceClosed(raw: string): boolean {
  const lines = raw.replace(/\n+$/, '').split('\n');
  const opener = FENCE.exec(lines[0])?.[1];
  const last = lines.length > 1 ? lines[lines.length - 1] : '';
  // Spaces only after the closer: marked keeps a line ending in a tab inside the code.
  const closer = /^ {0,3}(`{3,}|~{3,}) *$/.exec(last)?.[1];
  return Boolean(opener && closer && closer[0] === opener[0] && closer.length >= opener.length);
}

/**
 * A fenced `mermaid` block: its source, escaped, inside the element that draws it once mounted
 * (`components/chat/mermaid-diagram.ts`). An unclosed fence is still streaming, so it waits.
 */
function mermaidBlock(text: string, raw: string): string {
  const complete = fenceClosed(raw);
  return `<cm-mermaid-diagram data-complete="${complete}"><pre><code>${escapeText(text)}</code></pre></cm-mermaid-diagram>`;
}

export function chatDropHash(href: string, gatewayUrl: string | null = null) {
  const key = extractDropKeyFromUrl(href, gatewayUrl);
  return key ? dropViewHash(key) : undefined;
}

/** The in-app hash a Farmslot view link (`farmslot://view/#…`, drops included) opens. */
export function chatViewHash(href: string, gatewayUrl: string | null = null): string | undefined {
  return chatDropHash(href, gatewayUrl) ?? viewRouteFromLink(href) ?? undefined;
}

const VIEW_LINK = 'farmslot://view/#';

/**
 * The Farmslot view link `text` starts with, up to a space, bracket or angle bracket and without
 * the sentence punctuation after it, when it names a valid view.
 */
function bareViewLink(text: string): { raw: string; hash: string } | undefined {
  if (!text.startsWith(VIEW_LINK)) return undefined;
  const [first] = dropTextLinkParts(/^[^\s<>()]*/.exec(text)?.[0] ?? '');
  const hash = first?.href === first?.text && first?.href ? chatViewHash(first.href) : undefined;
  return first && hash ? { raw: first.text, hash } : undefined;
}

function createChatMarked({ fileLinks = false }: ChatMarkdownOptions): Marked {
  const parser = new Marked({
    breaks: true,
    gfm: true,
    walkTokens: (token) => {
      if (token.type === 'link')
        markLinkedImages(token.tokens, showsText(token.tokens) ? '' : token.href);
    },
    renderer: {
      link(token) {
        // marked escapes an autolink's (`<farmslot://…>`) address; its source is the one written.
        const autolink = /^<farmslot[a-z-]*:[^>]*>$/i.test(token.raw);
        const view = chatViewHash(autolink ? token.raw.slice(1, -1) : token.href);
        if (view)
          return `<a href="${escapeText(view)}">${this.parser.parseInline(token.tokens)}</a>`;
        // A Farmslot address naming no valid view has nowhere to go: its text stays, unlinked.
        if (/^farmslot[a-z-]*:/i.test(token.href)) return this.parser.parseInline(token.tokens);
        const parsed = fileLinks ? parseMarkdownFileLink(token.href) : null;
        const target = linkedFile(parsed);
        if (parsed && !target) return this.parser.parseInline(token.tokens);
        if (target) {
          const label = isMarkdownFileLinkLabel(token.text, token.href)
            ? fileChipLabel(target)
            : this.parser.parseInline(token.tokens);
          return fileChip(target, label);
        }
        return Renderer.prototype.link.call(this, token).replace(/^<a /, `<a ${NEW_TAB} `);
      },
      codespan(token) {
        // marked has escaped `text`; the link is read from the source between the backticks.
        const code = token.raw.replace(/^`+|`+$/g, '').trim();
        const view =
          'inLink' in token || !code.startsWith(VIEW_LINK) || /\s/.test(code)
            ? undefined
            : chatViewHash(code);
        if (view) return `<a href="${escapeText(view)}"><code>${token.text}</code></a>`;
        const candidate = fileLinks ? inlineCodeFilePathCandidate(token.text) : null;
        const target = candidate === null ? null : linkedFile(parseMarkdownFileLink(candidate));
        if (target) return fileChip(target, `<code>${token.text}</code>`);
        // A unique session name or ID opens that session; real file chips keep priority.
        // `text` is the span's CommonMark content; any character marked escapes never links.
        const session = 'inLink' in token ? undefined : sessionMention(token.text);
        return session
          ? `<a href="${escapeText(session.hash)}"><code>${token.text}</code></a>`
          : `<code>${token.text}</code>`;
      },
      code: ({ text, lang, raw }) =>
        lang?.trim().split(/\s+/)[0] === 'mermaid'
          ? mermaidBlock(text, raw)
          : codeBlock(text, lang),
      html: ({ text, block }) =>
        block ? `<p>${escapeText(text.trimEnd()).replace(/\n/g, '<br>')}</p>` : escapeText(text),
      image: (token) =>
        'inLink' in token
          ? token.text.trim()
            ? token.text
            : escapeText(String(token.inLink))
          : `<a ${NEW_TAB} href="${escapeText(token.href)}">${token.text || escapeText(token.href)}</a>`,
    },
  });
  parser.use({
    extensions: [
      {
        name: 'farmslotView',
        level: 'inline',
        start: (src) => src.indexOf(VIEW_LINK),
        tokenizer(src) {
          if (this.lexer.state.inLink) return;
          const view = bareViewLink(src);
          if (view) return { type: 'farmslotView', raw: view.raw, href: view.hash };
        },
        renderer: (token) => `<a href="${escapeText(token.href)}">${escapeText(token.raw)}</a>`,
      },
    ],
  });
  return parser;
}

const chatMarked = createChatMarked({});
const fileLinkMarked = createChatMarked({ fileLinks: true });
const markedFor = (options: ChatMarkdownOptions) =>
  options.fileLinks ? fileLinkMarked : chatMarked;

/** Chat message markdown before sanitizing: lists, links, code and tables; raw HTML stays text. */
export function chatMarkdownHtml(md: string, options: ChatMarkdownOptions = {}): string {
  return withParseOptions(options, () => markedFor(options).parse(md, { async: false }) as string);
}

const sanitizeChat = (html: string) =>
  DOMPurify.sanitize(html, { ADD_ATTR: ['target'], ADD_TAGS: ['cm-mermaid-diagram'] });

/**
 * Rendered, sanitized top-level blocks by options, highlighter generation, link definitions, type
 * and source; least recent out.
 */
const chatBlocks = new Map<string, string>();
const CHAT_BLOCK_LIMIT = 500;

/**
 * Chat message markdown, sanitized. The message is still lexed whole on every call (cheap next to
 * rendering), so every block is split where a full parse splits it. Each finished top-level block
 * is then rendered and sanitized once: a streamed delta re-renders only the last block. A block
 * that can hold a reference link keys on the message's link definitions, so a definition arriving
 * later re-renders the links that use it. A highlighter that finishes loading starts a new
 * generation, so blocks rendered as plain code render again highlighted.
 */
export function renderChatMarkdown(md: string, options: ChatMarkdownOptions = {}): string {
  const chat = markedFor(options);
  const tokens: TokensList = chat.lexer(md);
  if (tokens.some((token) => token.type === 'text'))
    return sanitizeChat(chatMarkdownHtml(md, options));
  const links = Object.keys(tokens.links).length ? JSON.stringify(tokens.links) : '';
  const walk = chat.defaults.walkTokens;
  const scope = options.fileLinks ? `f${chatPathTargetsKey(options.pathTargets)}` : '';
  const mentions = chatSessionMentionsKey(options);
  const generation = highlightGeneration();
  let html = '';
  for (const [index, token] of tokens.entries()) {
    const tail = index === tokens.length - 1;
    // Only code (fenced, indented or nested in a list or quote) depends on the loaded highlighters.
    // Only inline code depends on the session list.
    let code = false;
    let codespan = false;
    chat.walkTokens([token], (child) => {
      code ||= child.type === 'code';
      codespan ||= child.type === 'codespan';
    });
    const key = `${scope}${codespan ? mentions : ''}${code ? generation : ''}\0${token.raw.includes('[') ? links : ''}\0${token.type}\0${token.raw}`;
    let block = tail ? undefined : chatBlocks.get(key);
    if (block === undefined) {
      if (walk) chat.walkTokens([token], walk);
      const rendered = withParseOptions(options, () => chat.parser([token]));
      block = rendered && sanitizeChat(rendered);
    } else chatBlocks.delete(key);
    if (!tail) putCapped(chatBlocks, key, block, CHAT_BLOCK_LIMIT);
    html += block;
  }
  return html;
}

export type MdFetchEntry<T> =
  | { status: 'loading' }
  | { status: 'ok'; data: T }
  | { status: 'err'; error?: string };

export function putCapped<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
