import { ClosedError } from "./errors.ts";

export type Queue = {
  run<T>(work: () => Promise<T>): Promise<T>;
  close(work: () => Promise<void>): Promise<void>;
};

const settled = () => undefined;

export const createQueue = (): Queue => {
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new ClosedError());
    const result = tail.then(work);
    tail = result.then(settled, settled);
    return result;
  };
  return {
    run,
    close: (work) => {
      const closing = run(work);
      closed = true;
      return closing;
    },
  };
};
