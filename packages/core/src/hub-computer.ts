// Hub -> web app: the "Connect your computer" sheet (GET /api/agents/:id/computer). The relay's own words with the
// computer (pairing, reports) are in local.ts.
import { z } from 'zod';

export const ComputerPage = z.object({
  relay: z.string(), // the hub's public relay address; '' when this hub has none (the sheet says so)
  // waiting for the command to be run: the code it carries, and when it stops working (epoch seconds)
  pairing: z.object({ code: z.string(), expires: z.number() }).nullable(),
  computer: z
    .object({
      name: z.string(),
      address: z.string(), // the connector address: the relay's, never the tunnel's
      token: z.string(),
      online: z.boolean(), // it reported within the last few minutes
      seen: z.number().nullable(), // its last report (epoch seconds)
      why: z.string(), // what its last check through the relay found wrong; '' when it works
    })
    .nullable(),
});
export type ComputerPage = z.infer<typeof ComputerPage>;
