// The hub's routes: what each answers and the display keys it needs. Agents' routes call their Accounts app (scoped to
// their owner here first); companions' read their files and ask them through the hub's queue; the cluster's call the
// host API. Docket's routes are the Docket service's own (forwarded in server.ts).
import { readFileSync } from 'node:fs';
import { exposeButton } from '@agentlab/cluster';
import { buttonOf, signApproval } from '@agentlab/contracts/approval';
import { ActInput } from '@agentlab/contracts/watch';
import * as actions from './actions.ts';
import type { AgentCompanions } from '@agentlab/contracts/accounts';
import { apps, chatApps, companions, displayName } from './cluster.ts';
import { cancelledRuns } from './notify/t3.ts';
import { mine, mineSecret } from './ctx.ts';
import { Refusal } from './store/files.ts';
import { route, Forbidden, NotFound, type Json, type Route } from './routes.ts';
import { t3Apps } from './t3open.ts';
import { accountsPage, activity, agent, agents, nav, now, overview, search } from './screens/home.ts';
import {
  companionCases,
  companionLogs,
  companionPage,
  companionRouting,
  companionRoutingTry,
  companionSecrets,
  companionTask,
  companionTasks,
} from './screens/companion.ts';
import {
  cleanup,
  config,
  configs,
  displaySettings,
  manage,
  notifications,
  secrets,
  services,
  storage,
} from './screens/system.ts';
import { channelAct, channelAdd, channelsPage } from './screens/channels.ts';
import type { View } from './screens/common.ts';
import { jobAct, jobBulk, jobDetail, jobsPage, queueAct, scheduleAct } from './screens/jobs.ts';

const AGENT = '([\\w-]+)';
const OWN = (extra: string[] = []): string[] => ['profile.{0}', 'own.{0}', ...extra];
const HUB_OWNER = 'the owner on the hub';

export const NO_APPROVAL_KEY = 'approval key not installed: run agentctl update';

// The hub's approval of a watch's act, of what the owner saw (seen: the calls' hash, or the fix's commit). With no key
// yet the owner is told so, and the log, instead of the agent refusing an unsigned act.
function hubApproval(v: View, act: { id: string; action: string; hit?: string; seen: string }): string {
  return hubSigned(v, buttonOf(act));
}

// The hub's signed approval of one button the owner pressed (@agentlab/contracts/approval).
function hubSigned(v: View, button: { action: string; value: string }): string {
  let pem: string;
  try {
    pem = readFileSync(v.hub.env.approvalKey, 'utf8');
  } catch (error) {
    v.hub.log.error(`${NO_APPROVAL_KEY} (${v.hub.env.approvalKey}: ${error instanceof Error ? error.message : ''})`);
    throw new Refusal(`Couldn't do that: ${NO_APPROVAL_KEY}.`);
  }
  return signApproval(pem, 'hub', button);
}

// An agent's public route ([public]): its owner's (or an admin's) Approve, Decline or Remove. Approve signs the route as
// the page showed it (name, port, path, when it was asked); the host serves it only with that signature, so nothing in
// the agent can approve its own route. Decline and Remove take it off and need none.
async function publicAct(v: View, agent: string, act: string, b: Record<string, unknown>): Promise<string> {
  const name = str(b['name']);
  if (!name) throw new Refusal('Which route?');
  const by = v.ctx.viewer.email || HUB_OWNER;
  const host = v.hub.host;
  if (act === 'approve') {
    const port = Number(b['port']);
    const at = Number(b['at']);
    if (!Number.isInteger(port) || !Number.isInteger(at)) throw new Refusal('That is not a public route.');
    const approval = hubSigned(v, exposeButton({ agent, name, port, path: str(b['path']), at, by }));
    const done = await host.call(() => host.api.publicApprove({ approval }));
    if (!done.ok) throw new Refusal(`Not approved: ${done.message}.`);
    return done.message;
  }
  const done = await host.call(() => host.api.publicRemove({ agent, name, by }));
  if (!done.ok) throw new Refusal(done.message);
  return act === 'decline' ? `Declined: ${name} stays private.` : done.message;
}
const COMPANION_OWN = (extra: string[] = []): string[] => ['companion.{0}', 'owncompanion.{0}', ...extra];

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

