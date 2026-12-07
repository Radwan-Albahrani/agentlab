import { describe, expect, test } from 'bun:test';
import { Changes, ChangeEvent, changes, etag } from './changes.ts';
import { ChannelId, CompanionId, IssueId, Ms, PersonId } from './ids.ts';

describe('ids and times', () => {
  test('an id is checked by its owner rule; display text never passes for one', () => {
    expect(IssueId.safeParse('01JF3Q9X0000000000000000').success).toBe(true);
    expect(IssueId.safeParse('').success).toBe(false);
    expect(CompanionId.safeParse('leafy').success).toBe(true);
    expect(CompanionId.safeParse('Leafy').success).toBe(false); // a display name
    expect(ChannelId.safeParse('work-slack').success).toBe(true);
    expect(ChannelId.safeParse('#general').success).toBe(false);
  });

  test('a person is their email, lower-cased', () => {
    expect(PersonId.parse('Sara@Example.com')).toBe(PersonId.parse('sara@example.com'));
    expect(PersonId.safeParse('sara').success).toBe(false);
  });

  test('a time is whole milliseconds', () => {
    expect(Ms.safeParse(1_800_000_000_000).success).toBe(true);
    expect(Ms.safeParse(1_800_000_000.5).success).toBe(false); // seconds with a fraction
  });
});

describe('the changes feed', () => {
  test('asks after a seq given as text, as a query string carries it', () => {
    expect(changes.changes.input.parse({ after: '41' })).toEqual({ after: 41 });
    expect(changes.changes.input.safeParse({ after: '-1' }).success).toBe(false);
  });

  test('answers topics and ids only, with the seq to ask after next', () => {
    const page = { seq: 42, items: [{ topic: 'issue', id: '01JF3Q9X' }], reset: false };
    expect(Changes.parse(page)).toEqual(page);
    expect(Changes.safeParse({ ...page, items: [{ topic: '', id: 'x' }] }).success).toBe(false);
    expect(ChangeEvent.parse({ seq: 42, topic: 'board', id: '', at: 1_800_000_000_000 })).toMatchObject({ seq: 42 });
  });

  test('an ETag is the seq', () => {
    expect(etag(42)).toBe('"42"');
  });
});
