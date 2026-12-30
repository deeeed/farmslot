declare const gateway: { request(method: string): Promise<unknown> };

export const readUnderLock = () =>
  navigator.locks.request('fixture-lock', () => gateway.request('run.list'));
