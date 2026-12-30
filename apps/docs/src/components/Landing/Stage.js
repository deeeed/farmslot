import clsx from 'clsx';
import { useEffect, useState } from 'react';

import { calm } from './parts';
import { ReferenceBadge } from './reference';
import styles from './stage.module.css';
import { AGENTS, BEATS, CLAIMS, MACHINES, REQUEST, WAVE } from './story';

const PROVE = BEATS.findIndex(({ id }) => id === 'prove');
const CHECK_MS = 1700;

/** How many claims are proven so far. They pass one by one while the check is on stage. */
function useChecks(beat) {
  const [passed, setPassed] = useState(0);
  useEffect(() => {
    if (beat !== PROVE || calm()) {
      setPassed(beat < PROVE ? 0 : CLAIMS.length);
      return undefined;
    }
    setPassed(0);
    const timers = CLAIMS.map((_, index) =>
      setTimeout(() => setPassed(index + 1), CHECK_MS * (index + 1)),
    );
    return () => timers.forEach(clearTimeout);
  }, [beat]);
  return passed;
}

function Wave({ progress = 0 }) {
  return (
    <div className={styles.wave} style={{ '--progress': progress }}>
      {WAVE.map(({ speaker, size }, index) => (
        <i key={index} className={styles[speaker]} style={{ height: `${size.toFixed(1)}%` }} />
      ))}
    </div>
  );
}

function Agent({ id, job, agent }) {
  return (
    <div className={clsx(styles.agent, styles[id])}>
      <strong>{job}</strong>
      <span>{agent}</span>
      <div className={styles.pulse}>
        {WAVE.slice(0, 26).map(({ size }, index) => (
          <i key={index} style={{ height: `${size.toFixed(1)}%`, '--at': index }} />
        ))}
      </div>
    </div>
  );
}

function Claims({ passed }) {
  const all = passed === CLAIMS.length;
  return (
    <div className={styles.verdict}>
      <strong className={clsx(all && styles.ok)}>{all ? 'Proven' : 'Not proven'}</strong>
      <ul>
        {CLAIMS.map(({ claim }, index) => (
          <li key={claim} className={clsx(index < passed && styles.ok)}>
            <svg viewBox="0 0 20 20">
              <circle cx="10" cy="10" r="8.5" />
              <path d="M6 10.4l2.8 2.8L14.2 7.4" />
            </svg>
            {claim}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Phone({ active }) {
  const [approved, setApproved] = useState(false);
  useEffect(() => {
    if (!active) setApproved(false);
  }, [active]);
  return (
    <div className={styles.phone}>
      <p>{approved ? 'All done' : 'Needs you'}</p>
      <strong>Speaker colors</strong>
      <span className={styles.appName}>AudioLab</span>
      <Wave progress={1} />
      <span className={styles.ok}>3 of 3 proven</span>
      <button
        type="button"
        disabled={!active || approved}
        className={clsx(approved && styles.approved)}
        onClick={() => setApproved(true)}
      >
        {approved ? 'Approved' : 'Approve'}
      </button>
    </div>
  );
}

export function Stage({ beat }) {
  const passed = useChecks(beat);
  const running = CLAIMS[passed];
  return (
    <div className={styles.frame}>
      <ReferenceBadge>Farmslot at work on our open source audio library</ReferenceBadge>
      <div className={styles.stage} data-beat={BEATS[beat].id}>
        <div aria-hidden="true">
          {MACHINES.map(({ id, name }) => (
            <div key={id} className={clsx(styles.machine, styles[id])}>
              <span>{name}</span>
            </div>
          ))}
          {AGENTS.map((agent) => (
            <Agent key={agent.id} {...agent} />
          ))}
          <p className={styles.request}>
            {REQUEST.split(' ').map((word, index) => (
              <span key={index} style={{ '--at': index }}>
                {word}{' '}
              </span>
            ))}
          </p>
          <div className={styles.claim}>
            <span>Codex</span>
            <p>Done! Each speaker has their own color now.</p>
          </div>
          <div className={styles.app}>
            <div className={styles.appTitle}>
              <strong>Two-speaker interview</strong>
              <span className={styles.appName}>AudioLab app</span>
            </div>
            <Wave progress={passed / CLAIMS.length} />
            <p className={clsx(!running && styles.ok)}>
              {running ? running.check : 'Check completed'}
              <span>
                {Math.min(passed + 1, CLAIMS.length)}/{CLAIMS.length}
              </span>
            </p>
          </div>
          <Claims passed={passed} />
        </div>
        <Phone active={BEATS[beat].id === 'decide'} />
      </div>
    </div>
  );
}