// The name of a secret this admin may open: another person's companion's secrets are refused.
function ownSecret(v: View, name: string): string {
  if (!mineSecret(v.ctx, name)) throw new Forbidden();
  return name;
}

function int(v: unknown, fallback: number): number {
  const n = Number.parseInt(str(v), 10);
  return Number.isNaN(n) ? fallback : n;
}

async function nudges(v: View, agentId: string): Promise<Json> {
  const out = await v.hub.agents.get(agentId, 'nudges', {});
  v.hub.t3.keepCancelled(agentId, cancelledRuns(out.nudges));
  return { nudges: out.nudges.map((n) => ({ ...n, link: v.hub.t3.threadLink(agentId, n.thread) })) };
}

const WAITING: ReadonlySet<string> = new Set(['scheduled', 'failed']); // a nudge that will still say continue

// The chats a usage limit paused, as the agent's card counts them, each with who continues it: its restart (an open
// nudge), the companion whose task it is, or nobody ('you'); 'unknown' while the Accounts app can't say.
async function paused(v: View, agentId: string): Promise<Json> {
  const listed = await v.hub.agents.get(agentId, 'nudges', {}).then(
    (out) => out.nudges,
    () => null,
  );
  if (listed) v.hub.t3.keepCancelled(agentId, cancelledRuns(listed));
  const chats = v.hub.t3.paused(agentId);
  const nudgeOf = new Map((listed ?? []).map((n) => [n.run, n]));
  const background = chats.filter((c) => c.background).map((c) => c.thread);
  const companionOf = new Map<string, string>();
  for (const [name, agent] of companions(v.ctx.cluster)) {
    if (agent !== agentId || !background.length) continue;
    for (const chat of v.hub.companions.db(name).t3Chats(background))
      companionOf.set(chat, displayName(v.ctx.cluster, name));
  }
  return {
    chats: chats.map((c) => {
      const nudge = nudgeOf.get(c.run) ?? null;
      const companion = companionOf.get(c.thread) ?? '';
      const by =
        listed === null ? 'unknown' : nudge && WAITING.has(nudge.state) ? 'restart' : companion ? 'companion' : 'you';
      return { ...c, by, companion, nudge, link: v.hub.t3.threadLink(agentId, c.thread) };
    }),
  };
}

