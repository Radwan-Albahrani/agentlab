// How a route answers: the hub tells a refusal as the person's own (a Refusal), and Docket by the status of its tag.
import { CallError } from '@agentlab/core';
import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { answered, answeredWith, Refusal } from '#backend/src/utils/answer.ts';

class NotFound {
  readonly _tag = 'NotFound';
  readonly message = 'no such board';
}

class Taken {
  readonly _tag = 'Taken';
  readonly message = 'that handle is taken';
}

test('the hub gets the value, or a Refusal with the failure in words', async () => {
  expect(await answered('test.ok', Effect.succeed(3))).toBe(3);
  const refused = await answered('test.refused', Effect.fail(new NotFound())).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(Refusal);
  expect(refused).toMatchObject({ message: 'no such board' });
});

test('Docket gets the status of the failure tag', async () => {
  const statuses = { NotFound: 404, Taken: 409 };
  expect(await answeredWith('test.ok', Effect.succeed('fine'), statuses)).toBe('fine');
  const out = await answeredWith('test.taken', Effect.fail<NotFound | Taken>(new Taken()), statuses).catch(
    (e: unknown) => e,
  );
  expect(out).toBeInstanceOf(CallError);
  expect(out).toMatchObject({ status: 409, message: 'that handle is taken' });
});
