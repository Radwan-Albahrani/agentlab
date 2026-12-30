// agentlab's build of the WhatsApp bridge: built when its pin or source changes, run in place of the upstream one, and
// never the reason a build fails.
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import {
  channels,
  StacksBuilderService,
  StacksImagesService,
  StacksPinsService,
  StacksRenderService,
} from '#agentctl/src/features/stacks/index.ts';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { Steps } from '#agentctl/src/core/steps.ts';
import { Treehash } from '#agentctl/src/core/treehash.ts';
import { Plan } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

const COMMIT = 'a'.repeat(40);
const POINTER = 'agentlab/gowa:bridge';
const PIN = Effect.runSync(StacksPinsService.make(utilWith()).versions()).images.gowa;

const cfg: Cluster = {
  ...resolve(BASE),
  channels: [{ id: 'sara-whatsapp', app: 'whatsapp', owner: 'sara', label: 'WhatsApp', attach: [] }],
};

// docker with the bridge images in `there` ({tag: [its label, the pin it was made of]}); a build fails with `broken`
function host(there: Record<string, [string, string]> = {}, broken = '') {
  const calls: string[][] = [];
  const fake = (cmd: string[]): [number, string] => {
    const [, what, sub] = cmd;
    if (what === 'image' && sub === 'inspect') {
      const image = cmd.at(-1) ?? '';
      if (!image.startsWith('agentlab/gowa:')) return [0, ''];
      const found = there[image];
      return found ? [0, found.join('\t')] : [1, 'no such image'];
    }
    if (what === 'buildx') return [0, JSON.stringify({ 'linux/amd64': { SLSA: { vcs: { revision: COMMIT } } } })];
    if (what === 'build' && cmd.includes(POINTER) && broken) return [1, broken];
    return [0, ''];
  };
  const util = utilWith({ run: fakeRun(fake, calls), runAsync: fakeRun(fake, calls) });
  const pins = StacksPinsService.make(util);
  const images = StacksImagesService.make(
    util,
    Steps.make(false),
    Treehash.make(),
    pins,
    StacksBuilderService.make(util),
  );
  const builds = (): string[][] => calls.filter((c) => c[1] === 'build' && c.includes(POINTER));
  const build = (): Promise<unknown> => Effect.runPromise(images.build(cfg, new Plan(false, util), ['channels']));
  return { util, pins, calls, builds, build };
}

describe("the WhatsApp bridge's build", () => {
  beforeEach(() => {
    quiet();
  });

  test('is made of the pinned image and the commit it was built from', async () => {
    const h = host();
    await h.build();
    expect(h.builds()).toHaveLength(1);
    expect(h.builds()[0]).toContain(`GOWA_IMAGE=${PIN}`);
    expect(h.builds()[0]).toContain(`GOWA_COMMIT=${COMMIT}`);
  });

  test('is not made again while its pin and source stand', async () => {
    const first = host();
    await first.build();
    const [command = []] = first.builds();
    const made = command[command.indexOf('-t') + 1] ?? '';
    const again = host({ [made]: [made, PIN], [POINTER]: [made, PIN] });
    await again.build();
    expect(again.builds()).toEqual([]);
  });

  test('a failed build fails nothing, and holds back a new pin the patch no longer fits', async () => {
    const old: [string, string] = ['agentlab/gowa:v1.0.0-000000000000', 'example.com/gowa:v1.0.0'];
    const patch = 'process "/bin/sh -c cd /upstream && patch -p1 -F0 < /hooks.patch" did not complete successfully';
    for (const [message, held] of [
      [patch, 1],
      ['failed to resolve source: no route to host', 0],
    ] as const) {
      const h = host({ [POINTER]: old }, message);
      const holds: string[][] = [];
      h.pins.holdBack = (_cfg, key, version, previous) => {
        holds.push([key, version, previous]);
        return Effect.void;
      };
      await h.build();
      expect(holds).toEqual(held ? [['image:gowa', PIN, old[1]]] : []);
    }
  });

  test('changes only the image of the bridge: same folder, same user, so the phone stays linked', async () => {
    const reads = async (there?: Record<string, [string, string]>) => {
      const h = host(there);
      const rendering = StacksRenderService.make(h.util, h.pins);
      const stack = channels.stack(cfg, await Effect.runPromise(rendering.reads(cfg)), 'sara');
      return (stack['services'] as Record<string, Record<string, unknown>>)['gowa-sara-whatsapp'] ?? {};
    };
    const made = 'agentlab/gowa:v1.0.0-000000000000';
    const { image: stockImage, ...stock } = await reads();
    const { image: builtImage, pull_policy: pulls, ...built } = await reads({ [POINTER]: [made, PIN] });
    expect([stockImage, builtImage, pulls]).toEqual([PIN, made, 'never']);
    expect(built).toEqual(stock);
  });

  test('a build that did not come up is set aside, not tried again, and the one before runs', async () => {
    const before = 'agentlab/gowa:v1.0.0-000000000000';
    const first = host();
    await first.build();
    const [command = []] = first.builds();
    const bad = command[command.indexOf('-t') + 1] ?? '';
    const h = host({ [`${bad}-failed`]: [bad, PIN], [bad]: [bad, PIN], [POINTER]: [before, PIN] });
    await h.build();
    expect(h.builds()).toEqual([]);
    expect(h.calls.filter((c) => c[1] === 'tag')).toEqual([]);
    for (const [from, back] of [
      [before, ['docker', 'tag', before, POINTER]],
      [PIN, ['docker', 'rmi', POINTER]],
    ] as const) {
      const rolled = host();
      const images = StacksImagesService.make(
        rolled.util,
        Steps.make(false),
        Treehash.make(),
        rolled.pins,
        StacksBuilderService.make(rolled.util),
      );
      await Effect.runPromise(images.rejectBridge(bad, from));
      expect(rolled.calls).toEqual([['docker', 'tag', bad, `${bad}-failed`], [...back]]);
    }
    expect(await Effect.runPromise(h.pins.pinOf(bad))).toBe('gowa'); // checked after its deploy
  });

  test("stays on the last build that worked when the nightly upgrade's newer pin does not build", async () => {
    const last: [string, string] = ['agentlab/gowa:v1.0.0-000000000000', 'example.com/gowa:v1.0.0'];
    const h = host({ [POINTER]: last }, 'no route to host');
    await h.build();
    expect((await Effect.runPromise(StacksRenderService.make(h.util, h.pins).reads(cfg))).images.gowa).toBe(last[0]);
  });

  test('runs in place of the upstream image once built, never pulled', async () => {
    const made = 'agentlab/gowa:v1.0.0-000000000000';
    const stock = host();
    const built = host({ [POINTER]: [made, PIN] });
    for (const [h, image] of [
      [stock, PIN],
      [built, made],
    ] as const) {
      const rendering = StacksRenderService.make(h.util, h.pins);
      expect((await Effect.runPromise(rendering.reads(cfg))).images.gowa).toBe(image);
    }
  });
});
