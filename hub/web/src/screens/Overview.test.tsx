import { describe, expect, test } from 'vitest';
import type { Event } from '../api/types';
import { notable } from './Overview';

const ev = (at: number, kind: string, ok: boolean): Event => ({ at, kind, title: kind, ok, source: 'server' });

describe('what Home calls worth seeing', () => {
  test('a failure a later run of the same kind put right is not, one still standing is', () => {
    const all = [ev(3, 'deps', true), ev(2, 'deps', false), ev(1, 'backup', false)]; // newest first
    expect(all.filter(notable).map((e) => e.kind)).toEqual(['backup']);
  });
});
