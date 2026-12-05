// A companion's cutover onto its person's channels service, against fakes for Docker, GOWA, Slack and the service.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelStatus } from '@agentlab/contracts/channels';
import * as channels from '../src/channels.ts';
import * as config from '../src/config.ts';
import * as cutover from '../src/cutover.ts';
import { makeCompanionDbs } from '../src/db/sqlite.ts';
import * as deploy from '../src/deploy.ts';
import * as images from '../src/images.ts';
import * as render from '../src/render.ts';
import * as rollout from '../src/rollout.ts';
import * as safe from '../src/safeupdate.ts';
import * as template from '../src/template.ts';
import * as util from '../src/util.ts';
import { Failed, Plan } from '../src/util.ts';
import * as wslhost from '../src/wslhost.ts';
import { BASE, quiet, tempDir } from './helpers.ts';

const SARA = config.person('sara@example.com');
const JID = '966500000000:7@s.whatsapp.net';
const ROWS = { 'wa:meta': { owner: '966500000000@s.whatsapp.net' }, 'wa:sent': ['3EB0A'], 'wa:log:1@g.us': [1, 2] };
const OLD = 'agentlab-companion-leafy';
const NEW = `agentlab-channels-${SARA}`;

let data = '';
let done = (): void => undefined;
let configPath = '';
let running = new Map<string, Set<string>>();
let present = new Map<string, Set<string>>();
let newJid = JID;
let rmFindsGone = false; // docker rm finds the container already removed (Coolify got there first)
let carried: Record<string, unknown> = {};
let states: Record<string, ChannelStatus['state']> = {};
let server: ReturnType<typeof Bun.serve> | null = null;

function status(id: string): ChannelStatus {
  return {
    id,
    app: id.endsWith('slack') ? 'slack' : 'whatsapp',
    state: states[id] ?? 'live',
    reason: null,
    retries: 0,
    attached: ['leafy'],
    detail: '',
    link: null,
  };
}

