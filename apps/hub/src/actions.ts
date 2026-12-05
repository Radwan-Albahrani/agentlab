// The page's button actions: each answers the toast text; a Refusal carries a message for the person.
import { adapter, EMAIL, ID, isChatApp, LABEL, RESERVED } from '@agentlab/cluster';
import { policy } from '@agentlab/companion-store';
import { AlertKind, type Manage } from '@agentlab/contracts/host';
import { agents, apps, companions, displayName, fixedOwner } from './cluster.ts';
import { mineCompanion, person, type Ctx } from './ctx.ts';
import { containerNames } from './domains.ts';
import { loadDisplay, setMode, setPresenting } from './display.ts';
import type { Hub } from './hub.ts';
import { ping } from './notify/bark.ts';
import { Refusal } from './store/files.ts';
import { APPS, checked, DMS, linkPhone, whatsappPerson } from './store/companions.ts';
import type { HubAsk } from './upstream/asks.ts';
import { NO_WATCHER } from './upstream/host.ts';
import { HOLD_MS } from './queue.ts';
import { text } from './shapes.ts';

type Json = Record<string, unknown>;

const str = text;

async function restartCompanion(h: Hub, name: string): Promise<boolean> {
  const snapshot = await h.host.snapshot();
  const c = snapshot.containers.items.find(
    (r) => r.stack === `agentlab-companion-${name}` || r.name === `companion-${name}`,
  );
  if (!c) return false;
  await h.host.restart(c.name);
  return true;
}

