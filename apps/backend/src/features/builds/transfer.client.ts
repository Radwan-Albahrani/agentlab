// Docket's own connection to an agent for a build's bytes (never the link: a big file would hold up its other calls),
// opened to the agent's Accounts app with its link key, as the link is.
import { readFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { buildDoor, DoorResult } from '@agentlab/core/builds';
import { KEY_HEADER } from '@agentlab/core/docket-link';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { BuildsFailed } from './errors.ts';
import { BuildsFilesClient, type Digest } from './files.client.ts';
import { BuildsOptions } from './utils/options.ts';

export const SIZE_HEADER = 'x-build-size';
export const SHA_HEADER = 'x-build-sha256';
const IDLE_MS = 60_000; // a transfer that moves nothing this long is cut

export class BuildsTransferClient extends Context.Service<
  BuildsTransferClient,
  {
    // the agent's file behind `ticket`, into `part`
    readonly pull: (agent: string, ticket: string, part: string, expected: Digest) => Effect.Effect<void, BuildsFailed>;
    // our file to the agent's `ticket`; fails unless the agent says it has all of it
    readonly push: (agent: string, ticket: string, path: string, digest: Digest) => Effect.Effect<void, BuildsFailed>;
    readonly tell: (agent: string, ticket: string, result: DoorResult) => Effect.Effect<void, BuildsFailed>;
  }
>()('agentlab/builds/BuildsTransferClient', {
  make: Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    const opts = yield* BuildsOptions;
    const files = yield* BuildsFilesClient;
    const failed = (error: unknown) => new BuildsFailed({ message: errorText(error) });

    // a request to the agent's door; `send` writes the body and ends it
    const open = (
      agent: string,
      ticket: string,
      method: 'GET' | 'PUT' | 'POST',
      headers: Record<string, string | number>,
      signal: AbortSignal,
      send?: (req: ReturnType<typeof request>) => Promise<unknown>,
    ): Effect.Effect<IncomingMessage, BuildsFailed> =>
      Effect.tryPromise({
        try: async () => {
          const found = cluster().agents.find((a) => a.id === agent);
          const key = (await readFile(join(opts.secrets, 'links', `${agent}.key`), 'utf8')).trim();
          const base = found && (opts.url?.(found) ?? `http://${found.hostname}:8790`);
          if (!base) return Promise.reject(new Error(`${agent} is not an agent of this cluster`));
          const path = buildDoor(ticket) + (method === 'POST' ? '/result' : '');
          const req = request(new URL(path, base), { method, headers: { ...headers, [KEY_HEADER]: key }, signal });
          req.setTimeout(IDLE_MS, () => req.destroy(new Error('the agent stopped answering')));
          const answer = new Promise<IncomingMessage>((resolve, reject) => {
            req.on('response', resolve);
            req.on('error', reject);
          });
          const sending = send ? send(req) : Promise.resolve(req.end());
          // a refusal answers before the body is through: the answer says why
          sending.catch((error: unknown) => req.destroy(error as Error));
          const res = await answer;
          if (res.statusCode !== 200) {
            res.resume();
            return Promise.reject(new Error(`the agent answered ${res.statusCode}`));
          }
          return res;
        },
        catch: failed,
      });

    const bodyOf = (res: IncomingMessage) =>
      Effect.tryPromise({
        try: async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk as Buffer);
          return DoorResult.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        },
        catch: failed,
      });

    return {
      pull: (agent, ticket, part, expected) =>
        Effect.acquireUseRelease(
          Effect.sync(() => new AbortController()),
          (cut) =>
            Effect.flatMap(open(agent, ticket, 'GET', {}, cut.signal), (res) =>
              files.receive(res, part, { ...expected, signal: cut.signal }),
            ),
          (cut) =>
            Effect.sync(() => {
              cut.abort();
            }),
        ),
      push: (agent, ticket, path, { size, sha256 }) =>
        Effect.acquireUseRelease(
          Effect.sync(() => new AbortController()),
          (cut) =>
            Effect.acquireUseRelease(
              files.reader(path),
              (from) =>
                Effect.gen(function* sending() {
                  const headers = {
                    'content-type': 'application/octet-stream',
                    'content-length': size,
                    [SIZE_HEADER]: size,
                    [SHA_HEADER]: sha256,
                  };
                  const res = yield* open(agent, ticket, 'PUT', headers, cut.signal, (req) =>
                    pipeline(from, req, { signal: cut.signal }),
                  );
                  const said = yield* bodyOf(res);
                  if (!said.ok) return yield* new BuildsFailed({ message: said.error });
                }),
              (from) => Effect.sync(() => from.destroy()),
            ),
          (cut) =>
            Effect.sync(() => {
              cut.abort();
            }),
        ),
      tell: (agent, ticket, result) =>
        Effect.acquireUseRelease(
          Effect.sync(() => new AbortController()),
          (cut) => {
            const body = JSON.stringify(result);
            const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
            return Effect.map(
              open(agent, ticket, 'POST', headers, cut.signal, (req) => Promise.resolve(req.end(body))),
              (res) => {
                res.resume();
              },
            );
          },
          (cut) =>
            Effect.sync(() => {
              cut.abort();
            }),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BuildsFilesClient.layer));
}
