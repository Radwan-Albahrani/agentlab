import { describe, expect, test } from 'bun:test';
import { Actor, canMove, handlesIn, IDENTIFIER, roleAtLeast, Stage, STAGES } from './model.ts';

describe('roles', () => {
  test('owner covers member covers viewer, and no role covers nothing', () => {
    expect(roleAtLeast('owner', 'member')).toBe(true);
    expect(roleAtLeast('member', 'member')).toBe(true);
    expect(roleAtLeast('viewer', 'member')).toBe(false);
    expect(roleAtLeast(undefined, 'viewer')).toBe(false);
  });
});

describe('pipeline stages', () => {
  test('every move leads to a known stage', () => {
    for (const next of Object.values(STAGES)) for (const to of next) expect(Stage.safeParse(to).success).toBe(true);
  });

  test('a run merges only after merge_ok, and a stopped or failed run can only be queued again', () => {
    expect(canMove('reviewing', 'merging')).toBe(false);
    expect(canMove('merge_ok', 'merging')).toBe(true);
    expect(canMove('stopped', 'working')).toBe(false);
    expect(canMove('failed', 'queued')).toBe(true);
  });
});

describe('actors', () => {
  test('a person by email (normalised), an agent by id, optionally in a companion role', () => {
    expect(Actor.parse({ kind: 'person', email: ' Sara@Example.com ' })).toEqual({
      kind: 'person',
      email: 'sara@example.com',
    });
    expect(Actor.parse({ kind: 'agent', agent: 'sara', companion: 'reviewer' }).kind).toBe('agent');
    expect(Actor.safeParse({ kind: 'agent', agent: 'Sara' }).success).toBe(false);
    expect(Actor.safeParse({ kind: 'person', email: 'not an address' }).success).toBe(false);
  });
});

describe('mentions', () => {
  test('handles in order, once, without trailing dots, never inside emails, paths or code-like words', () => {
    expect(handlesIn('@Sara and @rev, then @sara again. Ask @ali.')).toEqual(['sara', 'rev', 'ali']);
    expect(handlesIn('mail me at me@example.com or see src/@types and x@y')).toEqual([]);
  });

  test('as the Python board read them: any script’s letters are word characters, a trailing dash stays', () => {
    expect(handlesIn('é@omar')).toEqual([]);
    expect(handlesIn('@sára hello')).toEqual(['sára']);
    expect(handlesIn('end with @dash- and @dots...')).toEqual(['dash-', 'dots']);
  });

  test('identifiers are a board key and a number', () => {
    expect(IDENTIFIER.test('ENG-12')).toBe(true);
    expect(IDENTIFIER.test('eng-12')).toBe(false);
  });
});
