// The package-file dedupe as part of a run: one shape held at a time, the slow part last, and not repeated by a run that
// starts over.
import { describe, expect, mock, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupCachesService } from '#backend/src/features/cleanup/caches.service.ts';
import type { CleanupDedupe } from '#backend/src/features/cleanup/dedupe.service.ts';
import { CleanupLeftoversService } from '#backend/src/features/cleanup/leftovers.service.ts';
import { CleanupLogService } from '#backend/src/features/cleanup/log.service.ts';
import { CleanupProcsService } from '#backend/src/features/cleanup/procs.service.ts';
import { CleanupScanService } from '#backend/src/features/cleanup/scan.service.ts';
import { CleanupService } from '#backend/src/features/cleanup/service.ts';
import { CleanupTidyService } from '#backend/src/features/cleanup/tidy.service.ts';
import { groups, SHARED_FOR_MS, type PackageFile } from '#backend/src/features/cleanup/utils/dedupe.ts';
import { CleanupWalkService } from '#backend/src/features/cleanup/walk.service.ts';
import { failing } from '#backend/src/core/errors.ts';
import { StacksInventoryService } from '#backend/src/features/stacks/inventory.service.ts';
import { StorageDisksService } from '#backend/src/features/storage/disks.service.ts';
import {
  fakeHost,
  NO_CHATS,
  NO_COPIES,
  NO_SCRATCH,
  NO_SESSIONS,
  worktreesAnswer,
  type Fake,
} from '#tests/backend/support/host/helpers.ts';

test('only the files of one shape are held at a time', async () => {
  let read = 0;
  async function* files(): AsyncGenerator<PackageFile> {
    for (let shape = 0; shape < 1000; shape += 1) {
      for (const copy of [1, 2, 3]) {
        read = await Promise.resolve(read + 1);
        const inode = `${shape}-${copy}`;
        yield { path: `/w/${inode}`, size: shape, shape: String(shape), inode, nlink: 1, mtime: 0 };
      }
    }
  }
  let seen = 0;
  for await (const group of groups(files(), 2 * HOUR_MS)) {
    seen += 1;
    expect(group.inodes.size).toBe(3);
    expect(read).toBeLessThanOrEqual(3 * seen + 1); // handed over at the first file of the next shape
  }
  expect(seen).toBe(1000);
});

// An agent that is running, with a Docker that has nothing to say.
function running(): Fake {
  const fake = fakeHost();
  const [sara] = fake.cfg.agents;
  if (!sara) throw new Error('no agent');
  fake.cfg.agents = [sara];
  mkdirSync(`${sara.path}/workspace`, { recursive: true });
  fake.answer = (cmd) => {
    const line = cmd.join(' ');
    if (line.startsWith('docker ps -q')) return { code: 0, out: 'c1' };
    if (line.endsWith('/api/t3/worktrees')) return worktreesAnswer({});
    return { code: 0, out: '' };
  };
  return fake;
}

// The cleanup's parts as a new process makes them.
function tidyOf(fake: Fake, dedupe: CleanupDedupe['dedupe']) {
  const walk = CleanupWalkService.make();
  return CleanupTidyService.make(
    fake.host,
    CleanupProcsService.make(fake.host),
    CleanupScanService.make(fake.host, walk),
    CleanupCachesService.make(walk),
    { dedupe, share: () => Effect.succeed(false) },
    CleanupLogService.make(fake.host),
    StacksInventoryService.make(),
    StorageDisksService.make(),
    NO_SCRATCH,
    NO_COPIES,
    NO_SESSIONS,
    NO_CHATS,
  );
}

// One run's sharing for the first agent, by a process of its own.
async function share(fake: Fake, dedupe: CleanupDedupe['dedupe']) {
  const [agent] = fake.cfg.agents;
  if (!agent) throw new Error('no agent');
  const tidied = await Effect.runPromise(tidyOf(fake, dedupe).tidy(agent, false));
  if (!tidied.share) throw new Error('nothing to share');
  return Effect.runPromise(tidied.share);
}

describe('sharing identical package files', () => {
  test('a run that starts over skips what finished lately, and does it again later', async () => {
    const fake = running();
    const dedupe = mock(() => Effect.succeed<[number, number]>([2, 2 * 8192]));
    expect((await share(fake, dedupe)).lines).toEqual(['sara: shared 2 identical package files (0.0 GB)']);
    const again = await share(fake, dedupe);
    expect(dedupe).toHaveBeenCalledTimes(1);
    expect(again.items.map((i) => [i.name, i.outcome, i.why])).toEqual([
      ['identical package files', 'skipped', 'shared 0 h ago'],
    ]);
    fake.host.store.dump('dedupe.json', { sara: Date.now() - SHARED_FOR_MS });
    await share(fake, dedupe);
    expect(dedupe).toHaveBeenCalledTimes(2);
  });

  test('one that did not finish is said, and tried again by the next run', async () => {
    const fake = running();
    const dedupe = mock(() => Effect.fail(failing('cleanup')('no space left')));
    const got = await share(fake, dedupe);
    expect(got.items.map((i) => [i.outcome, i.why])).toEqual([['failed', 'no space left']]);
    await share(fake, dedupe);
    expect(dedupe).toHaveBeenCalledTimes(2);
  });

  test('it comes after everything quicker, and the disks are trimmed before it and after it', async () => {
    const fake = fakeHost();
    const order: string[] = [];
    const cleanup = CleanupService.make(
      fake.host,
      {
        tidy: (a) =>
          Effect.sync(() => {
            order.push(`tidy ${a.id}`);
            const share = Effect.sync(() => {
              order.push(`share ${a.id}`);
              return { lines: [`${a.id}: shared`], freed: 2, items: [] };
            });
            return { lines: [], freed: 1, items: [], share };
          }),
        trim: () =>
          Effect.sync(() => {
            order.push('trim');
            return [];
          }),
        compact: () => Effect.succeed(''),
      },
      { pruneTrees: () => Effect.succeed([]), tidy: () => Effect.succeed([]) },
      {
        ...CleanupLeftoversService.make(fake.host),
        all: () =>
          Effect.sync(() => {
            order.push('leftovers');
            return [];
          }),
      },
      CleanupLogService.make(fake.host),
      NO_SCRATCH,
      NO_COPIES,
      NO_SESSIONS,
      NO_CHATS,
    );
    const done = await Effect.runPromise(cleanup.run(false));
    expect(order.slice(2)).toEqual(['leftovers', 'trim', 'share sara', 'share idris', 'trim']);
    expect(done.freed).toBe(6);
  });
});
