// Which of our images an update builds.
import { describe, expect, test } from 'bun:test';
import { needed } from '../src/images.ts';
import { BASE, resolve } from './helpers.ts';

describe('needed', () => {
  test("a companion gets the channels image built: it talks through its person's channels service", () => {
    const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
    expect(cfg.channels).toEqual([]);
    expect(needed(cfg)).toContain('channels');
  });

  test('without companions there is no channels image to build', () => {
    expect(needed(resolve(BASE))).not.toContain('channels');
  });
});
