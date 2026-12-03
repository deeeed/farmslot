import { css, html, nothing } from 'lit';

import { harnessCapabilityChips, type HarnessProfile } from '@farmslot/protocol';

export const harnessCapabilityStripStyles = css`
  .harness-capability-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 2px;
  }
  .harness-profile-id {
    font-size: 10px;
    line-height: 1.4;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid rgba(148, 163, 184, 0.28);
    background: rgba(148, 163, 184, 0.1);
    color: #cbd5e1;
    font-weight: 600;
  }
  .harness-cap-chip {
    font-size: 10px;
    line-height: 1.4;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid transparent;
  }
  .harness-cap-chip.supported {
    border-color: rgba(74, 222, 128, 0.24);
    background: rgba(74, 222, 128, 0.08);
    color: #86efac;
  }
  .harness-cap-chip.unsupported {
    border-color: rgba(148, 163, 184, 0.18);
    background: rgba(148, 163, 184, 0.06);
    color: #8c95a6;
  }
`;

export function renderHarnessCapabilityStrip(profile: HarnessProfile | undefined) {
  if (!profile) return nothing;
  const chips = harnessCapabilityChips(profile);
  const title = profile.extensionVersion
    ? `${profile.label} · ext ${profile.extensionVersion}`
    : profile.label;
  return html`
    <div
      class="harness-capability-strip"
      role="region"
      aria-label=${`Harness capabilities for ${profile.label}`}
      data-testid="dispatch-harness-capabilities"
      data-harness-profile-id=${profile.id}
    >
      <span class="harness-profile-id" data-testid="dispatch-harness-profile" title=${title}
        >${profile.id}${profile.extensionVersion ? ` · v${profile.extensionVersion}` : ''}</span
      >
      ${chips.map(
        (chip) =>
          html`<span
            class="harness-cap-chip ${chip.supported ? 'supported' : 'unsupported'}"
            data-capability=${chip.key}
            data-supported=${String(chip.supported)}
            >${chip.label}</span
          >`,
      )}
    </div>
  `;
}
