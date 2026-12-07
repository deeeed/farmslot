import { html } from 'lit';

const FILE_ICON_COLORS: Record<string, string> = {
  ts: '#60a5fa',
  tsx: '#60a5fa',
  mts: '#60a5fa',
  cts: '#60a5fa',
  js: '#facc15',
  jsx: '#facc15',
  mjs: '#facc15',
  cjs: '#facc15',
  json: '#c084fc',
  yaml: '#c084fc',
  yml: '#c084fc',
  toml: '#c084fc',
  md: '#38bdf8',
  mdx: '#38bdf8',
  css: '#f472b6',
  scss: '#f472b6',
  sh: '#4ade80',
  bash: '#4ade80',
  zsh: '#4ade80',
};

const DIR_OPEN_PATH =
  'M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1c.4 0 .78.16 1.06.44L8.2 3.5H13A1.5 1.5 0 0 1 14.5 5v1h-11L2 11.5v-8Zm.9 3.5h12.2l-1.4 5.8a1 1 0 0 1-.97.7H2.5a1 1 0 0 1-.97-1.24L2.4 7Z';
const DIR_CLOSED_PATH =
  'M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1c.4 0 .78.16 1.06.44L8.2 3.5H13A1.5 1.5 0 0 1 14.5 5v7.5A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5v-9Z';
const FILE_ICON_PATH =
  'M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm5 0v3.5h3.5';

export function renderFileTreeEntryIcon(isDir: boolean, expanded: boolean, name: string) {
  if (isDir) {
    return html`<svg
      class="entry-icon dir-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      aria-hidden="true"
    >
      <path fill="currentColor" d=${expanded ? DIR_OPEN_PATH : DIR_CLOSED_PATH} />
    </svg>`;
  }
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return html`<svg
    class="entry-icon file-icon"
    style="color:${FILE_ICON_COLORS[ext] ?? '#7a8299'}"
    viewBox="0 0 16 16"
    width="13"
    height="13"
    aria-hidden="true"
  >
    <path
      fill="none"
      stroke="currentColor"
      stroke-width="1.3"
      stroke-linejoin="round"
      d=${FILE_ICON_PATH}
    />
  </svg>`;
}
