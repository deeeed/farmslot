import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';

/** Sidebar pinned cards and their child lanes, part of the shell stylesheet. */
export const pinnedSlotsCss = `
farm-app .fa-active-runs {
  margin: 2px 6px 8px;
  padding: 6px;
  border: 1px solid ${colors.bgCardHover};
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.12);
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1 0 auto;
}
farm-app .fa-active-runs-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  color: ${colors.textMuted};
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  padding: 0 2px;
}
farm-app .fa-active-runs-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
farm-app [data-pinned-workers-freshness] {
  padding: 0 5px;
  border-radius: 999px;
  background: ${colors.bgCardHover};
  color: ${colors.textMuted};
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0;
  text-transform: none;
}
farm-app .fa-active-runs-note {
  margin: 0;
  padding: 0 2px;
  color: ${colors.textMuted};
  font-size: 11px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
farm-app .fa-active-runs-note button {
  padding: 0;
  border: 0;
  background: none;
  color: ${colors.accent};
  font: inherit;
  cursor: pointer;
}
farm-app .fa-active-runs-note button:disabled {
  opacity: 0.5;
  cursor: default;
}
farm-app .fa-active-runs-empty {
  color: ${colors.textMuted};
  font-size: 11px;
  padding: 6px 2px 2px;
}
farm-app .fa-active-run-wrap {
  position: relative;
}
farm-app .fa-pinned-item[data-dragging] {
  opacity: 0.45;
}
farm-app .fa-pinned-item[data-drop='before'] {
  box-shadow: 0 -3px 0 -1px ${colors.accent};
}
farm-app .fa-pinned-item[data-drop='after'] {
  box-shadow: 0 3px 0 -1px ${colors.accent};
}
farm-app .fa-active-run {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 7px 7px 11px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: ${colors.bgCard};
  color: ${colors.textSecondary};
  text-decoration: none;
  min-width: 0;
}
farm-app .fa-active-run:hover {
  background: ${colors.bgCardHover};
  border-color: ${colors.accent}44;
}
farm-app .fa-active-run-unpin {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  border: 1px solid ${colors.bgCardHover};
  background: ${colors.bgSurface};
  color: ${colors.textMuted};
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
  opacity: 0;
}
farm-app .fa-active-run-wrap:hover .fa-active-run-unpin,
farm-app .fa-active-run-unpin:focus {
  opacity: 1;
}
farm-app .fa-active-run-unpin:hover {
  color: ${colors.statusFail};
  border-color: ${colors.statusFail}88;
}
farm-app .fa-active-run.active {
  ${selectedItemDeclarations}
}
farm-app .fa-active-run-top,
farm-app .fa-active-run-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
farm-app .fa-active-run-ticket {
  color: ${colors.textPrimary};
  font-size: 12px;
  font-weight: 800;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.25;
}
farm-app .fa-active-run-flow {
  flex-shrink: 0;
  border-radius: 4px;
  background: var(--flow-color, ${colors.textMuted});
  color: #000;
  font-size: 9px;
  font-weight: 800;
  padding: 1px 4px;
}
farm-app .fa-active-run-summary {
  color: ${colors.textSecondary};
  font-size: 11px;
  line-height: 1.3;
  white-space: normal;
  overflow-wrap: anywhere;
}
farm-app .fa-active-run-meta {
  color: ${colors.textMuted};
  font-size: 10px;
  flex-wrap: wrap;
}
farm-app .fa-active-run-meta span {
  overflow-wrap: anywhere;
}
farm-app .fa-active-run-worker {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--worker-color, ${colors.textMuted});
  font-weight: 700;
}
farm-app .fa-active-run-worker-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--worker-color, ${colors.textMuted});
  box-shadow: 0 0 8px var(--worker-color, transparent);
}
farm-app .fa-pinned-run-pipeline {
  width: 100%;
  padding-top: 1px;
}
/* The step bar's own resting height, held until its lazy chunk defines it. */
farm-app .fa-pinned-run-pipeline:not(:defined) {
  min-height: 42px;
}
farm-app .fa-pinned-item live-subagents {
  padding: 4px 0 2px 8px;
}
/* Child lanes under a pin. Colors live here, not inline, so :hover can change them. */
farm-app .fa-pinned-lane {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 3px 6px;
  border-radius: 5px;
  color: ${colors.textSecondary};
  text-decoration: none;
  cursor: pointer;
}
farm-app .fa-pinned-lanes-toggle {
  position: absolute;
  top: 5px;
  right: 28px;
  padding: 0 6px;
  border: 1px solid ${colors.bgCardHover};
  border-radius: 999px;
  background: ${colors.bgSurface};
  color: ${colors.textSecondary};
  font-size: 10px;
  cursor: pointer;
}
farm-app .fa-pinned-lanes-more {
  justify-self: start;
  padding: 3px 6px;
  border: 0;
  border-radius: 5px;
  background: none;
  color: ${colors.textSecondary};
  font: inherit;
  cursor: pointer;
}
farm-app .fa-pinned-lane,
farm-app .fa-pinned-lanes-toggle,
farm-app .fa-pinned-lanes-more {
  transition: background 100ms ease, color 100ms ease;
}
farm-app .fa-pinned-lane:hover,
farm-app .fa-pinned-lanes-toggle:hover,
farm-app .fa-pinned-lanes-more:hover {
  background: ${colors.bgCardHover};
  color: ${colors.textPrimary};
}
/* The pill sits on a card that hovers to the same background, so its border marks it. */
farm-app .fa-pinned-lanes-toggle:hover {
  border-color: ${colors.accent};
}
farm-app .fa-pinned-lane:focus-visible,
farm-app .fa-pinned-lanes-toggle:focus-visible,
farm-app .fa-pinned-lanes-more:focus-visible {
  outline: 1.5px solid ${colors.accent};
  outline-offset: -1px;
  background: ${colors.bgCardHover};
}
farm-app .fa-pinned-lane[data-lane-attention],
farm-app .fa-pinned-lane[data-lane-attention]:hover,
farm-app .fa-pinned-lanes-toggle[data-lane-attention],
farm-app .fa-pinned-lanes-toggle[data-lane-attention]:hover {
  color: ${colors.statusWarn};
}
`;
