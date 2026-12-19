// Controls shared by the workbench's answer, linked-pane and checklist forms.
import { css } from 'lit';

export const workbenchFormStyles = css`
  :host {
    font-size: 12px;
    color: var(--fa-text-primary, #e4e4f0);
  }
  h3,
  p {
    margin: 0;
    font-size: inherit;
    overflow-wrap: anywhere;
  }
  p:empty {
    display: none;
  }
  pre {
    margin: 4px 0 0;
    max-height: 200px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  a {
    color: var(--fa-accent-light, #a5b4fc);
  }
  form,
  fieldset,
  label {
    display: grid;
    gap: 6px;
    min-width: 0;
  }
  fieldset {
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--fa-border, #2a2a44);
    border-radius: 6px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .meta {
    color: var(--fa-text-secondary, #a8a8c4);
    overflow-wrap: anywhere;
  }
  input:not([type='radio'], [type='checkbox']),
  select,
  textarea {
    width: 100%;
    box-sizing: border-box;
    padding: 6px 8px;
    border: 1px solid var(--fa-border, #2a2a44);
    border-radius: 6px;
    background: var(--fa-bg-primary, #0f0f1a);
    color: inherit;
    font: inherit;
  }
  button {
    padding: 5px 10px;
    border: 1px solid var(--fa-border, #2a2a44);
    border-radius: 6px;
    background: var(--fa-bg-tertiary, #1a1a30);
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  button.primary {
    border-color: var(--fa-accent, #6366f1);
    background: var(--fa-accent-muted, rgba(99, 102, 241, 0.22));
  }
  button.danger {
    border-color: rgba(239, 68, 68, 0.6);
    color: #fca5a5;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
`;
