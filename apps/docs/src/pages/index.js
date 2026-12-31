import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import clsx from 'clsx';
import { useState } from 'react';

import { Clip, CopyCommand, Hud, RealRun, useScrollIndex } from '../components/Landing/parts';
import { Cost } from '../components/Landing/cost';
import { Reference, ReferenceBadge, What } from '../components/Landing/reference';
import { VIEWS } from '../components/Landing/scenes';
import { Stage } from '../components/Landing/Stage';
import { BEATS, DRAWN } from '../components/Landing/story';
import styles from '../components/Landing/styles.module.css';
import { COMPANION_INSTALL_DOCS_PATH } from '../data/companion-links';

const INSTALL_COMMAND =
  'curl -fsSL https://raw.githubusercontent.com/deeeed/farmslot/main/install.sh | bash';
const GITHUB_URL = 'https://github.com/deeeed/farmslot';
const TITLE = 'Farmslot: opinionated open source agentic control plane';
const DESCRIPTION =
  'Run coding agents on any repo, across your own machines. They follow clear steps and prove their work in your real app, and you decide on the evidence.';

function Header() {
  return (
    <header className={styles.header}>
      <Link to="/" className={styles.brand}>
        <img src="/img/farmslot-logo.svg" alt="" width="28" height="28" />
        Farmslot
      </Link>
      <nav aria-label="Site">
        <Link to="/docs/intro">Docs</Link>
        <Link to="/docs/features">Features</Link>
        <Link to={GITHUB_URL}>GitHub</Link>
      </nav>
    </header>
  );
}

const BEAT_IDS = BEATS.map(({ id }) => id);

function Story() {
  const beat = useScrollIndex(BEAT_IDS, 0.6);
  return (
    <div className={styles.story}>
      <section id="ask" className={clsx(styles.beat, styles.first)}>
        <h1>Opinionated open source agentic control plane.</h1>
        <p>
          Check proof, not promises. Farmslot runs coding agents on any repo, across your own
          machines. They follow clear steps and prove their work in your real app, and you decide on
          the evidence.
        </p>
        <div className={styles.actions}>
          <Link className={styles.primary} to="/docs/guides/getting-started">
            Install Farmslot
          </Link>
          <Link className={styles.secondary} to="/docs/intro">
            Read the docs
          </Link>
        </div>
        <p className={styles.unseen}>{DRAWN.ask}</p>
      </section>
      <div className={styles.stageColumn}>
        <Stage beat={beat} />
      </div>
      <section id="split" className={styles.beat}>
        <h2>Ask once. They split the work.</h2>
        <p>
          Agents share the job across your machines and the AI subscriptions you already pay for.{' '}
          <Link to="/docs/guides/add-a-machine">Start with one machine</Link>.
        </p>
        <p className={styles.unseen}>{DRAWN.split}</p>
      </section>
      <section id="claim" className={styles.beat}>
        <h2>&quot;Done&quot; is only a claim.</h2>
        <p>
          No agent grades its own work. You said what done means, and Farmslot holds them to it.
        </p>
        <p className={styles.unseen}>{DRAWN.claim}</p>
      </section>
      <section id="prove" className={styles.beat}>
        <h2>Your app settles it.</h2>
        <p>
          The check runs in the real app and gets recorded. Keep it, and running it again uses zero
          model tokens.
        </p>
        <p className={styles.unseen}>{DRAWN.prove}</p>
      </section>
      <section id="decide" className={styles.beat}>
        <h2>You decide, from anywhere.</h2>
        <p>See the evidence on your phone. Approve it, or send it back. Go on, press the button.</p>
        <p className={styles.unseen}>{DRAWN.decide}</p>
      </section>
    </div>
  );
}

function Real() {
  return (
    <section id="real" className={styles.scene}>
      <h2>That was a drawing. This is a real run.</h2>
      <p className={styles.lead}>
        Farmslot ran a recipe against AudioLab. It read the colors off the screen, with a caption
        for each step. Pick a step to jump to it.
      </p>
      <div className={styles.runBadge}>
        <ReferenceBadge>The app in this recording is AudioLab, not Farmslot</ReferenceBadge>
      </div>
      <RealRun />
      <p className={styles.note}>
        <Link to="/docs/concepts/recipe-evidence-loop">See how proof works</Link>
      </p>
    </section>
  );
}

