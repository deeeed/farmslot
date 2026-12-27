import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import { SCENES, STEPS } from './scenes';
import styles from './styles.module.css';

export const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A browser may refuse autoplay, and a new seek interrupts a start. Both leave a frame on show. */
const startMuted = (video) =>
  video.play().catch((error) => {
    if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') throw error;
  });

/** The index of the last of `ids` whose top has passed `line`, a fraction of the window height. */
export function useScrollIndex(ids, line) {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    const read = () => {
      const passed = ids.filter(
        (id) => document.getElementById(id).getBoundingClientRect().top < window.innerHeight * line,
      ).length;
      const atEnd = window.innerHeight + window.scrollY >= document.body.scrollHeight - 2;
      setIndex(atEnd ? ids.length - 1 : Math.max(0, passed - 1));
    };
    read();
    window.addEventListener('scroll', read, { passive: true });
    window.addEventListener('resize', read);
    return () => {
      window.removeEventListener('scroll', read);
      window.removeEventListener('resize', read);
    };
  }, [ids, line]);
  return index;
}

const SCENE_IDS = SCENES.map(({ id }) => id);

/** The caption and timeline that Farmslot draws on a recording, following the page instead. */
export function Hud() {
  const index = useScrollIndex(SCENE_IDS, 0.5);
  return (
    <nav className={styles.hud} aria-label="Sections">
      <p className={styles.hudCaption}>
        <strong>{SCENES[index].caption}</strong>
        <span>
          {index + 1}/{SCENES.length}
        </span>
      </p>
      <ol className={styles.hudTrack}>
        {SCENES.map(({ id, caption }, position) => (
          <li key={id}>
            <a
              href={`#${id}`}
              aria-label={caption}
              aria-current={position === index ? 'true' : undefined}
              className={clsx(position <= index && styles.hudPassed)}
            />
          </li>
        ))}
      </ol>
    </nav>
  );
}

function PlayToggle({ playing, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-label={playing ? 'Pause clip' : 'Play clip'}>
      {playing ? (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 3h3v10H4zM9 3h3v10H9z" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5 3l8 5-8 5z" />
        </svg>
      )}
    </button>
  );
}

/** A silent looping clip that starts only if the visitor allows motion, and can always be paused. */
export function Clip({ className, label, ...video }) {
  const ref = useRef(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!calm()) startMuted(ref.current);
  }, []);
  const toggle = () => (playing ? ref.current.pause() : ref.current.play());
  return (
    <div className={clsx(styles.clip, className)}>
      <video
        ref={ref}
        loop
        muted
        playsInline
        aria-label={label}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        {...video}
      />
      <PlayToggle playing={playing} onClick={toggle} />
    </div>
  );
}

/** The real recording, with its steps beside it. A claim counts once its check is over. */
export function RealRun() {
  const ref = useRef(null);
  const stopped = useRef(false); // By the visitor or their motion setting: scrolling must not start it.
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    stopped.current = calm();
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) ref.current.pause();
        else if (!stopped.current) startMuted(ref.current);
      },
      { threshold: 0.5 },
    );
    seen.observe(ref.current);
    return () => seen.disconnect();
  }, []);
  const start = () => {
    stopped.current = calm();
    startMuted(ref.current);
  };
  const jump = (from) => {
    ref.current.currentTime = from;
    start();
  };
  const toggle = () => {
    if (!playing) return start();
    stopped.current = true;
    return ref.current.pause();
  };
  return (
    <div className={styles.run}>
      <div className={styles.clip}>
        <video
          ref={ref}
          src="/videos/demos/replay.mp4"
          muted
          playsInline
          preload="auto"
          aria-label="A recorded check of an audio player, with a caption for each step"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
        />
        <PlayToggle playing={playing} onClick={toggle} />
      </div>
      <ol className={styles.steps}>
        {STEPS.map(({ title, from, to, proves }) => (
          <li key={title}>
            <button
              type="button"
              aria-current={time >= from && time < to ? 'step' : undefined}
              onClick={() => jump(from)}
            >
              {title}
              {proves && time >= to ? <strong>Proven</strong> : null}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function CopyCommand({ command }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(command);
    setCopied(true);
  };
  return (
    <div className={styles.command}>
      <code>{command}</code>
      <button type="button" onClick={copy}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
