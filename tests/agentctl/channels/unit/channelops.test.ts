// `agentctl channel` changes as they land in state/channels.json, and the stacks each one applies.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import * as apply from '#agentctl/src/features/apply/command.ts';
import * as channelops from '#agentctl/src/features/channels/command.ts';
import * as config from '#agentctl/src/utils/config.ts';
import * as util from '#agentctl/src/utils/util.ts';
import * as wslhost from '#agentctl/src/features/safeguards/utils/wslhost.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';

const SARA = config.person('sara@example.com');
const leafy = {
  companion: 'leafy',
  name: 'Leafy at home',
  default: true,
  triggers: [],
  access: ['U_FRIEND'],
  hooks: 'http://companion-leafy:8792',
  bare_ids: true,
};

let tmp: string;
let done: () => void;
let path: string;
let applied: (ReadonlySet<string> | null)[];

beforeEach(() => {
  [tmp, done] = tempDir();
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
  path = `${tmp}/cluster.toml`;
  writeFileSync(
    path,
    BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) +
      '\n[[companions]]\nname = "leafy"\nagent = "sara"\n' +
      '\n[[companions]]\nname = "sage"\nagent = "sara"\ndisplay_name = "Sage"\n' +
      '\n[[companions]]\nname = "otto"\nagent = "omar"\n',
  );
  config.saveChannels(tmp, {
    channels: [
      { id: 'home-slack', app: 'slack', owner: SARA, label: 'Slack', attach: [leafy] },
      { id: 'home-whatsapp', app: 'whatsapp', owner: SARA, label: 'WhatsApp', attach: [] },
      { id: 'empty-telegram', app: 'telegram', owner: SARA, label: 'Telegram', attach: [] },
    ],
  });
  applied = [];
  spyOn(util, 'needRoot').mockImplementation(() => undefined);
  spyOn(apply, 'apply').mockImplementation((_cfg, _path, _dry, _stack, _build, only) => {
    applied.push(only ?? null);
    return Promise.resolve({ changed_files: [], companion_templates: {}, conversions: [] });
  });
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const channel = (id: string) => config.load(path).channels.find((c) => c.id === id);
const refused = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => '',
    (error: unknown) => (error as Error).message,
  );

describe('channel move', () => {
  test("swaps a bot channel's one companion in one change, keeping its default and access", async () => {
    expect(await channelops.move(path, 'home-slack', 'sage')).toEqual({
      channel: 'home-slack',
      from: 'leafy',
      companion: 'sage',
    });
    expect(channel('home-slack')?.attach).toEqual([
      {
        companion: 'sage',
        name: 'Sage',
        default: true,
        triggers: [],
        access: ['U_FRIEND'],
        hooks: 'http://companion-sage:8792',
        bare_ids: false,
      },
    ]);
    expect(applied).toEqual([
      new Set([`agentlab-channels-${SARA}`, 'agentlab-companion-leafy', 'agentlab-companion-sage']),
    ]);
  });

  test("a shared or empty channel, the same companion, someone else's or none is refused, and nothing changes", async () => {
    expect(await refused(channelops.move(path, 'home-whatsapp', 'sage'))).toMatch(/attach and detach/);
    expect(await refused(channelops.move(path, 'empty-telegram', 'sage'))).toMatch(/no companion is on/);
    expect(await refused(channelops.move(path, 'home-slack', 'leafy'))).toMatch(/already/);
    expect(await refused(channelops.move(path, 'home-slack', 'otto'))).toMatch(/someone else/);
    expect(await refused(channelops.move(path, 'home-slack', 'ghost'))).toMatch(/no companion ghost/);
    expect(await refused(channelops.move(path, 'nowhere', 'sage'))).toMatch(/no channel/);
    expect(channel('home-slack')?.attach).toEqual([leafy]);
    expect(applied).toEqual([]);
  });
});

describe('channel rename', () => {
  test('names it, trimmed, and applies only its channels stack; the same name applies nothing', async () => {
    expect(await channelops.rename(path, 'home-whatsapp', ' Family WhatsApp ')).toEqual({
      channel: 'home-whatsapp',
      label: 'Family WhatsApp',
    });
    expect(channel('home-whatsapp')?.label).toBe('Family WhatsApp');
    expect(channel('home-whatsapp')?.attach).toEqual([]);
    expect(applied).toEqual([new Set([`agentlab-channels-${SARA}`])]);
    await channelops.rename(path, 'home-whatsapp', 'Family WhatsApp');
    expect(applied).toHaveLength(1);
  });

  test('an empty, long or odd name, or one of their other channels, is refused', async () => {
    expect(await refused(channelops.rename(path, 'home-slack', ''))).toMatch(/1-40/);
    expect(await refused(channelops.rename(path, 'home-slack', 'x'.repeat(41)))).toMatch(/1-40/);
    expect(await refused(channelops.rename(path, 'home-slack', '--yes'))).toMatch(/1-40/);
    expect(await refused(channelops.rename(path, 'home-slack', 'whatsapp'))).toMatch(/already \(home-whatsapp\)/);
    expect(channel('home-slack')?.label).toBe('Slack');
    expect(applied).toEqual([]);
  });
});