// What the owner asks of their companion (or, for a restart, an admin of anyone's).
export async function companion(h: Hub, ctx: Ctx, name: string, what: string, b: Json): Promise<string> {
  const c = ctx.cluster;
  if (!companions(c).has(name)) throw new Refusal('Unknown companion.');
  const nice = displayName(c, name);
  const list = apps(c, name);
  const config = h.companions.config(name);
  const ask = (a: HubAsk): Promise<void> => h.background.ask(name, a);
  const db = h.companions.db(name);
  // a companion on its person's channels service has no apps of its own: those are its channels now
  if (c.moved.some((m) => m.companion === name) && ['connect', 'disconnect', 'whatsapp-link'].includes(what))
    throw new Refusal(`${nice} listens on your channels now: attach or link apps on the Channels page.`);
  switch (what) {
    case 'restart':
      if (!(await restartCompanion(h, name))) throw new Refusal(`No ${name} container found.`);
      return `${nice} is restarting.`;
    case 'remove':
      await h.host.manage(ctx.viewer.email, { op: 'companion.remove', companion: name });
      return `Removing ${nice}; it stops within a minute.`;
    case 'poll': {
      // multiple choice, a closing time (epoch), or close now
      const poll = str(b['poll']);
      if (!db.pollOpen(poll)) throw new Refusal('That poll is not open.');
      const change: Extract<HubAsk, { type: 'poll' }> = { type: 'poll', poll };
      if ('multiple' in b) change.multiple = Boolean(b['multiple']);
      if (b['closes']) {
        const closes = Number(b['closes']);
        if (!(closes > Date.now() / 1000)) throw new Refusal('Pick a closing time in the future.');
        change.closes = closes;
      }
      if (b['close']) change.close = true;
      if (Object.keys(change).length === 2) throw new Refusal('Nothing to change.');
      await ask(change);
      return b['close'] ? 'Poll closing.' : `Saved. ${nice} updates the poll within seconds.`;
    }
    case 'connect':
    case 'disconnect': {
      const app = str(b['app']);
      if (!isChatApp(app)) throw new Refusal(`Pick ${Object.values(APPS).join(' or ')}.`);
      if (what === 'connect' && list.includes(app)) throw new Refusal(`${nice} is on ${APPS[app] ?? app} already.`);
      if (what === 'disconnect' && (!list.includes(app) || list.length === 1))
        throw new Refusal(`${nice} needs at least one app.`);
      const job: Manage = {
        op: what === 'connect' ? 'companion.connect' : 'companion.disconnect',
        companion: name,
        app,
      };
      await h.host.manage(ctx.viewer.email, job);
      const label = APPS[app] ?? app;
      return what === 'connect'
        ? `Adding ${label} to ${nice}; it restarts with it in about a minute.`
        : `Taking ${label} off ${nice}; it restarts without it in about a minute.`;
    }
    case 'whatsapp-link': {
      // the account linked becomes the owner's: only the person it works for links it
      if (!mineCompanion(ctx, name))
        throw new Refusal('Only the person this companion works for links their WhatsApp.');
      if (!list.some((a) => adapter(a).pairing === 'device')) throw new Refusal(`${nice} is not on WhatsApp.`);
      const phone = linkPhone(str(b['phone']));
      await ask({ type: 'whatsapp_link', phone });
      return phone
        ? 'Asking WhatsApp for a code; it shows here in a few seconds.'
        : 'The QR code shows here in a few seconds.';
    }
    case 'whatsapp-allow':
    case 'whatsapp-deny': {
      const on = what === 'whatsapp-allow';
      const who = on ? whatsappPerson(str(b['phone'])) : str(b['person']);
      h.companions.setWhatsappAccess(name, who, on);
      return on
        ? `+${who.split('@')[0] ?? ''} can call ${nice} in your WhatsApp chat with them.`
        : `Taken back: they can no longer call ${nice}.`;
    }
    case 'home': {
      const app = str(b['app']);
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      if (config.read(list).paused.includes(app)) throw new Refusal('Turn it on first: a paused app cannot be home.');
      config.setHome(list, app, ctx.viewer.email);
      return `${APPS[app] ?? app} is home: what belongs to no conversation reaches you there.`;
    }
    case 'pause': {
      const app = str(b['app']);
      const paused = b['paused'] !== false;
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      const now = config.read(list);
      if (paused && app === now.home) throw new Refusal('That is its home: make another app home first.');
      if (paused && !list.some((a) => a !== app && !now.paused.includes(a)))
        throw new Refusal('That is the last app it is on: it needs one.');
      config.setPaused(list, app, paused, ctx.viewer.email);
      await restartCompanion(h, name); // the companion reads which apps are paused when it starts
      return `${APPS[app] ?? app} is ${paused ? 'paused' : 'on again'}; ${nice} restarts in a moment.`;
    }
    case 'notice': {
      const kind = str(b['kind']);
      const dest = str(b['dest']);
      config.setNotice(list, nice, kind, dest, ctx.viewer.email);
      const where = dest === 'origin' ? 'where the work started' : dest === 'home' ? 'its home' : (APPS[dest] ?? dest);
      return `Saved: ${kind} notices go to ${where}. ${nice} follows it within seconds.`;
    }
    case 'rule': {
      const isNew = !b['id'];
      config.saveRule(list, b, ctx.viewer.email);
      return `Rule ${isNew ? 'added' : 'saved'}. ${nice} follows it within seconds.`;
    }
    case 'feature': {
      const app = str(b['app']);
      const key = str(b['key']);
      const link = h.companions.companion(name).apps.find((a) => a.id === app);
      const field = link?.features.find((f) => f.key === key);
      if (!field) throw new Refusal(`${nice} has no such feature there.`);
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      if (field.type === 'bool' && typeof b['value'] !== 'boolean') throw new Refusal('Say on or off.');
      const value = checked(field, b['value']);
      config.setFeature(list, app, key, value, ctx.viewer.email);
      return `${field.label}: ${value === true ? 'on' : value === false ? 'off' : str(value)}.`;
    }
    case 'instructions':
      config.setInstructions(list, nice, str(b['scope']), str(b['text']), ctx.viewer.email);
      return `Saved. ${nice} follows them from its next new conversation.`;
    case 'rule-delete':
      config.deleteRule(list, str(b['id']));
      return 'Rule deleted.';
    case 'rule-move':
      config.moveRule(list, str(b['id']), b['up'] ? -1 : 1);
      return 'Moved.';
    case 'test': {
      const app = str(b['app']);
      if (!list.includes(app as never)) throw new Refusal(`${nice} is not on that app.`);
      await ask({ type: 'test', app });
      return `Sending you a test message on ${APPS[app] ?? app}.`;
    }
    case 'remirror': {
      const task = str(b['task']);
      if (!db.hasThread(task)) throw new Refusal('That case has no copy to make again.');
      await ask({ type: 'remirror', task });
      return `Copying the conversation again. ${nice} removes the old copy as it goes.`;
    }
    case 'pulls':
      await ask({ type: 'pulls' });
      return 'Refreshing.';
    case 'channels':
      await ask({ type: 'channels' });
      return 'Refreshing the channel list.';
    case 'review': {
      const pr = db.pull(str(b['pr']));
      if (!pr) throw new Refusal('That pull request is not in the list any more; refresh it.');
      await ask({ type: 'review', repo: str(pr['repo']), number: Number(pr['number']) });
      return `Reviewing #${str(pr['number'])}. ${nice} posts the result on the pull request.`;
    }
    case 'secret': {
      const changed = h.companions.saveSecret(name, str(b['file']), str(b['value']));
      return changed ? `Saved; ${nice} restarts with it.` : 'No change.';
    }
    case 'decide':
    case 'undo':
    case 'change':
      if (!mineCompanion(ctx, name)) throw new Refusal('Only the person this companion works for decides for it.');
      return decide(h, name, nice, what, b);
    case 'ask': {
      const text = str(b['text']).trim();
      const channel = str(b['channel']);
      if (!text) throw new Refusal('Write what you want first.');
      if (text.length > 4000) throw new Refusal('That is too long (4000 characters at most).');
      const known = new Map((h.companions.channels(name) ?? []).map((ch) => [ch.id, ch]));
      const picked = known.get(channel);
      if (channel && !picked) throw new Refusal('Unknown channel.');
      if (picked && !picked.member) throw new Refusal(`${nice} is not in #${picked.name} yet: invite it there first.`);
      await ask({
        type: 'task',
        text,
        channel,
        review: b['review'] !== false && b['review'] !== 0 && b['review'] !== '',
      });
      // it works in your DM in the app it posts to, else its home app
      const app = picked ? picked.app || list[0] : config.read(list).home;
      return `Sent. ${nice} is on it; follow along in your ${DMS[app ?? ''] ?? DMS['slack'] ?? ''}.`;
    }
    case 'settings': {
      const f = b['person']
        ? h.companions.setPerson(name, str(b['key']), str(b['person']), b['on'] === true)
        : h.companions.setSetting(name, str(b['key']), b['value']);
      return `${f.label} saved. ${nice} picks it up within seconds.`;
    }
    default:
      throw new Refusal('Unknown action.');
  }
}

