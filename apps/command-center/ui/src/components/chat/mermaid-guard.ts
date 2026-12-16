// Mermaid that makes the browser load a resource while mermaid 12.4.1 renders, before anything
// sanitizes the output. Text checks run before mermaid loads; image and icon keys are read from
// the parsed diagram, so mermaid's own YAML and JSON parsing decides what a key is.

const LOADING_SYNTAX: readonly RegExp[] = [
  // A `properties` statement, also after `;`: its JSON can spell any key with a backslash escape.
  /(?:^|;)\s*properties\b[^\n]*(?:\\|\bicon\b|\bimg\b)/im,
  /\burl\s*\(/i,
  /@import\b/i,
  /<\s*(?:img|image|use|svg|iframe|frame|object|embed|link|style|script|video|audio|source|picture|input|track|feimage)\b/i,
  /\b(?:src|srcset|xlink:href|background)\s*=/i,
];

/** Whether drawing `source` could load a resource; such a block shows as source with an error. */
export function mermaidLoadsResources(source: string): boolean {
  return LOADING_SYNTAX.some((pattern) => pattern.test(source));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function read(db: Record<string, unknown>, getter: string): unknown {
  const get = db[getter];
  return typeof get === 'function' ? get.call(db) : undefined;
}

const itemsOf = (value: unknown): unknown[] =>
  value instanceof Map
    ? [...value.values()]
    : Array.isArray(value)
      ? value
      : isRecord(value)
        ? Object.values(value)
        : [];

function itemLoads(item: unknown): boolean {
  if (!isRecord(item)) return false;
  const shape = typeof item.shape === 'string' ? item.shape : '';
  const properties = isRecord(item.properties) ? item.properties : {};
  return (
    Boolean(item.img || item.icon || item.sprite || properties.icon || properties.img) ||
    /^(?:image|icon)/i.test(shape)
  );
}

/** Whether a diagram from `mermaidAPI.getDiagramFromText` (parsed, not drawn) has an image or icon. */
export function diagramLoadsResources(diagram: unknown): boolean {
  const db = isRecord(diagram) ? diagram.db : undefined;
  if (!isRecord(db)) return false;
  const data = read(db, 'getData');
  return [
    read(db, 'getVertices'),
    isRecord(data) ? data.nodes : undefined,
    read(db, 'getActors'),
    read(db, 'getC4ShapeArray'),
  ].some((items) => itemsOf(items).some(itemLoads));
}

export const EXTERNAL_RESOURCES_ERROR = 'Mermaid external images are disabled';
