// The one reading of a recorded no-rerun decision, shared by the task artifact check and the
// gateway's publication selection. An explicit decision with a reason waives stale recipe proof.

const NO_RERUN_DECISION_PATHS = [
  'artifacts/no-rerun.md',
  'artifacts/no-rerun.json',
  'artifacts/no-rerun-decision.md',
  'artifacts/no-rerun-decision.json',
  'artifacts/recipe-no-rerun.md',
  'artifacts/recipe-no-rerun.json',
];

/** Read by the same rules; its own validator reports a malformed file. */
const RECIPE_DECISION_PATH = 'artifacts/recipe-decision.json';

const AFFIRMATIVE_NO_RERUN_DECISIONS = new Set([
  'no-rerun',
  'no_rerun',
  'skip-rerun',
  'skip_rerun',
]);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeDecisionToken(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\s+/gu, '-') : '';
}

function isAffirmativeNoRerunJson(value) {
  if (!isRecord(value)) return false;
  if (typeof value.reason !== 'string' || !value.reason.trim()) return false;
  if (value.rerun === true || value.noRerun === false || value.no_rerun === false) return false;
  let decisionAffirmative = false;
  if (value.decision !== undefined) {
    if (typeof value.decision !== 'string') return false;
    const normalized = normalizeDecisionToken(value.decision);
    if (!AFFIRMATIVE_NO_RERUN_DECISIONS.has(normalized)) return false;
    decisionAffirmative = true;
  }
  return (
    decisionAffirmative ||
    value.rerun === false ||
    value.noRerun === true ||
    value.no_rerun === true
  );
}

function isAffirmativeNoRerunMarkdown(text) {
  if (/\b(?:please|must|should|need(?:s)?\s+to)\s+rerun\b/iu.test(text)) return false;
  let hasAffirmative = false;
  let hasReason = false;
  let inReasonSection = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line === '---') continue;
    if (/^#{1,6}\s+reason\b/iu.test(line)) {
      inReasonSection = true;
      continue;
    }
    if (/^#{1,6}\s+/u.test(line)) {
      inReasonSection = false;
      continue;
    }
    const kvMatch = line.match(
      /^(?:[-*]\s*)?(?:\*\*)?(decision|rerun|no[-_]?rerun|reason)(?:\*\*)?\s*[:=]\s*(?:\*\*)?(.+?)(?:\*\*)?$/iu,
    );
    if (kvMatch) {
      inReasonSection = false;
      const key = kvMatch[1].toLowerCase().replace(/[-_]/gu, '');
      const val = kvMatch[2].trim();
      const lowerVal = normalizeDecisionToken(val.replace(/^['"`]|['"`]$/gu, ''));
      if (key === 'decision') {
        if (!AFFIRMATIVE_NO_RERUN_DECISIONS.has(lowerVal)) return false;
        hasAffirmative = true;
      } else if (key === 'rerun') {
        if (lowerVal === 'false' || lowerVal === 'no') hasAffirmative = true;
        else return false;
      } else if (key === 'norerun') {
        if (lowerVal === 'true' || lowerVal === 'yes') hasAffirmative = true;
        else return false;
      } else if (key === 'reason') {
        if (val.replace(/^['"`]|['"`]$/gu, '').trim().length > 0) hasReason = true;
      }
      continue;
    }
    if (inReasonSection && line.length > 0) {
      hasReason = true;
    }
  }
  return hasAffirmative && hasReason;
}

/** Whether the file at `relPath` holds an affirmative decision and its reason. */
function recordsNoRerunDecision(relPath, text) {
  const trimmed = text?.trim() ?? '';
  if (!trimmed) return false;
  if (!relPath.endsWith('.json') && !trimmed.startsWith('{'))
    return isAffirmativeNoRerunMarkdown(trimmed);
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    // Malformed JSON records no decision, so the stale proof stays refused.
    return false;
  }
  return isAffirmativeNoRerunJson(value);
}

module.exports = { NO_RERUN_DECISION_PATHS, RECIPE_DECISION_PATH, recordsNoRerunDecision };
