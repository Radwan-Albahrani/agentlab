import { expect, test } from 'vitest';
import { size } from './AgentTile';

test('a Docker size reads in the largest unit it fills', () => {
  expect(size('27285m')).toEqual(['26.6', 'GB']);
  expect(size('8g')).toEqual(['8', 'GB']);
  expect(size('512m')).toEqual(['512', 'MB']);
  expect(size('2048m')).toEqual(['2', 'GB']);
  expect(size('1536k')).toEqual(['1.5', 'MB']);
});
