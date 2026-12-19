import { css } from 'lit';

import { harnessCapabilityStripStyles } from './harness-capability-strip.js';
import { planningChoiceStyles } from './planning-controls.js';

export const reviewDispatchPickerStyles = css`
  ${planningChoiceStyles}
  ${harnessCapabilityStripStyles}
  :host {
    display: block;
    min-width: 0;
    max-width: 100%;
    font: inherit;
    color: inherit;
  }
  :host([compact]) .model-effort,
  :host([compact]) .harness-capability-strip,
  :host([compact]) details {
    display: none;
  }
  /* The caller fixes the runner: only its model is a choice. */
  :host([model-only]) .runner-field,
  :host([model-only]) .effort-field {
    display: none;
  }
  .rows {
    display: grid;
    gap: 10px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: start;
    gap: 10px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 11px;
    min-width: 0;
    flex: 1 1 150px;
  }
  label.fresh-chain {
    flex-direction: row;
    align-items: center;
    min-height: 44px;
  }
  .model-effort {
    display: flex;
    flex-wrap: wrap;
    align-items: start;
    gap: 10px;
    flex: 2 1 320px;
    min-width: 0;
    max-width: 100%;
  }
  input,
  button {
    background: #12121a;
    color: inherit;
    border: 1px solid #343447;
    border-radius: 4px;
    padding: 5px 8px;
    font: inherit;
  }
  button {
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .error {
    color: #ff6666;
    font-size: 11px;
  }
  .index,
  .hint {
    font-size: 11px;
    color: #999;
  }
  .field {
    display: grid;
    gap: 6px;
    min-width: 0;
  }
  .runner-field {
    flex: 1 1 100%;
  }
  .model-field {
    flex: 3 1 300px;
  }
  .effort-field {
    flex: 1 1 160px;
  }
  .field-title {
    font-size: 11px;
  }
  .choice-button {
    padding: 3px 9px;
  }
  .model-filter {
    max-width: 300px;
  }
  .models-loading {
    border: 1px solid transparent;
    font-style: italic;
  }
  .model-list {
    display: grid;
    gap: 6px;
    align-content: start;
  }
  /* A node catalog arrives after first paint: one fixed box, loading or loaded, so nothing below moves. */
  .node-catalog .model-list {
    height: 168px;
    overflow-y: auto;
  }
`;
