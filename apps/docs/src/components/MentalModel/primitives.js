import styles from './styles.module.css';

const LINE_HEIGHT = 19;

/** A labelled rectangle. `lines` holds pre-wrapped text because SVG text does not wrap. */
export function Box({ x, y, w, h, tone = 'plain', eyebrow, title, lines = [], dashed, children }) {
  const titleY = y + (eyebrow ? 43 : 26);
  return (
    <g className={styles[tone]} data-box={title}>
      <rect
        className={dashed ? styles.boxDashed : styles.box}
        x={x}
        y={y}
        width={w}
        height={h}
        rx="10"
      />
      {eyebrow ? (
        <text className={styles.eyebrow} x={x + 14} y={y + 22}>
          {eyebrow}
        </text>
      ) : null}
      <text className={styles.title} x={x + 14} y={titleY}>
        {title}
      </text>
      {lines.map((line, index) => (
        <text className={styles.body} key={line} x={x + 14} y={titleY + 21 + index * LINE_HEIGHT}>
          {line}
        </text>
      ))}
      {children}
    </g>
  );
}

export function Label({ x, y, anchor = 'start', children }) {
  return (
    <text className={styles.label} x={x} y={y} textAnchor={anchor}>
      {children}
    </text>
  );
}

/** `back` draws the dashed line used for work that returns or for a softer dependency. */
export function Arrow({ d, id, back, both }) {
  const marker = `url(#${id}-${back ? 'back' : 'head'})`;
  return (
    <path
      className={back ? styles.arrowBack : styles.arrow}
      d={d}
      markerEnd={marker}
      markerStart={both ? marker : undefined}
    />
  );
}

function Marker({ id, className }) {
  return (
    <marker
      id={id}
      viewBox="0 0 10 10"
      refX="9"
      refY="5"
      markerWidth="7"
      markerHeight="7"
      orient="auto-start-reverse"
    >
      <path className={className} d="M0 0 10 5 0 10z" />
    </marker>
  );
}

export function Drawing({ id, width, height, title, desc, className, children }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-labelledby={`${id}-title ${id}-desc`}
    >
      <title id={`${id}-title`}>{title}</title>
      <desc id={`${id}-desc`}>{desc}</desc>
      <defs>
        <Marker id={`${id}-head`} className={styles.head} />
        <Marker id={`${id}-back`} className={styles.headBack} />
      </defs>
      {children}
    </svg>
  );
}

/** Shows the wide drawing in a wide column and the narrow one on a phone. */
export function Diagram({ id, title, desc, caption, wide, narrow }) {
  const Wide = wide.draw;
  const Narrow = narrow.draw;
  const shared = { title, desc };
  return (
    <figure className={styles.figure}>
      <Drawing
        {...shared}
        id={`${id}-wide`}
        width={760}
        height={wide.height}
        className={styles.wide}
      >
        <Wide id={`${id}-wide`} />
      </Drawing>
      <Drawing
        {...shared}
        id={`${id}-narrow`}
        width={340}
        height={narrow.height}
        className={styles.narrow}
      >
        <Narrow id={`${id}-narrow`} />
      </Drawing>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}
