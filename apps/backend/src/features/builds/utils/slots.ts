// At most `n` transfers at once, in the order they asked.
export function slotsOf(n: number): <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T> {
  let free = n;
  const queue: (() => void)[] = [];
  const done = (): void => {
    const next = queue.shift();
    if (next) next();
    else free++;
  };
  return (work, signal) =>
    new Promise((resolve, reject) => {
      const go = (): void => {
        if (signal.aborted) {
          done();
          reject(signal.reason as Error);
          return;
        }
        work().then(resolve, reject).finally(done);
      };
      if (free > 0) {
        free--;
        go();
      } else queue.push(go);
    });
}
