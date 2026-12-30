// A call that starts `run` and doesn't wait for it: asked while it is under way, it runs once more after, never twice
// at once. `run` handles its own errors.
export function unwaited(run: () => Promise<unknown>): () => void {
  let going = false;
  let again = false;
  const go = async (): Promise<void> => {
    going = true;
    try {
      do {
        again = false;
        await run();
      } while (again);
    } finally {
      going = false;
    }
  };
  return () => {
    if (going) again = true;
    else void go();
  };
}
