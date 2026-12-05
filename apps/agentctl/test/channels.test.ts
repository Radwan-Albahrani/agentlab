// A person's channels stack and the companions on it, as agentctl renders them.
import { beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as channels from '../src/channels.ts';
import * as config from '../src/config.ts';
import * as render from '../src/render.ts';
import * as wslhost from '../src/wslhost.ts';
import { OUT } from '../src/util.ts';
import { at, BASE, quiet, raw } from './helpers.ts';

beforeAll(() => {
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
});

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

const SARA = config.person('sara@example.com');
const attach = (companion: string, name: string, isDefault = true): Rec => ({
  companion,
  name,
  default: isDefault,
  triggers: [],
  access: [],
  hooks: `http://companion-${companion}:8792`,
});

// As channels.json keeps it: the cluster's own bare_ids besides what the service reads.
const stored = (a: Rec, bare: boolean): Rec => ({ ...a, bare_ids: bare });

function cluster(extra: Rec[] = []): config.Cluster {
  const text = `${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n[[companions]]\nname = "idle"\nagent = "sara"\n`;
  const leafy = stored(attach('leafy', 'Leafy'), true);
  return config.resolve(raw(text), {}, undefined, {
    channels: [
      { id: 'leafy-slack', app: 'slack', owner: SARA, label: 'Slack', attach: [leafy] },
      { id: 'leafy-whatsapp', app: 'whatsapp', owner: SARA, label: 'WhatsApp', attach: [leafy] },
      ...extra,
    ],
  });
}

function companionDoc(cfg: config.Cluster, name: string): Rec {
  const c = cfg.companions.find((x) => x.name === name);
  if (!c) throw new Error(`no companion ${name}`);
  return render.companion(cfg, c);
}

describe('Channels stack', () => {
  const cfg = cluster();
  const doc = channels.stack(cfg, SARA);
  const services = rec(doc['services']);

  test('each person with channels gets one stack, deployed before their companions', () => {
    const order = [...render.stacks(cfg).keys()];
    expect(order).toContain(`agentlab-channels-${SARA}`);
    expect(order.indexOf(`agentlab-channels-${SARA}`)).toBeLessThan(order.indexOf('agentlab-companion-leafy'));
    expect(render.stacks(cfg).get(`agentlab-channels-${SARA}`)).toEqual(['channels', SARA]);
    expect([...render.stacks(config.resolve(raw(BASE))).keys()].some((s) => s.startsWith('agentlab-channels-'))).toBe(
      false,
    );
  });

  test('the service, its queue and one WhatsApp bridge per WhatsApp channel', () => {
    expect(Object.keys(services).sort()).toEqual(['channels', 'gowa-leafy-whatsapp', 'queue']);
    const svc = rec(services['channels']);
    expect(svc['user']).toBe('10003:1000');
    expect(JSON.stringify(svc['entrypoint'])).toContain('umask 007');
    expect(strings(svc['volumes'])).toEqual([
      `/srv/agentlab/channels/${SARA}:/data`,
      `/srv/agentlab/rendered/channels/${SARA}:/config:ro`,
      `/srv/agentlab/secrets/channels-keys/${SARA}:/keys:ro`,
      '/srv/agentlab/secrets/channels/leafy-slack:/secrets/leafy-slack:ro',
      '/srv/agentlab/secrets/channels/leafy-whatsapp:/secrets/leafy-whatsapp:ro',
      `/srv/agentlab/queues/channels-${SARA}:/queue`,
    ]);
    expect(rec(svc['networks'])).toEqual({
      [`agentlab-channels-${SARA}`]: { aliases: ['channels', `channels-${SARA}`] },
      default: {},
      'wa-leafy-whatsapp': { aliases: ['channels'] },
    });
    expect(rec(doc['networks'])[`agentlab-channels-${SARA}`]).toEqual({
      external: true,
      name: `agentlab-channels-${SARA}`,
    });
  });

  test("the queue's socket is open to the companions' group, and nothing else", () => {
    const q = rec(services['queue']);
    expect(q['user']).toBe('10003:1000');
    expect(q['network_mode']).toBe('none');
    expect(JSON.stringify(q['command'])).toContain('"--unixsocketperm","770"');
    const folder = render.queues(cfg).find((x) => x.name === `channels-${SARA}`);
    expect(folder).toEqual({ name: `channels-${SARA}`, uid: 10003, gid: 1000, mode: 0o750 });
    expect(render.queues(cfg).find((x) => x.name === 'hub')?.mode).toBe(0o700);
  });

  test('a bridge reaches only the service, on its own network, and keeps its session in the channel folder', () => {
    const gowa = rec(services['gowa-leafy-whatsapp']);
    expect(rec(gowa['networks'])).toEqual({ 'wa-leafy-whatsapp': { aliases: ['gowa-leafy-whatsapp'] } });
    expect(at(gowa, 'environment', 'WHATSAPP_WEBHOOK')).toBe('http://channels:8791/whatsapp/leafy-whatsapp');
    expect(at(gowa, 'environment', 'APP_OS')).toBe('WhatsApp'); // the channel's label
    expect(strings(gowa['volumes'])).toEqual([
      `/srv/agentlab/channels/${SARA}/whatsapp/leafy-whatsapp:/app/storages`,
      '/srv/agentlab/secrets/channels/leafy-whatsapp/whatsapp-gowa.env:/app/.env:ro',
    ]);
  });

  test('the rendered channels file lists the person’s channels as the service reads them', () => {
    const file = render.allFiles(cfg).get(`channels/${SARA}/channels.json`) ?? '';
    const parsed = JSON.parse(file) as { channels: Rec[] };
    expect(parsed.channels.map((c) => c['id'])).toEqual(['leafy-slack', 'leafy-whatsapp']);
    expect(rec(parsed.channels[0])['attach']).toEqual([attach('leafy', 'Leafy')]);
  });
});

describe('A companion', () => {
  const cfg = cluster([
    {
      id: 'work-slack',
      app: 'slack',
      owner: SARA,
      label: 'Work',
      attach: [stored(attach('leafy', 'Leafy at work', false), false)],
    },
  ]);
  const doc = companionDoc(cfg, 'leafy');
  const svc = rec(at(doc, 'services', 'companion'));
  const env = rec(svc['environment']);

  test('has no chat bridge of its own and reaches its channels on the person’s network', () => {
    expect(Object.keys(rec(doc['services'])).sort()).toEqual(['companion', 'queue']);
    expect(rec(svc['networks'])[`agentlab-channels-${SARA}`]).toEqual({ aliases: ['companion-leafy'] });
    expect(rec(svc['networks'])['whatsapp']).toBeUndefined();
    expect(rec(doc['networks'])[`agentlab-channels-${SARA}`]).toEqual({
      external: true,
      name: `agentlab-channels-${SARA}`,
    });
  });

  test('is told its channels, those with bare ids marked, the defaults first', () => {
    expect(env['COMPANION_CHANNELS_URL']).toBe('http://channels:8794');
    expect(JSON.parse(String(env['COMPANION_CHANNELS']))).toEqual([
      { channel: 'leafy-slack', app: 'slack', bare: true },
      { channel: 'leafy-whatsapp', app: 'whatsapp', bare: true },
      { channel: 'work-slack', app: 'slack', bare: false },
    ]);
    expect(env['COMPANION_CHANNELS_KEY']).toBe('/channels/key');
    expect(env['COMPANION_CHANNELS_QUEUE']).toBe('/channels-queue/valkey.sock');
  });

  test('mounts its own key, the channels queue and its spool folder', () => {
    const volumes = strings(svc['volumes']);
    expect(volumes).toContain(`/srv/agentlab/secrets/channels-keys/${SARA}/companions/leafy.key:/channels/key:ro`);
    expect(volumes).toContain(`/srv/agentlab/queues/channels-${SARA}:/channels-queue`);
    expect(volumes).toContain(`/srv/agentlab/channels/${SARA}/spool/leafy:/spool`);
    expect(volumes).toContain('/srv/agentlab/queues/companion-leafy:/queue'); // its own queue stays
  });

  test('one on no channel yet still reaches the channels service, with none to listen on', () => {
    const idle = companionDoc(cfg, 'idle');
    expect(Object.keys(rec(idle['services'])).sort()).toEqual(['companion', 'queue']);
    expect(at(idle, 'services', 'companion', 'environment', 'COMPANION_CHANNELS_URL')).toBe('http://channels:8794');
    expect(at(idle, 'services', 'companion', 'environment', 'COMPANION_CHANNELS')).toBe('[]');
  });

  test('channels of a companion that is gone lose that attachment', () => {
    const c = config.resolve(raw(BASE), {}, undefined, {
      channels: [
        { id: 'x-slack', app: 'slack', owner: SARA, label: 'X', attach: [stored(attach('gone', 'Gone'), false)] },
      ],
    });
    expect(c.channels.map((x) => x.attach)).toEqual([[]]);
  });

  test('a bot channel with a second companion or a trigger word is skipped, saying why; a shared one is kept', () => {
    quiet();
    const idle = stored(attach('idle', 'Idle', false), false);
    const worded = stored({ ...attach('idle', 'Idle'), triggers: ['/idle'] }, false);
    const c = cluster([
      {
        id: 'two-slack',
        app: 'slack',
        owner: SARA,
        label: 'Two',
        attach: [stored(attach('leafy', 'Leafy'), true), idle],
      },
      { id: 'worded-discord', app: 'discord', owner: SARA, label: 'Worded', attach: [worded] },
      {
        id: 'home-whatsapp',
        app: 'whatsapp',
        owner: SARA,
        label: 'Home',
        attach: [worded, stored(attach('leafy', 'Leafy', false), true)],
      },
    ]);
    expect(c.channels.map((x) => x.id)).toEqual(['leafy-slack', 'leafy-whatsapp', 'home-whatsapp']);
    expect(OUT.warnings.join('\n')).toContain(
      '"two-slack": a Slack channel signs in as its own bot, so it holds one companion',
    );
    expect(OUT.warnings.join('\n')).toContain('"worded-discord": a Discord channel has no trigger words');
  });
});
