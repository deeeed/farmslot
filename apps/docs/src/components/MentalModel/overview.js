import { Arrow, Drawing, Label } from './primitives';
import styles from './styles.module.css';

const LAYERS = [
  {
    tone: 'where',
    title: 'Where work runs',
    question: 'Which machine, which checkout?',
    parts: ['Gateway', 'Nodes', 'Project packs', 'Slots', 'Workspaces'],
    next: 'a run claims a slot',
  },
  {
    tone: 'proof',
    title: 'How work gets proven',
    question: 'What shows the change works?',
    parts: ['Runs', 'Recipes', 'Evidence', 'Review', 'Human gate', 'Work graphs'],
    next: 'results wait for you',
  },
  {
    tone: 'steer',
    title: 'How you steer and measure it',
    question: 'How do you talk to it and compare?',
    parts: ['Chat', 'Drops', 'Evals', 'Command Center', 'Companion', 'CLI'],
  },
];

const CHIP_HEIGHT = 30;
const CHIP_GAP = 8;

/** Rough width of a 13.5px label plus padding. The render check catches any overflow. */
function chipWidth(label) {
  return Math.round(label.length * 7.6 + 24);
}

function placeChips(parts, left, right, perRow) {
  let x = left;
  let row = 0;
  return parts.map((label, index) => {
    const w = chipWidth(label);
    if (x + w > right || (index > 0 && index % perRow === 0)) {
      x = left;
      row += 1;
    }
    const chip = { label, x, y: row * (CHIP_HEIGHT + CHIP_GAP), w };
    x += w + CHIP_GAP;
    return chip;
  });
}

function Layer({ layer, number, y, height, width, chips, chipTop }) {
  return (
    <g className={styles[layer.tone]}>
      <rect className={styles.box} x="1" y={y} width={width - 2} height={height} rx="12" />
      <text className={styles.eyebrow} x="18" y={y + 26}>
        Layer {number}
      </text>
      <text className={styles.title} x="18" y={y + 48}>
        {layer.title}
      </text>
      <text className={styles.body} x="18" y={y + 69}>
        {layer.question}
      </text>
      {chips.map((chip) => (
        <g key={chip.label} data-box={chip.label}>
          <rect
            className={styles.area}
            x={chip.x}
            y={y + chipTop + chip.y}
            width={chip.w}
            height={CHIP_HEIGHT}
            rx="8"
          />
          <text
            className={styles.body}
            x={chip.x + chip.w / 2}
            y={y + chipTop + chip.y + 20}
            textAnchor="middle"
          >
            {chip.label}
          </text>
        </g>
      ))}
    </g>
  );
}

/** Lays the three layers out for any width, with parts beside the title when there is room. */
export function overviewLayout(width) {
  const beside = width >= 700;
  const gap = 42;
  let y = 1;
  const layers = LAYERS.map((layer) => {
    const chips = placeChips(layer.parts, beside ? 330 : 18, width - 16, beside ? 3 : Infinity);
    const rows = chips.at(-1).y + CHIP_HEIGHT;
    const height = beside ? Math.max(92, rows + 32) : 86 + rows + 16;
    const chipTop = beside ? (height - rows) / 2 : 86;
    const placed = { layer, y, height, chips, chipTop };
    y += height + gap;
    return placed;
  });
  return { layers, height: y - gap + 1 };
}

export function OverviewDrawing({ id, width, className }) {
  const { layers, height } = overviewLayout(width);
  return (
    <Drawing
      id={id}
      width={width}
      height={height}
      className={className}
      title="Farmslot in three layers"
      desc="Layer 1 is where work runs. Layer 2 is how work gets proven. Layer 3 is how you steer and measure it. A run claims a slot, and its results wait for you."
    >
      {layers.map(({ layer, ...place }, index) => (
        <g key={layer.title}>
          <Layer layer={layer} number={index + 1} width={width} {...place} />
          {layer.next ? (
            <>
              <Arrow id={id} d={`M34 ${place.y + place.height + 4}v32`} />
              <Label x={48} y={place.y + place.height + 26}>
                {layer.next}
              </Label>
            </>
          ) : null}
        </g>
      ))}
    </Drawing>
  );
}

export function LayersDiagram() {
  return (
    <figure className={styles.figure}>
      <OverviewDrawing id="mm-layers-wide" width={760} className={styles.wide} />
      <OverviewDrawing id="mm-layers-narrow" width={340} className={styles.narrow} />
      <figcaption>The main Farmslot terms, sorted by layer.</figcaption>
    </figure>
  );
}
