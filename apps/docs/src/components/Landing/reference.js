import Link from '@docusaurus/Link';
import clsx from 'clsx';

import styles from './reference.module.css';
import sceneStyles from './styles.module.css';

const AUDIOLAB_URL = 'https://github.com/deeeed/audiolab';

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

const CASES = [
  {
    title: 'Speaker colors',
    status: 'Recorded',
    body: 'A recipe reads the waveform colors off the screen and checks they hold during playback.',
    link: { to: '#real', label: 'Watch the replay' },
  },
  {
    title: 'Text to speech that kept crashing',
    status: 'Merged',
    body: 'Long text crashed the app. The fix passed the same recipe on an iPhone 12 and a Pixel 6a.',
    link: { to: `${AUDIOLAB_URL}/pull/578`, label: 'Read the pull request' },
  },
  {
    title: 'TinyASR',
    status: 'Next',
    body: 'A new speech recognition package, with a demo screen in the playground app.',
  },
  {
    title: 'audio-playground UX',
    status: 'Next',
    body: 'Visible changes to the AudioLab demo app, each with before and after proof.',
    link: { to: 'https://deeeed.github.io/audiolab/playground/', label: 'Try the app today' },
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
        {CASES.map(({ title, status, body, link }) => (
          <li key={title}>
            <span className={clsx(styles.status, status !== 'Next' && styles.done)}>{status}</span>
            <h3>{title}</h3>
            <p>{body}</p>
            {link ? <a href={link.to}>{link.label}</a> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