export const GET: readonly Route[] = [
  route('GET', '/api/nav', null, (v) => nav(v)),
  route('GET', '/api/chat-apps', null, () => chatApps()),
  route('GET', '/api/overview', null, (v) => overview(v)),
  route('GET', '/api/now', null, (v) => now(v)),
  route('GET', '/api/activity', 'overview.activity', (v, _m, q) =>
    activity(v, str(q['show']) || 'all', int(q['page'], 0)),
  ),
  route('GET', '/api/push', 'overview.needs', (v) => ({
    key: v.hub.webpush.publicKey(),
    devices: v.hub.webpush.subscriptions(v.ctx.viewer.email).length,
  })),
  route('GET', '/api/search', null, (v, _m, q) => search(v, str(q['q']))),
  route('GET', '/api/t3-apps', null, (v) => t3Apps(v)),
  route('GET', '/api/agents', 'page.agents', (v) => agents(v)),
  route('GET', `/api/agents/${AGENT}`, 'profile.{0}', (v, m) => agent(v, m[0] ?? '')),
  route('GET', `/api/agents/${AGENT}/accounts`, OWN(), async (v, m) =>
    accountsPage(v.ctx, m[0] ?? '', await v.hub.agents.get(m[0] ?? '', 'page', {})),
  ),
  route('GET', `/api/agents/${AGENT}/accounts/env-value`, OWN(['agent.env']), async (v, m, q) => {
    try {
      return await v.hub.agents.get(m[0] ?? '', 'envValue', { k: str(q['k']).replace(/\W/g, '') });
    } catch (error) {
      throw new Refusal('Not available.', { cause: error });
    }
  }),
  route('GET', `/api/agents/${AGENT}/onboarding`, OWN(), (v, m) => v.hub.agents.get(m[0] ?? '', 'onboarding', {})),
  route('GET', `/api/agents/${AGENT}/devices`, OWN(['agent.pairing']), (v, m) =>
    v.hub.agents.get(m[0] ?? '', 'devices', {}),
  ),
  route('GET', `/api/agents/${AGENT}/nudges`, OWN(), (v, m) => nudges(v, m[0] ?? '')),
  // the agent's chats that failed in the last 6 hours, each with why and whether it has worked since
  route('GET', `/api/agents/${AGENT}/failed`, OWN(), (v, m) => {
    const id = m[0] ?? '';
    return { chats: v.hub.t3.failed(id).map((c) => ({ ...c, link: v.hub.t3.threadLink(id, c.thread) })) };
  }),
  // the chats a usage limit paused (the card's count), each with who continues it
  route('GET', `/api/agents/${AGENT}/paused`, OWN(), (v, m) => paused(v, m[0] ?? '')),
  // the agent's companions as its owner keeps them: role, prompt, model, connectors and Docket tools
  route('GET', `/api/agents/${AGENT}/companions`, OWN(), async (v, m): Promise<AgentCompanions> => {
    const r = await v.hub.agents.get(m[0] ?? '', 'companions', {});
    const cluster = v.hub.cluster();
    return {
      ...r,
      companions: r.companions.map((c) => ({ ...c, apps: c.container ? apps(cluster, c.container) : [] })),
    };
  }),
  // the agent's background jobs (its owner's to see, retry or dismiss)
  route('GET', `/api/agents/${AGENT}/jobs`, OWN(), async (v, m) => ({ jobs: await v.hub.agents.jobs(m[0] ?? '') })),
  // the agent's PR watches: each one's machine state, claims and checks, hits and fixes (its owner's only), with links
  // to its T3 chat and its check chat
  route('GET', `/api/agents/${AGENT}/watches`, OWN(), async (v, m) => {
    const id = m[0] ?? '';
    const r = await v.hub.agents.watches(id);
    const link = (thread: string) => (thread ? v.hub.t3.threadLink(id, thread) : '');
    return {
      ...r,
      watches: r.watches.map((w) => ({
        ...w,
        link: link(w.thread),
        checks: { ...w.checks, link: link(w.checks.thread) },
      })),
    };
  }),
  route('GET', '/api/companions/([\\w-]+)', 'companion.{0}', (v, m) => companionPage(v, m[0] ?? '')),
  route('GET', '/api/companions/([\\w-]+)/secrets', COMPANION_OWN(), (v, m) => companionSecrets(v.hub, m[0] ?? '')),
  // ?show=you|open|all&limit=25: a page of the cases and every filter's count
  route('GET', '/api/companions/([\\w-]+)/cases', COMPANION_OWN(), (v, m, q) =>
    companionCases(v, m[0] ?? '', str(q['show']) || 'all', int(q['limit'], 25)),
  ),
  // ?kind=all|task|review|errand&outcome=any|done|failed|working&who=*|me|@Name&page=0&limit=12
  route('GET', '/api/companions/([\\w-]+)/tasks', COMPANION_OWN(), (v, m, q) =>
    companionTasks(
      v,
      m[0] ?? '',
      str(q['kind']),
      str(q['outcome']),
      str(q['who']),
      Math.max(int(q['page'], 0), 0),
      Math.min(Math.max(int(q['limit'], 12), 1), 100),
    ),
  ),
  // one task with its whole ledger (its id is URL-encoded: 'C0ABC:1712.5')
  route('GET', '/api/companions/([\\w-]+)/tasks/([^/]+)', COMPANION_OWN(), (v, m) => {
    const found = companionTask(v, m[0] ?? '', decodeURIComponent(m[1] ?? ''));
    if (!found) throw new NotFound();
    return found;
  }),
  route('GET', '/api/companions/([\\w-]+)/secrets/value', COMPANION_OWN(), (v, m, q) => {
    try {
      return { value: v.hub.secrets.value(`companions/${m[0] ?? ''}/${str(q['file'])}`) };
    } catch (error) {
      throw new NotFound(undefined, { cause: error });
    }
  }),
  route('GET', '/api/companions/([\\w-]+)/logs', COMPANION_OWN(), (v, m) => companionLogs(v.hub, m[0] ?? '')),
  route('GET', '/api/companions/([\\w-]+)/routing', COMPANION_OWN(['companion.settings']), (v, m) =>
    companionRouting(v, m[0] ?? ''),
  ),
  route('GET', '/api/companions/([\\w-]+)/instructions', COMPANION_OWN(['companion.settings']), (v, m) => {
    const name = m[0] ?? '';
    return { instructions: v.hub.companions.config(name).instructions(v.hub.companions.apps(name)) };
  }),
  // what the hub asked this companion that didn't go through, with why
  route('GET', '/api/companions/([\\w-]+)/asks', COMPANION_OWN(), async (v, m) => ({
    jobs: await v.hub.background.failedAsks(m[0] ?? ''),
  })),
  // the companion's own background jobs (reviews, turns, sends): its owner's to see, retry or dismiss
  route('GET', '/api/companions/([\\w-]+)/jobs', COMPANION_OWN(), async (v, m) => ({
    jobs: await v.hub.companionApi.jobs(m[0] ?? ''),
  })),
  // the viewer's chat-app channels (others' app and state for an admin); channels.ts scopes each
  route('GET', '/api/channels', 'page.channels', (v) => channelsPage(v)),
  // every background job the viewer may see (theirs to control, others' status for an admin); jobs.ts scopes each
  route('GET', '/api/jobs', 'page.jobs', (v) => jobsPage(v)),
  route('GET', '/api/jobs/one', 'page.jobs', (v, _m, q) =>
    jobDetail(v, str(q['source']), str(q['queue']), str(q['id'])),
  ),
  route('GET', '/api/manage', 'page.manage', (v) => manage(v)),
  route('GET', '/api/manage/jobs/([A-Za-z0-9-]+)/log', 'page.manage', async (v, m) =>
    v.hub.host.call(() => v.hub.host.api.jobLog({ id: m[0] ?? '' })),
  ),
  route('GET', '/api/host/schedules', 'page.manage', (v) => v.hub.host.call(() => v.hub.host.api.schedules({}))),
  route('GET', '/api/services', 'page.services', (v) => services(v)),
  route('GET', '/api/logs', 'page.services', async (v, _m, q) => {
    const name = str(q['name']);
    const known = (await v.hub.host.snapshot()).containers.items.some((r) => r.name === name);
    if (!known) return { text: '', at: 0 };
    return v.hub.host.call(() => v.hub.host.api.logs({ container: name }));
  }),
  route('GET', '/api/configs', 'page.config', (v) => configs(v)),
  route('GET', '/api/config', 'page.config', async (v, _m, q) => {
    const found = await config(v, str(q['id']));
    if (!found) throw new NotFound();
    return found;
  }),
  route('GET', '/api/storage', 'page.storage', (v) => storage(v)),
  route('GET', '/api/cleanup', 'page.cleanup', (v) => cleanup(v)),
  route('GET', '/api/secrets', 'page.secrets', (v) => secrets(v)),
  route('GET', '/api/secrets/value', 'page.secrets', (v, _m, q) => {
    const name = ownSecret(v, str(q['name']));
    try {
      return { value: v.hub.secrets.value(name) };
    } catch (error) {
      throw new NotFound(undefined, { cause: error });
    }
  }),
  route('GET', '/api/secrets/versions', 'page.secrets', (v, _m, q) => ({
    versions: v.hub.secrets.versions(ownSecret(v, str(q['name']))),
  })),
  route('GET', '/api/notifications', 'page.notifications', (v) => notifications(v)),
  route('GET', '/api/display', 'display', (v) => displaySettings(v.ctx)),
];

