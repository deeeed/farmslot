// Node-local native profile operations share one queue per home. Mutations (add, retire,
// remove) run alone. Status inspections run alongside each other but never alongside a
// mutation: a retirement still waits for every probe in flight, and a probe that arrives
// after a queued mutation waits for it.

interface Inspections {
  /** Settles when everything queued before these inspections has finished. */
  ready: Promise<void>;
  active: number;
  finish: () => void;
}
interface HomeQueue {
  tail: Promise<void>;
  /** Inspections a newly arriving inspection may join; cleared once a mutation queues. */
  inspections?: Inspections;
}
const queues = new Map<string, HomeQueue>();

function queueFor(home: string): HomeQueue {
  let queue = queues.get(home);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    queues.set(home, queue);
  }
  return queue;
}

/** Runs `operation` once everything queued before it has finished, and alone. */
export async function exclusiveProfileOperation<T>(
  home: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const queue = queueFor(home);
  const previous = queue.tail;
  queue.inspections = undefined;
  let release!: () => void;
  queue.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

/** Runs `operation` alongside other inspections, after any mutation queued before it. */
export async function sharedProfileOperation<T>(
  home: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const queue = queueFor(home);
  if (!queue.inspections) {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    queue.inspections = { ready: queue.tail, active: 0, finish };
    queue.tail = finished;
  }
  const inspections = queue.inspections;
  inspections.active += 1;
  await inspections.ready;
  try {
    return await operation();
  } finally {
    inspections.active -= 1;
    if (inspections.active === 0) {
      if (queue.inspections === inspections) queue.inspections = undefined;
      inspections.finish();
    }
  }
}
