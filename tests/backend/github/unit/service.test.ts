import { afterEach, expect, test } from 'bun:test';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { App, GithubSecrets, GithubService } from '#backend/src/features/github/index.ts';

const KEY = 'not a real key: the client only signs when it calls GitHub';
const runtimes: ManagedRuntime.ManagedRuntime<GithubService, never>[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

function serve(secrets: { id: string; key: string }) {
  const layer = GithubService.layer.pipe(
    Layer.provide(Layer.succeed(GithubSecrets, { appId: () => secrets.id, appKey: () => secrets.key })),
  );
  const runtime = ManagedRuntime.make(layer);
  runtimes.push(runtime);
  return {
    app: () => runtime.runSync(Effect.flatMap(Effect.service(GithubService), (github) => github.app)),
    status: () => runtime.runSync(Effect.map(Effect.service(GithubService), (github) => ({ ...github.status }))),
  };
}

test('without the App set up there is no client, and the status says so', () => {
  const github = serve({ id: '', key: '' });
  expect(github.app()).toBeNull();
  expect(github.status()).toMatchObject({ ready: false, error: 'not set up' });
});

test('the client is built once from the secrets and again when they change', () => {
  const secrets = { id: '123', key: KEY };
  const github = serve(secrets);
  const first = github.app();
  expect(first).toBeInstanceOf(App);
  expect(github.app()).toBe(first);
  secrets.id = '456';
  expect(github.app()).not.toBe(first);
});
