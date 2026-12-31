import { canonicalSourceRepo } from '../sources/validation.js';

/** A branch, tag or commit name safe to hand to Git. */
export function isPackRef(ref: string): boolean {
  return Boolean(ref) && !ref.startsWith('-') && !/[\s\x00-\x1f\x7f:?*[\\^~]|\.\./.test(ref);
}

/**
 * The pack URL somebody typed or a link named, with GitHub `owner/repo` written out, or undefined
 * when it is not an HTTPS or Git SSH repository without credentials. Callers never print a refused
 * value: it may hold a token.
 */
export function packUrlFromInput(input: string): string | undefined {
  const value = input.trim();
  const url = /^[A-Za-z0-9][\w-]*\/[\w.-]+$/.test(value) ? `https://github.com/${value}` : value;
  try {
    canonicalSourceRepo(url);
    return url;
  } catch {
    // It throws for one reason, and `new URL` would quote the value.
    return undefined;
  }
}

/** The prefilled import form for a pack. It opens the form; nothing is fetched until Review. */
export function importRoute(pack: string, ref?: string): string {
  return `#import?${new URLSearchParams({ pack, ...(ref ? { ref } : {}) })}`;
}

/** `farmslot://import?pack=<url>[&ref=<ref>]` as the form it opens. Anything else is refused. */
export function importRouteFromLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const query = /^farmslot:\/\/import\/?\?([^#\s\\]*)$/i.exec(value)?.[1];
  if (query === undefined) return null;
  const entries = [...new URLSearchParams(query)];
  const names = entries.map(([name]) => name).join();
  if (names !== 'pack' && names !== 'pack,ref' && names !== 'ref,pack') return null;
  const { pack = '', ref } = Object.fromEntries(entries);
  // A link spells its URL out: `owner/repo` is a shorthand for people typing.
  if (packUrlFromInput(pack) !== pack || (ref !== undefined && !isPackRef(ref))) return null;
  return importRoute(pack, ref);
}
