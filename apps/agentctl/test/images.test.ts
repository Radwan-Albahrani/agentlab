// Which of our images an update builds.
import { describe, expect, test } from 'bun:test';
import { needed } from '../src/images.ts';
import { BASE, resolve } from './helpers.ts';

function withCompanion(apps: string[]): string {
  const listed = apps.map((a) => `"${a}"`).join(', ');
  return `${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\napps = [${listed}]\n`;
}

describe('needed', () => {
  test('a companion still running its own chat apps gets the channels image built, ready for its move', () => {
    const cfg = resolve(withCompanion(['whatsapp', 'slack']));
    expect(cfg.channels).toEqual([]);
    expect(needed(cfg)).toContain('channels');
  });

  test('without companions there is no channels image to build', () => {
    expect(needed(resolve(BASE))).not.toContain('channels');
  });
});
