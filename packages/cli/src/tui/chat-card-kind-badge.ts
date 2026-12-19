import type { NativeInteractiveCard } from '@farmslot/protocol';

import { ansi } from './chat-pi-tui-components.js';

export function cardKindBadge(card: NativeInteractiveCard): string {
  switch (card.kind) {
    case 'choice':
      return ansi.boldCyan('[CHOICE]');
    case 'confirm':
      return card.severity === 'destructive'
        ? ansi.boldRed('[CONFIRM · DESTRUCTIVE]')
        : card.severity === 'warning'
          ? ansi.boldYellow('[CONFIRM · WARNING]')
          : ansi.boldCyan('[CONFIRM]');
    case 'dispatch':
      return ansi.boldMagenta('[DISPATCH]');
    case 'review-gate':
      return ansi.boldYellow('[REVIEW-GATE]');
    case 'diff':
      return ansi.boldCyan('[DIFF]');
    case 'visual':
      return ansi.boldMagenta('[VISUAL]');
    case 'media':
      return ansi.boldCyan('[MEDIA]');
    case 'navigate':
      return ansi.boldCyan('[NAVIGATE]');
    case 'client-setting':
      return ansi.boldCyan('[SETTING]');
  }
}
