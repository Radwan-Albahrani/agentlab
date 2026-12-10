// A computer an agent uses through agentlab-local, as <data>/computers/<agent>.json keeps it: the token its connector and
// the relay share, its pairing code while one waits, and the quick-tunnel address it last reported.
import { z } from 'zod';
import { COMPUTER_ID } from '@agentlab/core/local-rules';
import { ComputerToken } from '@agentlab/core/local';

export const Stored = z.object({
  id: z.string().regex(COMPUTER_ID),
  agent: z.string(),
  paired: z.boolean(), // a computer redeemed a code: until then the token is only the hub's
  name: z.string().default(''),
  token: ComputerToken,
  url: z.string().default(''), // the quick tunnel it last reported, without a path
  seen: z.number().default(0),
  why: z.string().default(''),
  pairing: z.object({ code: z.string(), expires: z.number() }).nullable().default(null),
});
export type Stored = z.infer<typeof Stored>;
