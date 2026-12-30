// What T3 says of the chats stopped by what clears by itself.
import { z } from 'zod';

// One stopped chat, as T3's `limited` read lists it (epoch ms). why: a usage limit (the default), a busy model, an
// expired sign-in or a lost connection (offline, with the helpers the same cut stopped).
export interface Stopped {
  thread: string;
  title: string;
  run: string;
  stopped: number;
  resets_at: number | null;
  why?: 'limit' | 'retry' | 'signin' | 'offline';
  helpers?: string[] | undefined;
}

const Limited = z.array(
  z.object({
    thread: z.string(),
    title: z.string().catch(''),
    run: z.string(),
    stopped: z.number(),
    resets_at: z.number().nullable().catch(null),
    why: z.enum(['limit', 'retry', 'signin', 'offline']).default('limit'),
    helpers: z.array(z.string()).optional().catch(undefined),
  }),
);

// The stopped chats in what T3 said; undefined when it said nothing readable.
export function stoppedIn(said: unknown): Stopped[] | undefined {
  const parsed = Limited.safeParse(said);
  return parsed.success ? parsed.data : undefined;
}

// {run: why its chat is settled} in what T3 said; undefined when it said nothing readable.
export function settledIn(said: unknown): Record<string, string> | undefined {
  const parsed = z.record(z.string(), z.string()).safeParse(said);
  return parsed.success ? parsed.data : undefined;
}