// The owner's yes or no on a decision still waiting: the companion runs it like its card's button. A yes waits
// HOLD_MS in the hub's queue first, so it can be undone; the latest answer replaces one still held.
async function decide(h: Hub, name: string, nice: string, what: string, b: Json): Promise<string> {
  const id = str(b['id']);
  if (what === 'undo') {
    if (!(await h.background.unhold(name, id))) throw new Refusal('Too late to undo: it has gone to the companion.');
    return 'Undone: nothing was sent.';
  }
  const row = h.companions
    .db(name)
    .decisions()
    .find((d) => d.id === id);
  if (what === 'decide' && typeof b['approve'] !== 'boolean') throw new Refusal('Say yes or no.');
  if (what === 'change') {
    const text = str(b['text']).trim();
    if (!text) throw new Refusal('Say what to change first.');
    if (text.length > 500) throw new Refusal('Keep it to one line (500 characters at most).');
    if (row?.state !== 'waiting')
      throw new Refusal('That is not waiting any more: it was decided, replaced or withdrawn.');
    if (!row.change) throw new Refusal(`${nice} cannot take a change to this yet: decline it and tell it why.`);
    await h.background.unhold(name, id);
    await h.background.ask(name, { type: 'change', decision: id, text });
    return `Sent: ${nice} changes it and asks you again.`;
  }
  if (row?.state !== 'waiting')
    throw new Refusal('That is not waiting any more: it was decided, replaced or withdrawn.');
  if (b['approve'] === true) {
    await h.background.hold(name, id);
    return `${row.yes}: ${nice} acts in ${(HOLD_MS / 1000).toFixed(0)} s.`;
  }
  await h.background.unhold(name, id);
  await h.background.ask(name, { type: 'decide', decision: id, approve: false });
  return `${row.no}: ${nice} is on it.`;
}

