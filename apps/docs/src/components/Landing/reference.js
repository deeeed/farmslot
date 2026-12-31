import Link from '@docusaurus/Link';
import clsx from 'clsx';

import styles from './reference.module.css';
import sceneStyles from './styles.module.css';

const AUDIOLAB_URL = 'https://github.com/deeeed/audiolab';
const BENCHMARK_URL = `${AUDIOLAB_URL}/tree/main/benchmarks/stt`;
const AUDIOLAB_SITE = 'https://deeeed.github.io/audiolab';

/** Marks anything that shows AudioLab, the project Farmslot works on in the demos. */
export function ReferenceBadge({ children }) {
  return (
    <p className={styles.badge}>
      <Link to={AUDIOLAB_URL}>Reference project · AudioLab</Link>
      <span>{children}</span>
    </p>
  );
}

const PARTS = [
  {
    title: 'Supervised runs',
    body: 'Hand over a task with a definition of done. The run stops for your review.',
    to: '/docs/concepts/operating-loop',
  },
  {
    title: 'Interactive sessions',
    body: 'Chat with Claude, Codex, Cursor and others in one view, by text or voice.',
    to: '/docs/products/chat-and-lanes',
  },
  {
    title: 'Isolated slots',
    body: 'Each agent gets its own checkout, ports and app, on any of your machines.',
    to: '/docs/concepts/mental-model',
  },
  {
    title: 'Observable progress',
    body: 'See the step each agent is on, even one that Farmslot did not start.',
    to: '/docs/specs/observable-work',
  },
  {
    title: 'Proof recipes',
    body: 'Check a claim in the real app, record it, and replay it without a model.',
    to: '/docs/concepts/recipe-evidence-loop',
  },
  {
    title: 'PR and visual review',
    body: 'Read the diff next to the before and after pictures, then decide.',
    to: '/docs/products/command-center',
  },
  {
    title: 'Drops',
    body: 'Share a page, image or note at a link that also opens on your phone.',
    to: '/docs/products/command-center#share-a-page',
  },
  {
    title: 'Companion',
    body: 'Approve, chat, use a terminal or control a device from iOS or Android.',
    to: '/docs/products/mobile-companion',
  },
];

export function What() {
  return (
    <section id="what" className={sceneStyles.scene}>
      <h2>AudioLab was the example. Bring any repo.</h2>
      <p className={sceneStyles.lead}>
        Farmslot is not an audio app. It is an agentic engineering framework, with one control plane
        for all your machines. A project pack tells it how to build, start and check your app.
      </p>
      <ul className={styles.parts}>
        {PARTS.map(({ title, body, to }) => (
          <li key={title}>
            <Link to={to}>{title}</Link>
            <p>{body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

const COST_PAGE = '/docs/deep-dives/runner-token-maxing';

const COSTS = [
  {
    title: 'You pay a flat rate',
    body: 'Unused quota disappears at the reset. See what is left on each account, then give it more work.',
    link: { to: `${COST_PAGE}#see-what-is-left`, label: 'Check your quota' },
  },
  {
    title: 'You pay per token',
    body: 'Every check that explores the app again is on the bill. Write a recipe once and replay it after each change.',
    link: { to: `${COST_PAGE}#flat-rate-or-api-prices`, label: 'Keep an API bill down' },
  },
  {
    title: 'You want a cheaper model',
    body: 'Give both models the same task in Evals and compare the results. This part is still alpha.',
    link: { to: `${COST_PAGE}#match-the-model-to-the-work`, label: 'Match the model to the work' },
  },
];

export function Cost() {
  return (
    <section id="cost" className={sceneStyles.scene}>
      <h2>Pay a model once to find the way.</h2>
      <p className={sceneStyles.lead}>
        An agent that explores your app spends tokens on every step. A recipe saves those steps, and
        Farmslot replays them in the real app without a model.
      </p>
      <ul className={clsx(styles.cases, styles.costs)}>
        {COSTS.map(({ title, body, link }) => (
          <li key={title}>
            <h3>{title}</h3>
            <p>{body}</p>
            <Link to={link.to}>{link.label}</Link>
          </li>
        ))}
      </ul>
      <p className={sceneStyles.note}>
        Writing a recipe costs tokens, and so does an agent that reads the result. You save when you
        reuse it. A replay uses a model only if you put a command in the recipe that calls one.
      </p>
    </section>
  );
}

const CASES = [
  {
    title: 'Speaker colors',
    status: 'Recorded',
    body: 'A recipe reads the waveform colors off the screen and checks they hold during playback.',
    links: [{ to: '#real', label: 'Watch the replay' }],
  },
  {
    title: 'Text to speech that kept crashing',
    status: 'Merged',
    body: 'Long text crashed the app. The fix passed the same recipe on an iPhone 12 and a Pixel 6a.',
    links: [{ to: `${AUDIOLAB_URL}/pull/578`, label: 'Read the pull request' }],
  },
  {
    title: 'TinyASR',
    status: 'Released',
    body: 'Speech recognition that runs on the device, on npm as @siteed/tinyasr.rn. A benchmark compares it with other engines, with 40 results from two phones, a Mac and Chrome.',
    links: [
      {
        to: `${AUDIOLAB_SITE}/docs/performance/speech-to-text/`,
        label: 'See the benchmark results',
      },
      { to: `${AUDIOLAB_URL}/pull/588`, label: 'Read the benchmark pull request' },
      { to: `${AUDIOLAB_URL}/pull/592`, label: 'See the package release' },
    ],
  },
  {
    title: 'Playground app',
    status: 'Live',
    body: 'Try TinyASR, run the speech benchmark and open the updated Files tab in your browser.',
    links: [
      { to: `${AUDIOLAB_URL}/pull/588`, label: 'See what merged' },
      { to: `${AUDIOLAB_SITE}/playground/`, label: 'Open the live app' },
    ],
  },
];

export function Reference() {
  return (
    <section id="reference" className={sceneStyles.scene}>
      <ReferenceBadge>A separate open source project</ReferenceBadge>
      <h2>We build AudioLab with Farmslot, in the open.</h2>
      <p className={sceneStyles.lead}>
        <Link to={AUDIOLAB_URL}>AudioLab</Link> is a set of audio and speech libraries for React
        Native, Expo and the web. It runs on real phones, so it is a good test of whether agents can
        prove their work.
      </p>
      <ul className={styles.cases}>
        {CASES.map(({ title, status, body, links }) => (
          <li key={title}>
            <span className={styles.status}>{status}</span>
            <h3>{title}</h3>
            <p>{body}</p>
            {links.map(({ to, label }) => (
              <a key={to} href={to}>
                {label}
              </a>
            ))}
          </li>
        ))}
      </ul>
      <p className={sceneStyles.note}>
        The benchmark checks itself too. It publishes a result only if the word error rate is within
        1.5 percentage points of the reference. The{' '}
        <Link to={BENCHMARK_URL}>clip list, scorer and results</Link> are public, so you can run it
        yourself.
      </p>
    </section>
  );
}
