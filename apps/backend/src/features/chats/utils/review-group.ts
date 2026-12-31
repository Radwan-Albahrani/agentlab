// The group of the owner's list that review chats share, the ones agentlab opens for itself or for a companion.
import type { T3Client } from '@agentlab/t3';
import { Effect } from 'effect';

// what a T3 with no grouped review chat yet gets: one id, so chats opened at the same moment land in the same one
export const REVIEWS_GROUP = { id: '1b0b6c98-de7e-4321-9d65-861e036ce747', name: 'Reviews' };

// A review chat just opened, put with the other review chats (`beside`): best effort and aside, so a T3 that refuses
// groups, or is slow to take one, never holds up or fails the review.
export function joinReviews(t3: T3Client, thread: string, beside: readonly string[]): Effect.Effect<void> {
  return Effect.asVoid(Effect.forkDetach(Effect.ignore(t3.joinGroup(thread, beside, REVIEWS_GROUP))));
}
