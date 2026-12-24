import { html } from 'lit';

import type { PRKey } from './pr-board-url-state.js';

/** The selected PR on GitHub, and what Intelligence can say about it. */
export function renderPRDetailLinks(key: PRKey) {
  return html`<p class="pr-count">
    <a
      href=${`https://${key.host ?? 'github.com'}/${key.repo}/pull/${key.pr}`}
      target="_blank"
      rel="noopener noreferrer"
      >${key.repo}#${key.pr}</a
    >
    <a
      href=${`#intelligence?tab=assessments&suggestion=static-review-checklist&host=${encodeURIComponent(key.host ?? 'github.com')}&repo=${encodeURIComponent(key.repo)}&pr=${key.pr}`}
      >Assess checklist</a
    >
    <a
      href=${`#intelligence?tab=assessments&suggestion=review-routing&host=${encodeURIComponent(key.host ?? 'github.com')}&repo=${encodeURIComponent(key.repo)}&pr=${key.pr}`}
      >Suggest validation depth</a
    >
  </p>`;
}
