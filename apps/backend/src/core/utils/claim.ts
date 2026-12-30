// The tasks' pass and the reviews' pass run side by side, but never both on one task: whichever finds the other on it
// leaves it for its own next pass.
const inHand = new Set<string>();

// Runs `fn` with task `k` in hand; not at all while it is in hand already.
export async function claim(k: string, fn: () => Promise<unknown>): Promise<void> {
  if (inHand.has(k)) return;
  inHand.add(k);
  try {
    await fn();
  } finally {
    inHand.delete(k);
  }
}
