// Reads and escapes the launchd property lists this CLI and scripts/deploy-node.sh write.

export const xml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const unxml = (value: string): string =>
  value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');

/** A `<key>key</key><string>…</string>` value of a launchd plist (the gateway's or deploy-node's). */
export function plistString(text: string, key: string): string | undefined {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text);
  return match ? unxml(match[1]) : undefined;
}

/**
 * The job's EnvironmentVariables; launchd accepts only string values there. Throws rather than skip
 * an entry it cannot read, because an install replaces the plist with what this returns.
 */
export function plistEnvironment(text: string): Record<string, string> {
  const live = text.replace(/<!--[\s\S]*?-->/g, '');
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(live)?.[1];
  const entries = [...(dict ?? '').matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)];
  if (dict === undefined || entries.length !== (dict.match(/<key\b/g) ?? []).length)
    throw new Error(
      'cannot read every EnvironmentVariables entry of the installed plist; rewrite it with plutil -convert xml1, make each value a <string>, then install again',
    );
  return Object.fromEntries(entries.map(([, key, value]) => [unxml(key), unxml(value)]));
}

/**
 * PATH for an install that replaces `installed`: the job's own node directory first, then the
 * installed entries in their order, so one an operator put ahead of a default stays ahead, then
 * the defaults not named yet. `own` is the PATH a fresh install writes, node directory first.
 */
export function carriedPath(installed: string | null, own: string): string {
  if (installed === null) return own;
  const [nodeDir, ...defaults] = own.split(':');
  const kept = (plistEnvironment(installed).PATH ?? '').split(':');
  return [...new Set([nodeDir, ...kept, ...defaults])].filter(Boolean).join(':');
}

/**
 * Environment of the installed gateway plist that the install command does not set itself (`own`),
 * such as values an operator added by hand. TLS values belong to the command, so a removed
 * certificate also leaves the plist.
 */
export function carriedEnvironment(
  installed: string | null,
  own: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(installed === null ? {} : plistEnvironment(installed)).filter(
      ([key]) => !(key in own) && !key.startsWith('FARMSLOT_GATEWAY_TLS_'),
    ),
  );
}