// A change on the agent's, answered with `said` once it went through.
async function agentPost(make: () => Promise<unknown>, said: string): Promise<string> {
  await make();
  return said;
}

export const POST: readonly Route[] = [
  route('POST', '/api/jobs/act', 'page.jobs', (v, _m, b) => jobAct(v, b)),
  route('POST', '/api/jobs/bulk', 'page.jobs', (v, _m, b) => jobBulk(v, b)),
  route('POST', '/api/jobs/queue', 'page.jobs', (v, _m, b) => queueAct(v, b)),
  route('POST', '/api/jobs/schedule', 'page.jobs', (v, _m, b) => scheduleAct(v, b)),
  route('POST', `/api/agents/${AGENT}/accounts/act`, OWN(), async (v, m, b) => {
    const out = await v.hub.agents.post(m[0] ?? '', 'act', { ...b, action: str(b['action']), p: str(b['p']) });
    return out.message || 'Done.';
  }),
  route('POST', `/api/agents/${AGENT}/accounts/env/(set|delete|import)`, OWN(['agent.env']), async (v, m, b) => {
    const agentId = m[0] ?? '';
    const what = m[1] ?? '';
    try {
      const out =
        what === 'set'
          ? await v.hub.agents.post(agentId, 'envSet', { key: str(b['key']), value: str(b['value']) })
          : what === 'delete'
            ? await v.hub.agents.post(agentId, 'envDelete', { key: str(b['key']) })
            : await v.hub.agents.post(agentId, 'envImport', { text: str(b['text']) });
      if (out.errors.length) throw new Refusal(out.errors.join('; '));
    } catch (error) {
      if (error instanceof Refusal && error.message.endsWith('is not reachable right now.')) throw error;
      if (error instanceof Refusal) throw new Refusal(error.message || 'Not saved.', { cause: error });
      throw error;
    }
    return what === 'delete' ? 'Removed.' : 'Saved.';
  }),
  route('POST', `/api/agents/${AGENT}/onboarding/finish`, OWN(), (v, m) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'finishOnboarding', {}), 'All set.'),
  ),
  route('POST', `/api/agents/${AGENT}/pair`, OWN(), (v, m, b) =>
    v.hub.agents.post(m[0] ?? '', 'pair', {
      kind: b['kind'] === 'app' ? 'app' : 'browser',
      label: str(b['label']),
      host: v.ctx.host,
    }),
  ),
  route('POST', `/api/agents/${AGENT}/nudges/now`, OWN(), (v, m, b) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'nudgeNow', { run: str(b['run']) }), 'Said continue.'),
  ),
  route('POST', `/api/agents/${AGENT}/nudges/all`, OWN(), async (v, m) => {
    const { continued, refused, settled } = await v.hub.agents.post(m[0] ?? '', 'nudgeAll', {});
    if (!continued && !refused.length && !settled.length) throw new Refusal('Nothing is waiting to be nudged.');
    const chats = (n: number) => `${n} chat${n === 1 ? '' : 's'}`;
    const left = settled.length ? ` Left ${chats(settled.length)} alone: settled.` : '';
    if (!continued && !refused.length) return left.trim();
    const said = `Said continue to ${chats(continued)}.`;
    if (!refused.length) return `${said}${left}`;
    const [first] = refused;
    const more = refused.length > 1 ? `, and ${refused.length - 1} more` : '';
    const why = first ? `"${first.title || 'Untitled chat'}": ${first.why}${more}` : '';
    if (!continued) throw new Refusal(`None continued (${why}).${left}`);
    return `${said} ${refused.length} didn't (${why}).${left}`;
  }),
  route('POST', `/api/agents/${AGENT}/nudges/cancel`, OWN(), (v, m, b) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'nudgeCancel', { run: str(b['run']) }), "It won't be continued."),
  ),
  route('POST', `/api/agents/${AGENT}/nudges/restore`, OWN(), (v, m, b) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'nudgeRestore', { run: str(b['run']) }), 'Scheduled again.'),
  ),
  route('POST', `/api/agents/${AGENT}/devices/revoke`, OWN(['agent.pairing']), (v, m, b) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'revokeDevice', { id: str(b['id']) }), 'Signed out.'),
  ),
  // a companion as its owner keeps it on the agent (role, prompt, model, connectors, Docket tools)
  route('POST', `/api/agents/${AGENT}/companions/save`, OWN(), (v, m, b) =>
    v.hub.agents.post(m[0] ?? '', 'saveCompanion', b),
  ),
  // a PR watch, started or acted on as the owner from the hub (where a watch's notices go is never the hub's to say)
  route('POST', `/api/agents/${AGENT}/watches/start`, OWN(), (v, m, b) => {
    const hours = typeof b['hours'] === 'number' ? b['hours'] : undefined;
    return v.hub.agents.watch(m[0] ?? '', { start: { pr: str(b['pr']), hours, by: HUB_OWNER } });
  }),
  route('POST', `/api/agents/${AGENT}/watches/act`, OWN(), (v, m, b) => {
    const { approval: _, seen, ...asked } = b; // never the browser's approval: the hub signs
    const input = ActInput.safeParse({ ...asked, by: HUB_OWNER });
    if (!input.success) throw new Refusal('That is not something a watch does.');
    const act = input.data;
    // the owner's Allow, Merge and Undo here carry the hub's signed approval of what the page showed them (the agent
    // refuses it when that changed since): the agent's own chats can't make one
    if (act.action === 'confirm' || act.action === 'merge' || act.action === 'undo')
      act.approval = hubApproval(v, { ...act, seen: str(seen) });
    return v.hub.agents.watch(m[0] ?? '', { act });
  }),
  // the agent's owner, or an admin (own.{0} is the owner's alone)
  route('POST', `/api/agents/${AGENT}/public/(approve|decline|remove)`, 'profile.{0}', (v, m, b) => {
    if (!mine(v.ctx, m[0] ?? '') && !v.ctx.viewer.admin) throw new Forbidden();
    return publicAct(v, m[0] ?? '', m[1] ?? '', b);
  }),
  route('POST', `/api/agents/${AGENT}/companions/delete`, OWN(), (v, m, b) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'deleteCompanion', { id: str(b['id']) }), 'Removed.'),
  ),
  route('POST', `/api/agents/${AGENT}/companions/tools`, OWN(), (v, m, b) =>
    agentPost(() => v.hub.agents.post(m[0] ?? '', 'setTools', b as never), 'Saved.'),
  ),
  route('POST', `/api/agents/${AGENT}/jobs/(retry|dismiss)`, OWN(), async (v, m, b) => {
    await v.hub.agents.job(m[0] ?? '', m[1] === 'retry' ? 'retry' : 'dismiss', str(b['queue']), str(b['id']));
    return m[1] === 'retry' ? 'Trying it again.' : 'Dismissed.';
  }),
  // restarting keeps the lab running, so an admin may; everything else on a companion is its owner's
  route('POST', '/api/companions/([\\w-]+)/(restart)', 'companion.{0}', (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route(
    'POST',
    '/api/companions/([\\w-]+)/(remove|settings|remirror|stop|connect|disconnect)',
    COMPANION_OWN(),
    (v, m, b) => actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/(ask)', COMPANION_OWN(['companion.ask']), (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/(decide|undo|change)', COMPANION_OWN(['companion.approvals']), (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/(poll)', COMPANION_OWN(['companion.polls']), (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/(pulls|review)', COMPANION_OWN(['companion.pulls']), (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/(secret)', COMPANION_OWN(['companion.settings']), (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route(
    'POST',
    '/api/companions/([\\w-]+)/(channels|home|pause|test|whatsapp-allow|whatsapp-deny)',
    COMPANION_OWN(['companion.settings']),
    (v, m, b) => actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route(
    'POST',
    '/api/companions/([\\w-]+)/(notice|rule|rule-delete|rule-move|instructions|feature)',
    COMPANION_OWN(['companion.settings']),
    (v, m, b) => actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/routing/try', COMPANION_OWN(['companion.settings']), (v, m, b) =>
    companionRoutingTry(v, m[0] ?? '', b),
  ),
  route('POST', '/api/companions/([\\w-]+)/asks/(retry|dismiss)', COMPANION_OWN(), async (v, m, b) => {
    const act = m[1] === 'retry' ? 'retry' : 'dismiss';
    if (!(await v.hub.background.againAsk(m[0] ?? '', str(b['id']), act)))
      throw new Refusal('That is not a failed ask any more.');
    return act === 'retry' ? 'Trying it again.' : 'Dismissed.';
  }),
  route('POST', '/api/companions/([\\w-]+)/jobs/(retry|dismiss)', COMPANION_OWN(), async (v, m, b) => {
    const act = m[1] === 'retry' ? 'retry' : 'dismiss';
    await v.hub.companionApi.job(m[0] ?? '', act, str(b['queue']), str(b['id']));
    return act === 'retry' ? 'Trying it again.' : 'Dismissed.';
  }),
  // a channel is its owner's alone: channels.ts refuses anyone else, admins included
  route('POST', '/api/channels', 'page.channels', (v, _m, b) => channelAdd(v, b)),
  route(
    'POST',
    '/api/channels/([a-z][a-z0-9-]{1,40})/(secret|pause|resume|restart|whatsapp-link|remove|attach|detach|move|label)',
    'page.channels',
    (v, m, b) => channelAct(v, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/manage/(add|resize|remove)', 'page.manage', (v, m, b) =>
    actions.manage(v.hub, v.ctx, m[0] ?? '', b),
  ),
  route('POST', '/api/manage/disks', 'page.manage', (v, _m, b) => actions.diskSizes(v.hub, v.ctx, b)),
  route('POST', '/api/manage/address', 'page.manage', (v, _m, b) => actions.shortHost(v.hub, v.ctx, b)),
  route('POST', '/api/host/jobs/(retry|dismiss)', 'page.manage', async (v, m, b) => {
    const ref = { queue: str(b['queue']), id: str(b['id']) };
    await v.hub.host.call(() => (m[0] === 'retry' ? v.hub.host.api.retry(ref) : v.hub.host.api.dismiss(ref)));
    return m[0] === 'retry' ? 'Trying it again.' : 'Dismissed.';
  }),
  route('POST', '/api/host/schedules/run', 'page.manage', async (v, _m, b) => {
    const name = str(b['name']);
    if (!['janitor', 'backup', 'update', 'deps-upgrade'].includes(name)) throw new Refusal('Unknown schedule.');
    await v.hub.host.call(() => v.hub.host.api.runNow({ name: name as 'janitor' }));
    return 'Started; it shows below.';
  }),
  route('POST', '/api/services/(restart|logs)', 'page.services', (v, m, b) =>
    actions.service(v.hub, v.ctx, m[0] ?? '', b),
  ),
  route('POST', '/api/config/deploy', 'page.config', (v, _m, b) => actions.configDeploy(v.hub, v.ctx, b)),
  route('POST', '/api/storage/(rescan|cleanup)', ['page.storage', 'storage.manage'], (v, m) =>
    actions.storage(v.hub, m[0] ?? ''),
  ),
  route('POST', '/api/cleanup/(run|preview)', 'page.cleanup', (v, m) => actions.cleanup(v.hub, m[0] ?? '')),
  route('POST', '/api/storage/convert/([a-z0-9-]+)/retry', ['page.storage', 'storage.manage'], (v, m) =>
    actions.convertRetry(v.hub, v.ctx, m[0] ?? ''),
  ),
  route('POST', '/api/storage/disk/([a-z0-9-]+)/(peek|delete|archive)', ['page.storage', 'storage.manage'], (v, m) =>
    actions.diskImage(v.hub, v.ctx, m[0] ?? '', (m[1] ?? 'peek') as 'peek'),
  ),
  route('POST', '/api/secrets/(save|create|delete|restore)', 'page.secrets', (v, m, b) =>
    actions.secret(v.hub, m[0] ?? '', { ...b, name: ownSecret(v, str(b['name'])) }),
  ),
  route('POST', '/api/notify/(test|mute|encrypt|minutes|enckey|key|unlink|alert)', 'page.notifications', (v, m, b) =>
    actions.notification(v.hub, v.ctx, m[0] ?? '', b),
  ),
  route('POST', '/api/display/mode', 'display', (v, _m, b) => actions.displayMode(v.hub, v.ctx, b)),
  route('POST', '/api/display/presenting', 'display', (v, _m, b) => actions.presenting(v.hub, b)),
  // this browser's push subscription, the signed-in person's own
  route('POST', '/api/push/(subscribe|unsubscribe)', 'overview.needs', (v, m, b) =>
    m[0] === 'subscribe'
      ? v.hub.webpush.subscribe(v.ctx.viewer.email, b['subscription'])
      : v.hub.webpush.unsubscribe(v.ctx.viewer.email, str(b['endpoint'])),
  ),
  // a row of your own inbox, put off (or brought back): never an answer to it
  route('POST', '/api/inbox/snooze', 'overview.needs', (v, _m, b) =>
    v.hub.inbox.snooze(v.ctx.viewer.email, str(b['key']), Number(b['until']) || 0),
  ),
];
