/** `true`: the notes were delivered, or are saved. Anything else proves neither. */
export type AnnotatorDelivery = Promise<boolean | void> | boolean | void;

/** Runs `cleanup` once the notes went out, and passes on whether they arrived. */
export function deliverThen<Result>(
  send: (result: Result) => AnnotatorDelivery,
  cleanup: () => void,
): (result: Result) => Promise<boolean | void> {
  return async (result) => {
    const delivered = await send(result);
    cleanup();
    return delivered;
  };
}
