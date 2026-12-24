// Shared pieces of the PR rule store's JSON schema.
export const text = { type: 'string', minLength: 1 };
export const strings = { type: 'array', items: text };
export const revision = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
export const timestamp = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$',
};
export const requestedBy = {
  type: 'object',
  additionalProperties: false,
  required: ['principalId', 'generation', 'login'],
  properties: {
    principalId: text,
    generation: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    login: text,
  },
};
export const reviewObservation = {
  type: 'object',
  additionalProperties: false,
  required: [
    'observedAt',
    'headSha',
    'state',
    'draft',
    'decision',
    'reviewer',
    'requested',
    'review',
  ],
  properties: {
    observedAt: timestamp,
    headSha: text,
    state: { enum: ['open', 'closed', 'merged'] },
    draft: { type: 'boolean' },
    decision: { type: ['string', 'null'] },
    reviewer: text,
    requested: { type: 'boolean' },
    review: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['state', 'commit', 'submittedAt'],
          properties: {
            state: text,
            commit: { type: ['string', 'null'] },
            submittedAt: { type: ['string', 'null'] },
          },
        },
      ],
    },
  },
};
/** A member's request as its team owner accepted it (ADR-084). */
export const accepted = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'requestedBy', 'headSha', 'teamRevision'],
  properties: {
    requestId: text,
    requestedBy,
    headSha: text,
    teamRevision: revision,
    note: text,
  },
};
