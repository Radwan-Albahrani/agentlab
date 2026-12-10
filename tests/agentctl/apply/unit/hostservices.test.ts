// What apply does about the host's own units: the watcher and throttle restart when they started before their code
// last changed, or by the reload an update or a full apply runs. Ported from cli/tests/test_updates.py.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { lstatSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { Config } from '#agentctl/src/core/config.ts';
import { Steps } from '#agentctl/src/core/steps.ts';
import * as util from '#agentctl/src/core/util.ts';
import { OUT, Plan, Util, type UtilApi } from '#agentctl/src/core/util.ts';
import { edge } from '#agentctl/src/core/utils/edge.ts';
import { ApplyCommand } from '#agentctl/src/features/apply/command.ts';
import { ApplyFilesService } from '#agentctl/src/features/apply/files.service.ts';
import { ApplyHostService } from '#agentctl/src/features/apply/host.service.ts';
import { ApplyKeysService } from '#agentctl/src/features/apply/keys.service.ts';
import * as storagegc from '#agentctl/src/features/safeguards/utils/storagegc.ts';
import {
  StacksBuilderService,
  StacksChannelsService,
  StacksQueueFoldersService,
} from '#agentctl/src/features/stacks/index.ts';
import { CLUSTER } from '#tests/agentctl/support/stack.ts';
import { quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith } from '#tests/agentctl/support/updates.ts';

afterEach(() => {
  quiet();
});

describe('HostServices', () => {
  async function restarts(changed: number): Promise<string[]> {
    quiet();
    const started: Record<string, string> = { 'agentlab-watch.service': '@1000', 'agentlab-throttle.service': '@3000' };
    const calls: string[][] = [];
    const fake = utilWith({
      run: fakeRun((cmd) => [0, cmd[1] === 'show' ? (started[cmd.at(-1) ?? ''] ?? '') : ''], calls),
    });
    await edge.promise(ApplyHostService.make(fake).hostServices(new Plan(false, fake), changed));
    return calls.filter((c) => c[1] === 'restart').map((c) => c.at(-1) ?? '');
  }

  test('only services older than their code restart', async () => {
    expect(await restarts(2000)).toEqual(['agentlab-watch.service']);
    expect(await restarts(500)).toEqual([]);
  });

  test('the code time is the newest source file, tests and dependencies left out', () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/watch/node_modules`, { recursive: true });
      mkdirSync(`${d}/watch/test`, { recursive: true });
      const files: [string, number][] = [
        ['cluster.ts', 100],
        ['watch/store.ts', 200],
        ['watch/store.test.ts', 700],
        ['watch/test/fake.ts', 800],
        ['watch/node_modules/x.ts', 900],
      ];
      for (const [name, t] of files) {
        writeFileSync(`${d}/${name}`, '');
        utimesSync(`${d}/${name}`, t, t);
      }
      expect(edge.sync(ApplyHostService.make(Util.make()).codeChangedAt([d]))).toBe(200);
    } finally {
      done();
    }
  });

  test('in a release, the switch to it is the code change: git archive gives every file the commit time', () => {
    const [d, done] = tempDir();
    try {
      const host = ApplyHostService.make(Util.make());
      mkdirSync(`${d}/rel/abc-none`, { recursive: true });
      symlinkSync('abc-none', `${d}/rel/current`);
      const switched = lstatSync(`${d}/rel/current`).mtimeMs / 1000;
      expect(edge.sync(host.releaseSwitchedAt(`${d}/rel/current`, `${d}/rel/abc-none`))).toBe(switched);
      expect(edge.sync(host.releaseSwitchedAt(`${d}/rel/current`, d))).toBeNull(); // a development checkout
      expect(edge.sync(host.releaseSwitchedAt(`${d}/nowhere`, d))).toBeNull();
    } finally {
      done();
    }
  });

  // A dry apply with the host units running since long before the code: what the file times would restart. The code
  // that is not on Effect yet runs through the core's `run`, so one fake answers all of it.
  async function dryApply(inPlace: boolean, only: string[] | null, released: boolean): Promise<string[]> {
    const [d, done] = tempDir();
    try {
      quiet();
      const path = `${d}/cluster.toml`;
      writeFileSync(path, CLUSTER.replace('{data}', d));
      const run = spyOn(util, 'run').mockImplementation((cmd) => {
        if (cmd[0] !== 'systemctl') return [1, ''];
        return [0, cmd[1] === 'show' ? '@1' : ''];
      });
      spyOn(storagegc.host, 'df').mockReturnValue(null);
      try {
        const live: UtilApi = {
          ...Util.make(),
          run: (cmd, opts) =>
            Effect.try({ try: () => util.run(cmd, opts), catch: (e) => e as util.Failed | util.TimeoutExpired }),
        };
        const stacks = stacksOver(live);
        const update = updatesWith({
          util: live,
          deploy: stacks.deploy,
          health: stacks.health,
          images: { ...stacks.images, absent: () => Effect.succeed([]) },
          pins: stacks.pins,
          layout: stacks.layout,
          render: stacks.render,
          reload: {
            currentRelease: () => Effect.succeed(released ? { dir: d, name: 'abc-none' } : null),
            reload: () => Effect.succeed({ host: [], restarted: [], recorded: [], containers: [] }),
          },
        });
        const keys = ApplyKeysService.make(live);
        const apply = ApplyCommand.make(
          live,
          Config.make(live),
          Steps.make(true),
          ApplyFilesService.make(live, keys),
          keys,
          ApplyHostService.make(live),
          StacksBuilderService.make(live),
          StacksChannelsService.make(live),
          stacks.deploy,
          stacks.health,
          { ...stacks.images, absent: () => Effect.succeed([]) },
          StacksQueueFoldersService.make(live),
          stacks.render,
          update.reload,
          update.rollout,
        );
        const cfg = await edge.promise(Config.make(live).load(path));
        await edge.promise(apply.apply(cfg, path, true, null, false, only && new Set(only), false, inPlace));
      } finally {
        run.mockRestore();
      }
      return OUT.changes.map((c) => c.change).filter((c) => c.startsWith('restart agentlab-'));
    } finally {
      done();
    }
  }

  const BOTH = [
    'restart agentlab-watch.service onto its new code',
    'restart agentlab-throttle.service onto its new code',
  ];

  test('a standalone apply with `only` restarts the host units by file times: it has no reload', async () => {
    expect(await dryApply(true, ['sara'], true)).toEqual(BOTH);
  });

  test('a standalone apply with no release restarts the host units by file times: it has no reload', async () => {
    expect(await dryApply(true, null, false)).toEqual(BOTH);
  });

  test('a full standalone apply leaves the host units to its own reload, which restarts them by their code key', async () => {
    expect(await dryApply(true, null, true)).toEqual([]);
  });

  test("an update's apply leaves the host units to the reload the update runs, whatever it has", async () => {
    expect(await dryApply(false, null, false)).toEqual([]);
  });
});