export async function service(h: Hub, ctx: Ctx, what: string, b: Json): Promise<string> {
  const name = str(b['name']);
  const snapshot = await h.host.snapshot();
  if (!containerNames(ctx.cluster, snapshot.containers.items).has(name)) throw new Refusal('Unknown container.');
  if (what === 'restart') {
    await h.host.restart(name);
    return 'Restarting.';
  }
  return 'Fetching logs…';
}

export async function configDeploy(h: Hub, ctx: Ctx, b: Json): Promise<string> {
  const id = str(b['id']);
  if (!h.stacks.list().some((s) => s.id === id)) throw new Refusal('Unknown stack.');
  await h.host.manage(ctx.viewer.email, { op: 'stack.deploy', stack: id });
  return 'Deploying; the result shows under Deploys.';
}

const SIZE = /^\d+(\.\d+)?[kmgt]?b?$/i;
const RESERVE = /^\d{1,2}%$|^\d+(\.\d+)?[kmgt]?b?$/i;

function limitArgs(b: Json): { memory?: string; cpus?: string } {
  const out: { memory?: string; cpus?: string } = {};
  const memory = str(b['memory']).trim().toLowerCase();
  const cpus = str(b['cpus']).trim().toLowerCase();
  if (memory) {
    if (memory !== 'default' && memory !== 'auto' && !SIZE.test(memory))
      throw new Refusal('Memory is a size such as 8g or 16g, or auto.');
    out.memory = memory;
  }
  if (cpus) {
    const n = Number(cpus);
    if (!(cpus === 'default' || (Number.isFinite(n) && n > 0 && n <= 512)))
      throw new Refusal('CPUs is a number such as 2 or 4.');
    out.cpus = cpus;
  }
  return out;
}

async function needWatcher(h: Hub): Promise<void> {
  if (!(await h.host.alive())) throw new Refusal(NO_WATCHER);
}

// A Manage agents job for the host queue; the toast text.
export async function manage(h: Hub, ctx: Ctx, what: string, b: Json): Promise<string> {
  await needWatcher(h);
  const by = ctx.viewer.email;
  const known = agents(ctx.cluster);
  const aid = str(b['id']).trim().toLowerCase();
  if (what === 'add') {
    let email = str(b['email']).trim().toLowerCase();
    const fixed = fixedOwner(ctx.cluster);
    if (fixed && email && email !== fixed) {
      throw new Refusal(`This setup is for one person (${fixed}): its agents are published straight on the network.`);
    }
    email ||= fixed;
    if (!ID.test(aid)) throw new Refusal('The name is lowercase letters, digits and dashes, starting with a letter.');
    if (RESERVED.has(aid)) throw new Refusal(`${aid} is a name the cluster uses itself; pick another.`);
    if (known.has(aid)) throw new Refusal(`There is already an agent called ${aid}.`);
    if (!EMAIL.test(email)) throw new Refusal('Enter the email address the person signs in with.');
    await h.host.manage(by, { op: 'agent.add', id: aid, email, ...limitArgs(b) });
    return `Adding ${aid}. Follow along below; it takes a few minutes.`;
  }
  if (!known.has(aid)) throw new Refusal('Unknown agent.');
  if (what === 'resize') {
    const args = limitArgs(b);
    if (!args.memory && !args.cpus) throw new Refusal('Nothing to change.');
    await h.host.manage(by, { op: 'agent.set', id: aid, ...args });
    return `Resizing ${aid}; it restarts with the new limits.`;
  }
  const deleteData = b['deleteData'] === true;
  if (deleteData && str(b['confirm']).trim() !== aid) throw new Refusal(`Type ${aid} to confirm deleting its files.`);
  const tied = [...companions(ctx.cluster)].filter(([, a]) => a === aid).map(([n]) => n);
  if (tied.length) throw new Refusal(`${aid} has companions (${tied.join(', ')}): remove them first, on their pages.`);
  await h.host.manage(by, { op: 'agent.remove', id: aid, deleteData });
  return `Removing ${aid}.`;
}

