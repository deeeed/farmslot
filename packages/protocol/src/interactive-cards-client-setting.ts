import type {
  InteractiveCardEnvelope,
  InteractiveCardTarget,
  InteractiveClientSettingCard,
} from './interactive-cards.js';
import { isOperatorPrefChange } from './operator-prefs.js';

const MAX_REASON_CHARS = 400;

const CLIENT_SETTING_CARD_KEYS: ReadonlySet<string> = new Set([
  'version',
  'kind',
  'id',
  'title',
  'detail',
  'setting',
  'value',
  'reason',
  'openTarget',
]);

function parseReason(raw: unknown): string | null {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') return null;
  const reason = raw.trim();
  return reason.length <= MAX_REASON_CHARS ? reason : null;
}

/**
 * A proposed change to one personal preference. The closed `operator-prefs` list decides what a
 * card may propose, so gateway, approval and safety settings never validate. `openTarget` always
 * opens the proposed setting itself.
 */
export function parseClientSettingCardPayload(
  raw: Readonly<Record<string, unknown>>,
  { version, id, title, detail }: InteractiveCardEnvelope,
  openTarget: InteractiveCardTarget | undefined,
): InteractiveClientSettingCard | null {
  if (!Object.keys(raw).every((key) => CLIENT_SETTING_CARD_KEYS.has(key))) return null;
  const change = { setting: raw.setting, value: raw.value };
  if (!isOperatorPrefChange(change)) return null;
  if (openTarget && !(openTarget.view === 'settings' && openTarget.setting === change.setting))
    return null;
  const reason = parseReason(raw.reason);
  if (reason === null) return null;
  return {
    ...(version ? { version } : {}),
    kind: 'client-setting',
    ...(id ? { id } : {}),
    title,
    ...(detail ? { detail } : {}),
    ...change,
    ...(reason ? { reason } : {}),
    openTarget: { view: 'settings', setting: change.setting },
  };
}
