import { css, unsafeCSS } from 'lit';

import { colors, radii, selectedItemDeclarations } from '../../styles/theme-tokens.js';

export const deviceHubStyles = css`
  :host {
    display: flex;
    height: 100%;
    min-height: 0;
    background: ${unsafeCSS(colors.bgBase)};
  }
  .line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rail {
    display: flex;
    flex: none;
    flex-direction: column;
    width: 290px;
    min-height: 0;
    background: ${unsafeCSS(colors.bgSidebar)};
    border-right: 1px solid var(--dc-border);
  }
  .rail-head {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 9px 10px;
    border-bottom: 1px solid var(--dc-border);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .rail-list {
    flex: 1;
    overflow-y: auto;
    padding: 8px;
  }
  .rail-list section {
    margin-bottom: 14px;
  }
  .rail-list summary {
    margin: 8px 2px 6px;
    color: ${unsafeCSS(colors.textSecondary)};
    cursor: pointer;
  }
  .rail-list h3 {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 2px 6px;
    font-size: inherit;
    font-weight: 600;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .degraded {
    margin: 0 2px 6px;
    line-height: 1.45;
    overflow-wrap: anywhere;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .device {
    display: flex;
    flex-direction: column;
    gap: 5px;
    width: 100%;
    margin-bottom: 5px;
    padding: 7px 9px;
    text-align: left;
    background: ${unsafeCSS(colors.bgSurface)};
    border-radius: ${unsafeCSS(radii.md)};
  }
  .device[aria-current='true'] {
    ${unsafeCSS(selectedItemDeclarations)}
  }
  .device .name {
    flex: 1;
    font-weight: 600;
  }
  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .toolbar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 7px 10px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid var(--dc-border);
  }
  .toolbar label {
    display: flex;
    align-items: center;
    gap: 6px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .toolbar select {
    width: auto;
  }
  .wall-note {
    margin: 0;
    padding: 8px 12px 0;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .wall {
    display: grid;
    flex: 1;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    align-content: start;
    gap: 10px;
    padding: 10px;
    overflow-y: auto;
  }
  .tile {
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 340px;
    overflow: hidden;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid var(--dc-border);
    border-radius: ${unsafeCSS(radii.md)};
  }
  .tile header {
    padding: 6px 8px;
    border-bottom: 1px solid var(--dc-border);
  }
  .tile header .name {
    flex: 1;
    font-weight: 600;
  }
  .tile footer {
    padding: 5px 8px;
    border-top: 1px solid var(--dc-border);
  }
  .tile-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .tile-body stream-feed {
    flex: 1;
    min-width: 0;
    border: none;
    border-radius: 0;
  }
  .empty {
    margin: auto;
    padding: 12px;
    line-height: 1.5;
    text-align: center;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  @media (max-width: 800px) {
    :host {
      flex-direction: column;
    }
    .rail {
      width: auto;
      max-height: 34%;
      border-right: none;
      border-bottom: 1px solid var(--dc-border);
    }
  }
`;
