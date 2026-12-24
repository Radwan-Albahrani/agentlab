// Home's first day card: the steps left for the signed-in person, about their own agent only.
import { z } from 'zod';
import { AgentRepos, KitOffer, RepoAdding } from './first-day.ts';

export const FIRST_DAY_STEPS = ['repos', 'notifications', 'qa'] as const;
export type FirstDayStep = (typeof FIRST_DAY_STEPS)[number];

export const FirstDay = z.object({
  agent: z.string(), // '' : nothing to show
  // null: done or skipped
  repos: z.object({ github: z.boolean(), adding: z.array(RepoAdding) }).nullable(),
  notifications: z
    .object({
      device: z.boolean(), // some device of theirs gets web push
      iphone: z.boolean().nullable(), // their iPhone is linked; null: this hub has no iPhone pushes
    })
    .nullable(),
  qa: z.object({ kits: z.array(KitOffer) }).nullable(),
});
export type FirstDay = z.infer<typeof FirstDay>;

export const HubRepos = AgentRepos;
export type HubRepos = z.infer<typeof HubRepos>;