export async function diskSizes(h: Hub, ctx: Ctx, b: Json): Promise<string> {
  await needWatcher(h);
  const size = str(b['personSize']).trim().toLowerCase();
  const reserve = str(b['hostReserve']).trim().toLowerCase();
  if (size && size !== 'auto' && !SIZE.test(size)) throw new Refusal('The disk size is "auto" or a size such as 80g.');
  if (reserve && !RESERVE.test(reserve))
    throw new Refusal('The host reserve is a share such as 15% or a size such as 64g.');
  if (!size && !reserve) throw new Refusal('Nothing to change.');
  await h.host.manage(ctx.viewer.email, {
    op: 'storage.set',
    ...(size ? { personSize: size } : {}),
    ...(reserve ? { hostReserve: reserve } : {}),
  });
  return 'Resizing disks. Agents on a disk that shrinks stop for a few minutes.';
}

// The short tailnet name links use: a name, or '' to find it again.
export async function shortHost(h: Hub, ctx: Ctx, b: Json): Promise<string> {
  if (ctx.cluster.auth.mode !== 'tailscale') throw new Refusal('A short address is for a cluster on a tailnet.');
  await needWatcher(h);
  const name = str(b['shortHost']).trim().toLowerCase();
  if (name && !LABEL.test(name)) throw new Refusal('The short address is one name with no dots, such as box.');
  await h.host.manage(ctx.viewer.email, { op: 'address.set', shortHost: name || 'auto' });
  return name ? `Links will use ${name}.` : 'Looking for the short address.';
}

export async function storage(h: Hub, what: string): Promise<string> {
  if (what === 'rescan') {
    await h.host.call(() => h.host.api.rescan({}));
    return 'Measuring now; the breakdown updates in about a minute.';
  }
  await h.host.call(() => h.host.api.runNow({ name: 'janitor' }));
  return 'Cleanup started; the result shows below.';
}

// The Cleanup page's: a cleanup now, or a dry one that only says what it would do.
export async function cleanup(h: Hub, what: string): Promise<string> {
  if (what === 'preview') {
    await h.host.call(() => h.host.api.cleanupPreview({}));
    return 'Looking; the preview shows here in a minute or two.';
  }
  await h.host.call(() => h.host.api.runNow({ name: 'janitor' }));
  return 'Cleanup started.';
}

export async function convertRetry(h: Hub, ctx: Ctx, disk: string): Promise<string> {
  await needWatcher(h);
  if (!Object.hasOwn((await h.host.snapshot()).usage?.converts ?? {}, disk)) {
    throw new Refusal(`No conversion of the ${disk} disk to retry.`);
  }
  await h.host.call(() => h.host.api.convert({ by: ctx.viewer.email, disk }));
  return `Starting the ${disk} disk conversion again; the copy so far is kept.`;
}

const DISK_JOBS = {
  peek: ['disk.peek', 'Looking inside; its folders show here in a minute.'],
  delete: ['disk.remove', 'Deleting the disk; the result shows under Recent activity.'],
  archive: ['disk.archive', 'Moving the disk into the archive folder; the result shows under Recent activity.'],
} as const;

// Look inside, delete or archive a disk image no agent uses (agentctl disk peek | remove, run by the host).
export async function diskImage(h: Hub, ctx: Ctx, disk: string, what: keyof typeof DISK_JOBS): Promise<string> {
  await needWatcher(h);
  const image = (await h.host.snapshot()).usage?.images.find((i) => i.person === disk);
  if (!image) throw new Refusal(`No disk image ${disk}.`);
  if (image.used)
    throw new Refusal(`The ${disk} disk is in use by an agent: only an unused disk can be opened or removed here.`);
  const [op, said] = DISK_JOBS[what];
  await h.host.manage(ctx.viewer.email, { op, disk });
  return said;
}

