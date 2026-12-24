// A pull request review asked for in a T3 chat (the `review-pr` command), answered by the agent's Accounts app.
import { z } from 'zod';
import { call } from './rpc.ts';

const Said = z.object({ text: z.string() }); // what the command prints

export const chatReviewOwner = {
  // the review of a PR, ready to start: its brief written, and how to start the chat that does it. cwd: the asking
  // chat's folder, whose checkout the review uses when it is the PR's repository
  brief: call({
    method: 'POST',
    path: '/api/review/brief',
    input: z.object({ pr: z.string(), cwd: z.string() }),
    output: Said,
  }),
  // the finished review of the PR at `head`, posted as the person the agent is signed in to GitHub as
  post: call({
    method: 'POST',
    path: '/api/review/post',
    input: z.object({ pr: z.string(), head: z.string() }),
    output: Said,
  }),
};