// The channels service as the cutover sees it: it takes over the carried rows when it lists its channels.
function fakeService(): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const carryDir = join(channels.dataDir(cfgNow(), SARA), 'carry');
      if (url.pathname === '/api/channels') {
        for (const id of ['leafy-whatsapp', 'leafy-slack']) {
          const f = join(carryDir, `${id}.json`);
          if (existsSync(f)) {
            carried[id] = JSON.parse(readFileSync(f, 'utf8'));
            rmSync(f);
          }
        }
        return Response.json(['leafy-slack', 'leafy-whatsapp'].map(status));
      }
      if (url.pathname === '/api/channels/query')
        return Response.json({ result: { ok: true, team_id: 'T1', user_id: 'UBOT' }, lookups: [] });
      if (url.pathname === '/api/channels/control') {
        const body = (await req.json()) as { channel: string };
        states[body.channel] = 'paused';
        return Response.json(status(body.channel));
      }
      return new Response('no', { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

function cfgNow(): config.Cluster {
  return config.load(configPath, false);
}

function servicesOf(cfg: config.Cluster, stack: string, kind: string, key: string | null): string[] {
  if (kind === 'channels') return Object.keys(channels.stack(cfg, key ?? '')['services'] as object);
  const comp = cfg.companions.find((c) => c.name === key);
  return comp ? Object.keys(render.companion(cfg, comp)['services'] as object) : [stack];
}

beforeEach(() => {
  quiet();
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  [data, done] = tempDir('cutover-');
  configPath = join(data, 'cluster.toml');
  writeFileSync(
    configPath,
    `${BASE.replace('data = "/srv/agentlab"', `data = "${data}"`)}\n[[companions]]\nname = "leafy"\ndisplay_name = "Leafy"\nagent = "sara"\napps = ["whatsapp", "slack"]\n`,
  );
  const cfg = cfgNow();
  const comp = cfg.companions[0];
  if (!comp) throw new Error('no leafy');
  const secrets = join(data, 'secrets', 'companions', 'leafy');
  mkdirSync(secrets, { recursive: true });
  for (const [f, v] of Object.entries({
    'bot-token.txt': 'xoxb-fake',
    'app-token.txt': 'xapp-fake',
    'owner.txt': 'UOWNER',
    'whatsapp-gowa.env': 'APP_BASIC_AUTH=companion:fake\nWHATSAPP_WEBHOOK_SECRET=fake\n',
    'agent-key.txt': 'not a chat secret',
  }))
    writeFileSync(join(secrets, f), v);
  mkdirSync(render.whatsappData(cfg, comp), { recursive: true });
  writeFileSync(join(render.whatsappData(cfg, comp), 'whatsapp.db'), 'the linked device');
  const companionData = join(data, 'companions', 'leafy');
  mkdirSync(companionData, { recursive: true });
  makeCompanionDbs(companionData, {
    tasks: 686,
    items: 423,
    rows: { ...ROWS, 'task:a': { x: 1 }, pulls: [] },
    home: 'slack',
    paused: [],
    features: [['whatsapp', 'trigger', '/leafy']],
  });
  mkdirSync(join(render.companionCheckout(cfg, comp), 'src', 'chat'), { recursive: true });
  writeFileSync(join(render.companionCheckout(cfg, comp), 'src', 'chat', 'service.ts'), '');

  running = new Map([[OLD, new Set(['companion', 'queue', 'whatsapp'])]]);
  present = new Map([[OLD, new Set(['companion', 'queue', 'whatsapp'])]]);
  newJid = JID;
  rmFindsGone = false;
  carried = {};
  states = {};
  const base = fakeService();
  const realRun = util.run;
  spyOn(util, 'run').mockImplementation((cmd, opts) => {
    if (cmd[0] === 'docker' && cmd[1] === 'rm') {
      const [stack = '', service = ''] = (cmd[2] ?? '').split('/');
      present.get(stack)?.delete(service);
      if (!rmFindsGone) return [0, ''];
      if (opts?.check !== false) throw new Failed(`docker rm ${cmd[2] ?? ''} failed (1): No such container`);
      return [1, 'Error response from daemon: No such container'];
    }
    // a container's name and logs, as the rollback keeps them
    if (cmd[0] === 'docker' && cmd[1] === 'inspect' && cmd[3] === '{{.Name}}') return [0, `/${cmd[4] ?? ''}`];
    if (cmd[0] === 'docker' && cmd[1] === 'logs') return [0, `the logs of ${cmd.at(-1) ?? ''}`];
    return realRun(cmd, opts);
  });
  spyOn(deploy, 'containers').mockImplementation((_cfg, stack, service, all) =>
    [...((all ? present : running).get(stack) ?? [])]
      .filter((s) => !service || s === service)
      .map((s) => `${stack}/${s}`),
  );
  spyOn(deploy, 'stop').mockImplementation((_cfg, stack) => {
    running.delete(stack);
    return Promise.resolve();
  });
  spyOn(deploy, 'ensureNetworks').mockResolvedValue();
  spyOn(images, 'ensure').mockResolvedValue();
  spyOn(rollout, 'deployStack').mockImplementation((cfg, stack, kind, key) => {
    const services = servicesOf(cfg, stack, kind, key);
    running.set(stack, new Set(services));
    present.set(stack, new Set(services));
    return Promise.resolve(true);
  });
  spyOn(template, 'ownChanges').mockResolvedValue([]);
  spyOn(safe, 'currentRelease').mockReturnValue('r1');
  spyOn(cutover.probe, 'gowaJid').mockImplementation((cid) => {
    if (!running.get(cid.split('/')[0] ?? '')?.has(cid.split('/')[1] ?? '')) return { error: 'not running' };
    return { jid: cid.startsWith(NEW) ? newJid : JID };
  });
  spyOn(cutover.probe, 'slackIdentity').mockResolvedValue({ team: 'T1', user: 'UBOT' });
  spyOn(cutover.probe, 'serviceBase').mockImplementation(() => (running.get(NEW)?.has('channels') ? base : ''));
  spyOn(cutover.probe, 'failedJobs').mockReturnValue(0);
  spyOn(cutover.probe, 'containerOk').mockReturnValue('');
});

afterEach(async () => {
  mock.restore();
  await server?.stop(true);
  done();
});

const noWait = (): Promise<void> => Promise.resolve();
const move = (cfg = cfgNow()): Promise<config.Cluster> =>
  cutover.moveAll(cfg, new Plan(false), { configPath, sleep: noWait });

describe('Channels cutover', () => {
  test('moves the companion onto its legacy channels: same secrets, session, rows and identities', async () => {
    const before = cfgNow();
    const comp = before.companions[0];
    if (!comp) throw new Error('no leafy');
    // an earlier, rolled-back attempt's copy of a secret the companion no longer has
    const leftover = join(channels.secretsOf(before, 'leafy-slack'), 'api-url.txt');
    mkdirSync(join(leftover, '..'), { recursive: true });
    writeFileSync(leftover, 'https://old.example/api/');
    const after = await move(before);

    expect(existsSync(leftover)).toBe(false);
    expect(after.moved).toEqual([{ companion: 'leafy', legacy: { slack: 'leafy-slack', whatsapp: 'leafy-whatsapp' } }]);
    expect(after.channels.map((c) => c.id)).toEqual(['leafy-slack', 'leafy-whatsapp']); // its home app first
    expect(after.channels[1]?.attach[0]).toMatchObject({
      companion: 'leafy',
      name: 'Leafy',
      default: true,
      triggers: ['/leafy'],
    });
    // the same bytes, the originals kept, nothing but chat secrets
    const slack = channels.secretsOf(after, 'leafy-slack');
    expect(readFileSync(join(slack, 'bot-token.txt'), 'utf8')).toBe('xoxb-fake');
    expect(existsSync(join(slack, 'agent-key.txt'))).toBe(false);
    expect(existsSync(join(data, 'secrets', 'companions', 'leafy', 'bot-token.txt'))).toBe(true);
    // the session moved whole, the old place empty
    expect(existsSync(render.whatsappData(before, comp))).toBe(false);
    expect(readFileSync(join(channels.sessionOf(after, SARA, 'leafy-whatsapp'), 'whatsapp.db'), 'utf8')).toBe(
      'the linked device',
    );
    // the service took over the WhatsApp rows and the device the companion linked under
    expect(carried['leafy-whatsapp']).toEqual({ channel: 'leafy-whatsapp', store: { ...ROWS, 'wa:device': 'leafy' } });
    // Slack keeps no rows: its empty carry still starts the channel afresh
    expect(carried['leafy-slack']).toEqual({ channel: 'leafy-slack', store: {} });
    // its channels queue's folder was made before the stack, owned by the service: Docker would have made it as root
    const queue = statSync(render.queueDir(after, channels.queueName(SARA)));
    expect([queue.uid, queue.gid, queue.mode & 0o777]).toEqual([channels.CHANNELS_UID, channels.COMPANION_GID, 0o750]);
    // the old bridge is gone, the new stack and the companion are up
    expect(present.get(OLD)?.has('whatsapp')).toBe(false);
    expect([...(running.get(NEW) ?? [])].sort()).toEqual(['channels', 'gowa-leafy-whatsapp', 'queue']);

    const a = cutover.load(after)['leafy'];
    expect(a?.state).toBe('done');
    expect(a?.steps.map((s) => s.state)).toEqual(['pending', 'recorded', 'stopped', 'moved', 'started', 'done']);
    expect(a?.before).toMatchObject({
      jid: JID,
      slack: { team: 'T1', user: 'UBOT' },
      facts: { tasks: 686, items: 423 },
    });
    expect(a?.after).toMatchObject({ jid: JID, slack: { team: 'T1', user: 'UBOT' }, failed_jobs: 0 });
    // the rendered companion is the moved one
    const doc = readFileSync(deploy.composeFile(after, OLD), 'utf8');
    expect(doc).toContain('COMPANION_CHANNELS_URL');
    expect(doc).not.toContain('whatsapp:\n');
  });

  test('a bridge removed by someone else between the look and the remove still moves', async () => {
    rmFindsGone = true; // as the live run found it
    const after = await move();
    expect(cutover.load(after)['leafy']?.state).toBe('done');
  });

  test('a failed check rolls it back: the session, the state file and the companion’s own stack as before', async () => {
    newJid = '966511111111:3@s.whatsapp.net'; // the new bridge came up as another device
    const before = cfgNow();
    const comp = before.companions[0];
    if (!comp) throw new Error('no leafy');
    const err = await move(before).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Failed);
    expect(String((err as Error).message)).toContain('WhatsApp is linked as 966511111111:3@s.whatsapp.net');
    expect(String((err as Error).message)).toContain('rolled back: leafy runs its own whatsapp and slack again');

    expect(readFileSync(join(render.whatsappData(before, comp), 'whatsapp.db'), 'utf8')).toBe('the linked device');
    expect(existsSync(config.channelsFile(data))).toBe(false); // there was none before
    const back = cfgNow();
    expect(back.moved).toEqual([]);
    expect(running.has(NEW)).toBe(false);
    expect([...(running.get(OLD) ?? [])].sort()).toEqual(['companion', 'queue', 'whatsapp']);
    expect(readFileSync(deploy.composeFile(back, OLD), 'utf8')).not.toContain('COMPANION_CHANNELS_URL');
    const a = cutover.load(back)['leafy'];
    expect(a?.state).toBe('rolled_back');
    expect(a?.steps.map((s) => s.state)).toEqual([
      'pending',
      'recorded',
      'stopped',
      'moved',
      'started',
      'rolling_back',
      'rolled_back',
    ]);
    // the same release doesn't try again
    expect((await move()).moved).toEqual([]);
    expect(cutover.load(back)['leafy']?.state).toBe('rolled_back');
  });

  test("a checkout's own chat code stops it before anything changes", async () => {
    spyOn(template, 'ownChanges').mockResolvedValue(['src/chat/whatsapp.ts']);
    const after = await move();
    expect(after.moved).toEqual([]);
    expect(existsSync(config.channelsFile(data))).toBe(false);
    expect(running.get(OLD)?.has('whatsapp')).toBe(true);
    const a = cutover.load(after)['leafy'];
    expect(a?.state).toBe('refused');
    expect(a?.error).toContain('changed src/chat/whatsapp.ts itself');
  });

  test('a bridge it cannot read, or a template update it did not take, stops it too', async () => {
    running.get(OLD)?.delete('whatsapp');
    expect((await move()).moved).toEqual([]);
    expect(cutover.load(cfgNow())['leafy']?.error).toContain("WhatsApp bridge isn't running");
    running.get(OLD)?.add('whatsapp');
    const conflict: template.Result = { template_from: '', template_to: '', result: 'conflict', detail: 'src/x.ts' };
    const cfg = cfgNow();
    expect((await cutover.moveAll(cfg, new Plan(false), { configPath, templates: { leafy: conflict } })).moved).toEqual(
      [],
    );
    expect(cutover.load(cfg)['leafy']?.error).toContain('did not take the template update (conflict');
  });

  test('a paused app stays paused, on its channel', async () => {
    makePaused();
    const after = await move();
    expect(states['leafy-whatsapp']).toBe('paused');
    expect(cutover.load(after)['leafy']?.state).toBe('done');
  });

  test('a cutover a crash cut short is rolled back before anything else', async () => {
    await move();
    const a = cutover.load(cfgNow())['leafy'];
    if (!a) throw new Error('no attempt');
    // as if it died right after the start: the record says `started`, and it hasn't moved anything back
    a.state = 'started';
    a.steps = a.steps.slice(0, 5);
    writeFileSync(cutover.recordPath(cfgNow()), JSON.stringify({ attempts: { leafy: a } }));
    const after = await move();
    expect(after.moved).toEqual([]);
    expect(cutover.load(after)['leafy']?.state).toBe('rolled_back');
    expect(running.get(OLD)?.has('whatsapp')).toBe(true);
  });

  test('an update that fails after the cutover takes it back before its release goes back', async () => {
    const after = await move();
    expect(after.moved.length).toBe(1);
    const said = await cutover.undoThisRun(after, configPath, 'an agent came up unhealthy');
    const logs = cutover.logsPath(cfgNow(), 'leafy');
    expect(said).toEqual([
      `rolled back: leafy runs its own whatsapp and slack again, on the same session; the channels service's logs are in ${logs}`,
    ]);
    // its containers' logs, kept before stopping its stack removed them
    expect(readFileSync(logs, 'utf8')).toContain(
      `== /agentlab-channels-${SARA}/channels\nthe logs of agentlab-channels-${SARA}/channels`,
    );
    expect(statSync(logs).mode & 0o777).toBe(0o600);
    expect(cfgNow().moved).toEqual([]);
    expect(cutover.load(cfgNow())['leafy']?.error).toContain('an agent came up unhealthy');
  });

  test('the dry run says what it would do, and changes nothing', async () => {
    // before the update the checkout lacks the channels code: the template merge brings it ahead of the cutover
    const comp = cfgNow().companions[0];
    if (!comp) throw new Error('no leafy');
    rmSync(join(render.companionCheckout(cfgNow(), comp), 'src', 'chat', 'service.ts'));
    const lines = await cutover.preview(cfgNow());
    expect(lines).toEqual([
      `channels: leafy's WhatsApp and Slack move onto ${NEW} as leafy-whatsapp, leafy-slack (WhatsApp device ` +
        `${JID} kept; Slack T1/UBOT kept; after its template update its own stack stops, the session moves, leafy ` +
        'restarts once; any failed check rolls it back)',
    ]);
    const after = await cutover.moveAll(cfgNow(), new Plan(true), { configPath });
    expect(after.moved).toEqual([]);
    expect(existsSync(cutover.recordPath(after))).toBe(false);
  });
});

function makePaused(): void {
  const folder = join(data, 'companions', 'leafy');
  for (const f of ['companion.db', 'config.db']) rmSync(join(folder, f));
  makeCompanionDbs(folder, { tasks: 1, items: 0, rows: ROWS, home: 'slack', paused: ['whatsapp'], features: [] });
}
