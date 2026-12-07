export const REMOTE_USAGE_DETAIL_NOTE = 'Checklist breakdown exceeds the remote receipt limit';

export const RECEIPT_COMPACTION_PROGRAM =
  `const detailNote = ${JSON.stringify(REMOTE_USAGE_DETAIL_NOTE)};\n` +
  String.raw`
const MAX_STEP_TOOL_NAMES = 12;
const MAX_TOP_TOOL_NAMES = 16;
const MAX_COMPACTED_TOOL_KEY_CHARS = 64;

function segmentKey(step, at) { return step + ':' + at; }
function mergeSegments(segments, segment, mark) {
  const first = segments[0];
  const last = segments[segments.length - 1];
  const names = new Map();
  for (const hit of segments) {
    for (const [name, count] of Object.entries(hit.toolCallsByName))
      names.set(name, (names.get(name) || 0) + count);
  }
  const sum = (field) => segments.reduce((total, hit) => total + hit[field], 0);
  const nullableSum = (field) => segments.some(hit => hit[field] == null) ? null : sum(field);
  return {
    segment,
    ...(mark ? { stepNumber: mark.stepNumber, title: mark.label, markedAt: mark.checkedAt } : {}),
    startedAt: first.startedAt,
    endedAt: last.endedAt,
    wallMs: Date.parse(last.endedAt) - Date.parse(first.startedAt),
    toolCalls: sum('toolCalls'),
    toolCallsByName: Object.fromEntries(names),
    totalTokens: nullableSum('totalTokens'),
    compactions: nullableSum('compactions'),
    costUsd: nullableSum('costUsd'),
  };
}

function totalsOnly(usage) {
  return {
    ...usage,
    steps: [],
    toolCallsBeforeFirstMark: null,
    stepsUnavailable: detailNote,
  };
}

function compactToolCallsByName(counts, maxEntries, maxKeyChars) {
  if (!counts || typeof counts !== 'object') return {};
  const entries = Object.entries(counts);
  if (entries.length <= maxEntries && entries.every(([name]) => name.length <= maxKeyChars)) {
    return counts;
  }
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const compacted = new Map();
  let rest = 0;
  for (const [index, [name, count]] of entries.entries()) {
    if (index < maxEntries) {
      const key = name.length > maxKeyChars ? name.slice(0, maxKeyChars - 1) + '…' : name;
      compacted.set(key, (compacted.get(key) || 0) + count);
    } else {
      rest += count;
    }
  }
  if (rest > 0) compacted.set('other', (compacted.get('other') || 0) + rest);
  return Object.fromEntries(compacted);
}

// Parent boundaries are a subset of the measured child boundaries. Combine
// only intervals we can prove from the receipt and never read the transcript again.
function parentToolUsage(usage, marks, completedAt) {
  const source = usage.steps;
  if (!source.length || !marks?.length) return totalsOnly(usage);
  const parents = [...marks].sort((a, b) => Date.parse(a.checkedAt) - Date.parse(b.checkedAt));
  const lastMark = source.findLast((step) => step.markedAt)?.markedAt;
  const trailing = source[source.length - 1];
  // A child-only mark may have extended the source interval. Its end is proven
  // by activity beyond that mark or by activity in the zero-length trailing
  // segment at the mark. With neither, keep totals without guessing wall time.
  const trailingActivity = trailing.segment === 'after-last-mark' &&
    (trailing.toolCalls > 0 || trailing.totalTokens > 0 || trailing.compactions > 0);
  const provenEnd = Date.parse(trailing.endedAt) === Date.parse(completedAt);
  if (Date.parse(lastMark) > Date.parse(parents[parents.length - 1].checkedAt) &&
      Date.parse(trailing.endedAt) <= Date.parse(lastMark) && !trailingActivity && !provenEnd)
    return totalsOnly(usage);
  const edges = new Map(source.flatMap((step, index) =>
    step.markedAt ? [[segmentKey(step.stepNumber, step.markedAt), index]] : [],
  ));
  const steps = [];
  let start = 0;
  for (const [order, mark] of parents.entries()) {
    const markTime = Date.parse(mark.checkedAt);
    const clippedByWindow = provenEnd && markTime > Date.parse(completedAt);
    const observedEdge = edges.get(segmentKey(mark.stepNumber, mark.checkedAt));
    if (observedEdge === undefined && markTime < Date.parse(source[0].startedAt)) continue;
    // The first parent beyond a proven lease cutoff owns the remaining measured interval.
    const end = clippedByWindow ? source.length - 1 : observedEdge;
    if (clippedByWindow && start === source.length) break;
    if (end === undefined || end < start) return totalsOnly(usage);
    steps.push(mergeSegments(source.slice(start, end + 1), order === 0 ? 'before-first-mark' : 'step', mark));
    start = end + 1;
    if (clippedByWindow) break;
  }
  if (start < source.length) steps.push(mergeSegments(source.slice(start), 'after-last-mark'));
  const first = steps[0];
  return { ...usage, steps, toolCallsBeforeFirstMark: first?.segment === 'before-first-mark' ? first.toolCalls : 0 };
}

function parentMarks(encoded, expanded) {
  return encoded?.map((mark) => typeof mark === 'number' ? expanded[mark] : mark);
}

function transformToolUsage(output, transform) {
  const lines = output.split('\n');
  const index = lines.findIndex((line) => line.startsWith('tool_usage='));
  if (index === -1) return output;
  const usage = JSON.parse(lines[index].slice('tool_usage='.length));
  const next = transform(usage);
  if (!next) return output;
  lines[index] = 'tool_usage=' + JSON.stringify(next);
  if (!lines.includes('receipt_detail_limited=yes')) lines.push('receipt_detail_limited=yes', '');
  return lines.join('\n');
}

function compactReceipt(output, marks, completedAt) {
  return transformToolUsage(output, (usage) => parentToolUsage(usage, marks, completedAt));
}

const TOOL_USAGE_COMPACTION_PASSES = [
  (usage) => {
    if (!usage.steps?.length) return null;
    let changed = false;
    const steps = usage.steps.map((step) => {
      const next = compactToolCallsByName(step.toolCallsByName, MAX_STEP_TOOL_NAMES, MAX_COMPACTED_TOOL_KEY_CHARS);
      if (next !== step.toolCallsByName) changed = true;
      return next === step.toolCallsByName ? step : { ...step, toolCallsByName: next };
    });
    return changed ? { ...usage, steps } : null;
  },
  (usage) => {
    if (!usage.steps?.length) return null;
    if (!usage.steps.some((step) => step.toolCallsByName && Object.keys(step.toolCallsByName).length > 0)) return null;
    return { ...usage, steps: usage.steps.map((step) => ({ ...step, toolCallsByName: {} })) };
  },
  (usage) => {
    const nextTop = compactToolCallsByName(usage.toolCallsByName, MAX_TOP_TOOL_NAMES, MAX_COMPACTED_TOOL_KEY_CHARS);
    const hasStepNames = usage.steps?.some((step) => step.toolCallsByName && Object.keys(step.toolCallsByName).length > 0);
    if (nextTop === usage.toolCallsByName && !hasStepNames) return null;
    return {
      ...usage,
      toolCallsByName: nextTop,
      ...(usage.steps?.length ? { steps: usage.steps.map((step) => ({ ...step, toolCallsByName: {} })) } : {}),
    };
  },
  (usage) => (usage.steps?.length ? totalsOnly(usage) : null),
  (usage) => {
    const nextTop = compactToolCallsByName(usage.toolCallsByName, MAX_TOP_TOOL_NAMES, MAX_COMPACTED_TOOL_KEY_CHARS);
    if (!usage.steps?.length && nextTop === usage.toolCallsByName) return null;
    return { ...totalsOnly(usage), toolCallsByName: nextTop };
  },
];

function exceedsBudget(output, maxBytes) {
  return Buffer.byteLength(output, 'utf8') > maxBytes;
}

function fitReceiptToBudget(output, maxBytes, marks, completedAt) {
  if (!exceedsBudget(output, maxBytes)) return output;
  const base = marks === undefined ? output : compactReceipt(output, marks, completedAt);
  if (!exceedsBudget(base, maxBytes)) return base;
  for (const pass of TOOL_USAGE_COMPACTION_PASSES) {
    const candidate = transformToolUsage(base, pass);
    if (!exceedsBudget(candidate, maxBytes)) return candidate;
  }
  return null;
}

function fitBatchToBudget(results, input, maxBytes) {
  let output = JSON.stringify(results);
  if (!exceedsBudget(output, maxBytes)) return output;
  const base = results.map((row, index) => {
    if (!row.output) return row;
    const request = input[index];
    const marks = parentMarks(request.parentChecklistMarks, request.checklistMarks);
    return marks === undefined
      ? row
      : { ...row, output: compactReceipt(row.output, marks, row.usageWindow?.completedAt) };
  });
  output = JSON.stringify(base);
  if (!exceedsBudget(output, maxBytes)) return output;
  for (const pass of TOOL_USAGE_COMPACTION_PASSES) {
    const candidate = base.map((row) =>
      row.output ? { ...row, output: transformToolUsage(row.output, pass) } : row,
    );
    output = JSON.stringify(candidate);
    if (!exceedsBudget(output, maxBytes)) return output;
  }
  return null;
}
`;
