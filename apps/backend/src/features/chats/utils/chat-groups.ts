// The groups of the owner's list that the chats agentlab opens for itself or for a companion share.
import type { T3Client } from '@agentlab/t3';
import { Effect } from 'effect';

// what a T3 with no chat of the kind in a group yet gets: one id each, so chats opened at the same moment land in the
// same one
export const REVIEWS_GROUP = { id: '1b0b6c98-de7e-4321-9d65-861e036ce747', name: 'Reviews' };
export const COMPANION_TASKS_GROUP = { id: '7c2f4e0a-93b6-4d1f-8a57-2e6b0d9c4f18', name: 'Companion tasks' };
export const DOCKET_GROUP = { id: 'c4a9d1b7-5e08-4f62-9b3d-a81f6c27e053', name: 'Docket' };

// Best effort and aside, so a T3 that refuses groups, or is slow to take one, never holds up or fails the chat.
const aside = (join: Effect.Effect<void, unknown>): Effect.Effect<void> =>
  Effect.asVoid(Effect.forkDetach(Effect.ignore(join)));

// A review chat just opened, put with the other review chats (`beside`), whatever group their owner keeps them in.
export function joinReviews(t3: T3Client, thread: string, beside: readonly string[]): Effect.Effect<void> {
  return aside(t3.joinGroup(thread, beside, REVIEWS_GROUP));
}

// A companion's tasks and Docket's issues are about anything: one its owner sorted into a group of theirs takes no later
// one along, so only `group` itself is joined, under the name it has now.
export function joinGroup(
  t3: T3Client,
  thread: string,
  beside: readonly string[],
  group: typeof DOCKET_GROUP,
): Effect.Effect<void> {
  return aside(Effect.flatMap(t3.groupAmong(beside, group.id), (found) => t3.group(thread, found ?? group)));
}