function Watch() {
  const [active, setActive] = useState(0);
  return (
    <section id="watch" className={styles.scene}>
      <h2>See what every agent is doing.</h2>
      <p className={styles.lead}>
        Watch work while it happens, on any machine. If an agent does not report something, Farmslot
        shows it as unknown.
      </p>
      <div className={styles.watch}>
        <div className={styles.views}>
          {VIEWS.map(({ title, body }, index) => (
            <button
              key={title}
              type="button"
              aria-pressed={index === active}
              onClick={() => setActive(index)}
            >
              <strong>{title}</strong>
              <span>{body}</span>
            </button>
          ))}
        </div>
        <div className={styles.screen}>
          {VIEWS.map(({ image, alt }, index) => (
            <img key={image} src={image} alt={alt} hidden={index !== active} loading="lazy" />
          ))}
        </div>
      </div>
    </section>
  );
}

function Phone() {
  return (
    <section id="phone" className={clsx(styles.scene, styles.phone)}>
      <div>
        <h2>The real thing fits in your pocket.</h2>
        <p className={styles.lead}>
          Start a chat in your terminal. Continue it in the browser, the Mac app, or the phone app
          for iOS and Android. It is the same session, with the same approvals. On the phone, type
          or just talk.
        </p>
        <Link className={styles.secondary} to={COMPANION_INSTALL_DOCS_PATH}>
          Get the phone app
        </Link>
      </div>
      <div className={styles.phones}>
        <Clip
          src="/videos/demos/phone-approve.mp4"
          poster="/img/demos/phone-approve.png"
          label="Approving an agent's command on the phone, then reading its result"
        />
        <img
          src="/img/demos/phone-proof.png"
          alt="The before and after pictures of a change, on the phone"
          loading="lazy"
        />
      </div>
    </section>
  );
}

function Note() {
  return (
    <section id="note" className={styles.scene}>
      <h2>What about T3 Code?</h2>
      <div className={styles.letter}>
        <p>
          People keep telling me about it. I started Farmslot long before I heard of{' '}
          <Link to="https://t3.codes">T3 Code</Link>. It is a great product, and many of the
          features overlap.
        </p>
        <p>
          The difference is what I am opinionated about. I want agents to follow clear steps and
          prove their work.
        </p>
        <p>
          I also care a lot about cost. At work I pay regular API prices, so I look for the cheapest
          model that can do the job, and I still want the quality to go up. And I am set on running
          everything locally, with my own harness and GPU cluster.
        </p>
        <p>
          I shaped Farmslot around my daily enterprise work. Yours may be different, so try T3 Code
          too and keep the one that fits you.
        </p>
        <p className={styles.signature}>Arthur Breton, creator of Farmslot</p>
      </div>
    </section>
  );
}

function Yours() {
  return (
    <section id="yours" className={clsx(styles.scene, styles.yours)}>
      <h2>Your machines. Your subscriptions. Your code.</h2>
      <p className={styles.lead}>
        MIT licensed and self-hosted. Built on <Link to="/docs/specs/recipes">open specs</Link>, so
        you can swap any part for your own.
      </p>
      <CopyCommand command={INSTALL_COMMAND} />
      <p className={styles.note}>
        Farmslot is young and changes every day. Expect rough edges, and{' '}
        <Link to={`${GITHUB_URL}/issues`}>tell us about them</Link>.
      </p>
      <footer className={styles.footer}>
        <Link to="/docs/intro">Docs</Link>
        <Link to="/docs/features">All features</Link>
        <Link to={GITHUB_URL}>GitHub</Link>
        <Link to="https://github.com/deeeed/audiolab">AudioLab, our reference project</Link>
        <span>Captures show a demo project with scripted agents.</span>
      </footer>
    </section>
  );
}

export default function Home() {
  return (
    <div className={styles.page}>
      <Head>
        <title>{TITLE}</title>
        <meta name="description" content={DESCRIPTION} />
        <meta property="og:title" content={TITLE} />
        <meta property="og:description" content={DESCRIPTION} />
        <meta name="theme-color" content="#120e26" />
      </Head>
      <Header />
      <main>
        <Story />
        <Real />
        <What />
        <Watch />
        <Phone />
        <Cost />
        <Reference />
        <Note />
        <Yours />
      </main>
      <Hud />
    </div>
  );
}
