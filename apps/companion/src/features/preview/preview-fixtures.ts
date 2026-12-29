/**
 * Made-up data for the preview shown before pairing. It never enters a store, a cache or a request;
 * every name here is a generic example.
 */
export const PREVIEW_TABS = [
  { value: 'home', label: 'Home' },
  { value: 'chat', label: 'Chat' },
  { value: 'proof', label: 'Proof & fleet' },
] as const;

export type PreviewTab = (typeof PREVIEW_TABS)[number]['value'];
export type PreviewStepStatus = 'done' | 'active' | 'pending';

export const PREVIEW_DECISION = {
  project: 'acme/web-app',
  title: 'Approve the checkout fix?',
  summary:
    'The agent fixed the double charge on retry. Tests pass and the recording shows a single payment.',
  options: [
    {
      id: 'approve',
      label: 'Approve and open the PR',
      outcome: 'On a live run, the agent would open the pull request and follow its checks.',
    },
    {
      id: 'changes',
      label: 'Ask for changes',
      outcome: 'On a live run, your note would go back to the agent and it would keep working.',
    },
    {
      id: 'later',
      label: 'Decide later',
      outcome: 'On a live run, the work would wait safely in your approvals.',
    },
  ],
} as const;

export type PreviewDecisionOption = (typeof PREVIEW_DECISION)['options'][number]['id'];

export const PREVIEW_RUN = {
  project: 'acme/mobile-app',
  title: 'Add dark mode to the settings screen',
  machine: 'my-macbook',
  elapsed: '12 min',
  steps: [
    { title: 'Read the settings code', status: 'done' },
    { title: 'Add the theme switch', status: 'done' },
    { title: 'Check it on a simulator', status: 'active' },
    { title: 'Ask for review', status: 'pending' },
  ],
} as const satisfies { steps: readonly { title: string; status: PreviewStepStatus }[] } & Record<
  string,
  unknown
>;

export const PREVIEW_IDEA = {
  title: 'Send a weekly summary email',
  detail: 'Captured from your phone. Turn it into a task when you are ready.',
} as const;

export const PREVIEW_CHAT = {
  agent: 'Coding agent',
  request: 'Users are charged twice when they retry a failed checkout. Can you fix it?',
  plan: 'Found it: each retry creates a new payment. I will reuse the first one and prove it with a test.',
  steps: [
    { title: 'Reproduce the double charge', status: 'done' },
    { title: 'Reuse the payment on retry', status: 'done' },
    { title: 'Run the checkout tests', status: 'done' },
    { title: 'Waiting for your review', status: 'active' },
  ],
  result: 'Done. A retry now keeps the same payment, and all 48 checkout tests pass.',
  diff: {
    file: 'src/checkout/payment.ts',
    added: 3,
    removed: 1,
    lines: [
      { kind: 'context', text: 'export async function retry(order) {' },
      { kind: 'removed', text: '  return createPayment(order);' },
      { kind: 'added', text: '  const open = await findPayment(order.id);' },
      { kind: 'added', text: '  if (open) return resume(open);' },
      { kind: 'added', text: '  return createPayment(order);' },
      { kind: 'context', text: '}' },
    ],
  },
} as const;

export const PREVIEW_PROOF = {
  title: 'Checkout fix',
  criteria: [
    {
      id: 'single-charge',
      title: 'A retried checkout charges once',
      evidence: 'Recording: card declined, retried, one payment in the order history.',
    },
    {
      id: 'receipt',
      title: 'The receipt shows the right total',
      evidence: 'Screenshot of the receipt next to the order total, both $42.00.',
    },
    {
      id: 'tests',
      title: 'Existing checkout tests still pass',
      evidence: 'Test run: 48 passed, 0 failed.',
    },
  ],
} as const;

export const PREVIEW_MACHINES = [
  {
    name: 'my-macbook',
    detail: 'macOS',
    slots: [
      { name: 'web-1', state: 'Working', project: 'acme/web-app' },
      { name: 'mobile-1', state: 'Working', project: 'acme/mobile-app' },
      { name: 'web-2', state: 'Ready', project: 'acme/web-app' },
    ],
  },
  {
    name: 'my-linux-box',
    detail: 'Linux',
    slots: [{ name: 'api-1', state: 'Ready', project: 'acme/api' }],
  },
] as const;
