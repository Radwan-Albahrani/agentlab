// A call that starts `run` and doesn't wait for it: asked while it is under way, it runs once more after, never twice
// at once. `run` handles its own errors.
export function unwaited(run: () => Promise<unknown>): () => void {
  let going = false;
  let again = false;
  const go = (): void => {
    going = true;
    again = false;
    void run().finally(() => {
      going = false;
      if (again) go();
    });
  };
  return () => {
    if (going) again = true;
    else go();
  };
}
