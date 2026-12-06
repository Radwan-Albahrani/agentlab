// Which companion a T3 chat speaks for: a companion's chat (its bot's, or a Docket mention run's) is granted to the
// companion as it starts, so the Docket tools it is offered are the companion's; any other chat is the agent's own.
import { eq } from 'drizzle-orm';
import { bridgedThreads, grants, type RunsDb } from '../db/index.ts';

export const GRANT_WAIT_MS = 20_000; // below Claude Code's MCP start timeout

// While a companion's chat starts, a chat with no grant yet waits for it (grantOf), so the new chat never sees the
// agent's own tools first.
export class Grants {
  private readonly db: RunsDb;
  private pending = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(db: RunsDb) {
    this.db = db;
  }

  async granting<T>(start: () => Promise<T>): Promise<T> {
    this.pending += 1;
    try {
      return await start();
    } finally {
      this.pending -= 1;
      if (this.pending === 0) {
        for (const wake of this.waiters.splice(0)) wake();
      }
    }
  }

  // For good: a reply in its thread goes on in the same chat.
  grant(thread: string, companionId: string, at: number): void {
    this.db
      .insert(grants)
      .values({ thread, companion: companionId, at })
      .onConflictDoUpdate({ target: grants.thread, set: { companion: companionId, at } })
      .run();
  }

  private stored(thread: string): string | undefined {
    return this.db.select().from(grants).where(eq(grants.thread, thread)).get()?.companion;
  }

  // Whether a companion started chat `thread` through the bridge, granted or not (one with no record gets no grant).
  bridged(thread: string): boolean {
    return this.db.select().from(bridgedThreads).where(eq(bridgedThreads.thread, thread)).get() !== undefined;
  }

  // The companion id chat `thread` speaks for; '' for the agent's own chats; undefined while a companion's chat is
  // still starting past waitMs (the caller then gets no tools).
  async grantOf(thread: string, waitMs = GRANT_WAIT_MS): Promise<string | undefined> {
    if (!thread) return '';
    const found = this.stored(thread);
    if (found !== undefined) return found;
    if (this.pending > 0) {
      const settled = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          resolve(false);
        }, waitMs);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      const after = this.stored(thread);
      if (after !== undefined) return after;
      if (!settled) return undefined;
    }
    return '';
  }
}
