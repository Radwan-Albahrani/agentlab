// agentlab-local's words as Zod, for what it reads back (its saved setup); the plain values are in local-rules.ts.
import { z } from 'zod';
import { CONNECTOR_NAME, LOCAL_LEVELS, LOCAL_WAYS } from './local-rules.ts';

export * from './local-rules.ts';

export const LocalLevelSchema = z.enum(LOCAL_LEVELS);
export const LocalWaySchema = z.enum(LOCAL_WAYS);

export const ConnectorLinkSchema = z.object({
  name: z.string().regex(CONNECTOR_NAME),
  url: z.url({ protocol: /^https?$/ }),
  token: z.string().regex(/^[!-~]{16,4096}$/),
});