export function secret(h: Hub, what: string, b: Json): string {
  const name = str(b['name']);
  if (what === 'save')
    return h.secrets.save(name, str(b['value'])) ? `${name} saved; it applies within 30 s.` : 'No change.';
  if (what === 'create') {
    h.secrets.save(name, str(b['value']), true);
    return `${name} added.`;
  }
  if (what === 'delete') {
    h.secrets.delete(name);
    return `${name} deleted (a copy stays in its versions).`;
  }
  if (typeof b['version'] !== 'string') throw new Refusal('Which version?');
  h.secrets.restore(name, b['version']);
  return `${name} restored; it applies within 30 s.`;
}

// The signed-in person's own iPhone (Bark) settings.
export async function notification(h: Hub, ctx: Ctx, act: string, b: Json): Promise<string> {
  const who = person(ctx);
  const known = ['test', 'mute', 'encrypt', 'minutes', 'enckey', 'key', 'unlink', 'alert'];
  if (!known.includes(act)) throw new Refusal('Unknown action.');
  if (!who) throw new Refusal('Sign in to set up notifications: they go to the phone of the person signed in.');
  const phones = h.phones;
  const test = async (): Promise<[boolean, string]> => {
    const first = [...ctx.viewer.agents][0] ?? '';
    const url = first ? h.t3.newestChatLink(first) : '';
    const body = 'If you can read this, agent notifications work.';
    const p = ping({
      person: who,
      title: 'Agents · Test',
      body,
      subtitle: 'Sent from the hub',
      level: 'timeSensitive',
      group: 'test',
      url,
    });
    return h.bark.send(p);
  };
  switch (act) {
    case 'test': {
      const [ok, detail] = await test();
      return ok ? 'Test sent.' : `Not sent: ${detail}`;
    }
    case 'mute':
      return phones.update(who, { muted: !phones.load(who).muted }).muted ? 'Muted.' : 'Unmuted.';
    case 'encrypt':
      return phones.update(who, { encrypt: !phones.load(who).encrypt }).encrypt ? 'Encryption on.' : 'Encryption off.';
    case 'minutes': {
      const n = Math.trunc(Number(b['minutes']) || 3);
      phones.update(who, { min_minutes: Math.max(0, Math.min(240, n)) });
      return 'Saved.';
    }
    case 'alert': {
      // homelab alerts are ops: an admin's alone
      if (!ctx.viewer.admin) throw new Refusal('Homelab alerts go to admins only.');
      const kind = AlertKind.safeParse(b['kind']);
      if (!kind.success) throw new Refusal('Which alert?');
      const alerts = phones.load(who).alerts;
      const on = !alerts[kind.data];
      phones.update(who, { alerts: { ...alerts, [kind.data]: on } });
      return on ? 'Alert on.' : 'Alert off.';
    }
    case 'enckey': {
      const key = str(b['key']).trim();
      if (key.length !== 16) throw new Refusal('The key is 16 characters.');
      phones.update(who, { enc_key: key });
      return 'Key saved.';
    }
    case 'key': {
      // links the person's iPhone: the key must be one this Bark server gave out, and a test push follows at once
      const key =
        str(b['deviceKey'])
          .trim()
          .replace(/^https?:\/\/[^/]+\//, '')
          .split('/')[0] ?? '';
      if (!key) throw new Refusal('Paste the key the Bark app shows under this server.');
      if (/^[0-9a-f]{64}$/.test(key)) {
        throw new Refusal("That is the phone's Apple push token. Paste the short key shown under the server in Bark.");
      }
      if (!(await h.bark.registered(key))) {
        throw new Refusal(
          "This server doesn't know that key. Add the server in Bark first (step 2), then copy its key.",
        );
      }
      phones.update(who, { device_key: key });
      const [ok, detail] = await test();
      return ok ? 'iPhone linked. A test push is on its way.' : `iPhone linked, but the test push failed: ${detail}`;
    }
    default:
      phones.update(who, { device_key: '' });
      return 'iPhone unlinked: nothing is sent until you link one again.';
  }
}

export function displayMode(h: Hub, ctx: Ctx, b: Json): string {
  setMode(h.displayFile, ctx.cluster, str(b['key']), b['value']);
  return 'Saved.';
}

export function presenting(h: Hub, b: Json): string {
  const on = b['toggle'] ? !loadDisplay(h.displayFile).presenting : Boolean(b['on']);
  setPresenting(h.displayFile, on);
  return 'Done.';
}

export { policy };
