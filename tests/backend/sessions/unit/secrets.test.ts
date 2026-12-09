// The gate's secrets: the files agentctl writes, trimmed, read again when one changes, and none set without a folder.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretsService } from '#backend/src/features/sessions/index.ts';
import { Secrets } from '#backend/src/features/sessions/secrets.service.ts';

const dirs: string[] = [];
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'gate-secrets-'));
  dirs.push(folder);
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const through = <A>(secrets: Secrets | undefined, use: (s: SecretsService['Service']) => A): A =>
  Effect.runSync(Effect.map(Effect.service(SecretsService), use).pipe(Effect.provide(SecretsService.layer(secrets))));

describe('gate secrets', () => {
  test('a secret is read trimmed and again when its file changes; ready needs all three', () => {
    const secrets = new Secrets(folder);
    expect(secrets.get('key')).toBe('');
    writeFileSync(join(folder, 'session.key'), 'one\n');
    expect(secrets.get('key')).toBe('one');
    writeFileSync(join(folder, 'session.key'), 'two-longer');
    expect(secrets.get('key')).toBe('two-longer');
    expect(secrets.ready()).toBe(false);
    writeFileSync(join(folder, 'oidc-client-id'), 'id');
    writeFileSync(join(folder, 'oidc-client-secret'), 'secret');
    expect(secrets.ready()).toBe(true);
    expect(secrets.live()).toBe(false);
    writeFileSync(join(folder, 'https-live'), '');
    expect(secrets.live()).toBe(true);
  });

  test('the service answers from the folder, and without one nothing is set', () => {
    writeFileSync(join(folder, 'session.key'), 'k');
    expect(through(new Secrets(folder), (s) => [s.get('key'), s.ready(), s.live()])).toEqual(['k', false, false]);
    expect(through(undefined, (s) => [s.get('key'), s.ready(), s.live()])).toEqual(['', false, false]);
  });
});
