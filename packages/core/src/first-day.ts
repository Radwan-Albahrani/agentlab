// A new person's first day, as their agent's Accounts app answers for it (the owner's alone): the repositories their
// GitHub sign-in reaches, adding some (cloned into the workspace, made T3 projects), and what is left to set up.
import { z } from 'zod';

export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
export const MOST_AT_ONCE = 50;
export const REVIEWS_TO_LEARN = 3; // old reviews a repository needs before a QA kit is offered

export const ADD_STATES = ['queued', 'cloning', 'failed', 'done'] as const;
export type AddState = (typeof ADD_STATES)[number];

export const RepoAdding = z.object({
  repo: z.string(), // owner/name
  state: z.enum(ADD_STATES),
  why: z.string(), // why it failed ('' otherwise)
});
export type RepoAdding = z.infer<typeof RepoAdding>;

export const AgentRepo = z.object({
  repo: z.string(),
  private: z.boolean(),
  // done: a T3 project; cloned: in the workspace, not a project yet; else as it is being added
  state: z.enum(['none', 'cloned', ...ADD_STATES]),
});
export type AgentRepo = z.infer<typeof AgentRepo>;

export const AgentRepos = z.object({
  github: z.boolean(), // the agent is signed in to GitHub
  repos: z.array(AgentRepo), // most recently pushed first
  why: z.string(), // why they could not be listed ('' otherwise)
});
export type AgentRepos = z.infer<typeof AgentRepos>;

export const RepoAdd = z.object({ repos: z.array(z.string().max(200).regex(REPO_NAME)).min(1).max(MOST_AT_ONCE) });

// a repository a QA kit can be offered for, or is being made for
export const KitOffer = z.object({
  repo: z.string(),
  reviews: z.number().int(),
  making: z.boolean(),
  why: z.string(), // why the last one failed ('' otherwise)
});
export type KitOffer = z.infer<typeof KitOffer>;

export const AgentFirstDay = z.object({
  github: z.boolean(),
  projects: z.number().int(), // T3 projects with a GitHub repository
  adding: z.array(RepoAdding),
  kits: z.array(KitOffer),
});
export type AgentFirstDay = z.infer<typeof AgentFirstDay>;
