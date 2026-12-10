// The hub's routes: what each answers and the display keys it needs. Agents' routes call their Accounts app (scoped to
// their owner here first); companions' read their files and ask them through the hub's queue; the cluster's call the
// host API. Docket's routes are the Docket service's own (forwarded in server.ts).
import { readFileSync } from 'node:fs';
import { plural } from '@agentlab/core/text-rules';
import { buttonOf, signApproval } from '@agentlab/platform/auth/approval';
import { ActInput } from '@agentlab/core/watch';
import { ModelSettings } from '@agentlab/core/models';
import { CHANNEL_ID } from '@agentlab/core/names';
import { KeepaliveSave } from '@agentlab/core/keepalive';
import * as actions from './actions.ts';
import type { AgentCompanions } from '@agentlab/core/accounts';
import { companions, displayName } from '@agentlab/platform/cluster';
import { accountsPage, AGENTS_ROUTES, apps, chatApps, type View } from '@/features/agents/index.ts';
import { cancelledRuns } from '@/features/chats/index.ts';
import { COMPUTERS_ROUTES } from '@/features/computers/index.ts';
import { DEPLOYS_ROUTES } from '@/features/deploys/index.ts';
import { DISPLAY_ROUTES } from '@/features/display/index.ts';
import { INBOX_ROUTES, watchAsks } from '@/features/inbox/index.ts';
import { JOBS_ROUTES } from '@/features/jobs/index.ts';
import { OVERVIEW_ROUTES } from '@/features/overview/index.ts';
import { PAIRING_ROUTES } from '@/features/pairing/index.ts';
import { PUSH_ROUTES } from '@/features/push/index.ts';
import { ROUTING_ROUTES } from '@/features/routing-rules/index.ts';
import { SECRETS_ROUTES } from '@/features/secrets/index.ts';
import { STACKS_ROUTES } from '@/features/stacks/index.ts';
import { STORAGE_ROUTES } from '@/features/storage/index.ts';
import { Refusal } from '@/core/answer.ts';
import { COMPANION_OWN, OWN, route, NotFound, type Json, type Route } from './routes.ts';
import {
  companionCases,
  companionLogs,
  companionPage,
  companionSecrets,
  companionTask,
  companionTasks,
} from '@/features/companions/index.ts';
import { cleanup } from '@/features/cleanup/index.ts';
import { asString as str } from '@agentlab/platform/utils/json';
import { channelAct, channelAdd, channelsPage } from '@/features/channels/index.ts';
import { int } from '@/core/utils/query.ts';

const AGENT = '([\\w-]+)';
const HUB_OWNER = 'the owner on the hub';

export const NO_APPROVAL_KEY = 'approval key not installed: run agentctl update';

// The hub's approval of a watch's act, of what the owner saw (seen: the calls' hash, or the fix's commit). With no key
// yet the owner is told so, and the log, instead of the agent refusing an unsigned act.
function hubApproval(v: View, act: { id: string; action: string; hit?: string; seen: string }): string {
  let pem: string;
  try {
    pem = readFileSync(v.hub.env.approvalKey, 'utf8');
  } catch (error) {
    v.hub.log.error(`${NO_APPROVAL_KEY} (${v.hub.env.approvalKey}: ${error instanceof Error ? error.message : ''})`);
    throw new Refusal(`Couldn't do that: ${NO_APPROVAL_KEY}.`);
  }
  return signApproval(pem, 'hub', buttonOf(act));
}

async function nudges(v: View, agentId: string): Promise<Json> {
  const out = await v.hub.agents.get(agentId, 'nudges', {});
  v.hub.t3.keepCancelled(agentId, cancelledRuns(out.nudges));
  await v.hub.t3.fresh(agentId); // the chat links name the agent's T3 environment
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
  await v.hub.t3.fresh(agentId);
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

const GETS: readonly Route[] = [
  route('GET', '/api/chat-apps', null, () => chatApps()),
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
  // the model tiers as T3 reports them and the owner's model settings (Token efficiency mode)
  route('GET', `/api/agents/${AGENT}/models`, OWN(), (v, m) => v.hub.agents.get(m[0] ?? '', 'models', {})),
  // keeping each signed-in provider's usage window running: its switch and each provider's last and next ping
  route('GET', `/api/agents/${AGENT}/keepalive`, OWN(), (v, m) => v.hub.agents.get(m[0] ?? '', 'keepalive', {})),
  route('GET', `/api/agents/${AGENT}/devices`, OWN(['agent.pairing']), (v, m) =>
    v.hub.agents.get(m[0] ?? '', 'devices', {}),
  ),
  route('GET', `/api/agents/${AGENT}/nudges`, OWN(), (v, m) => nudges(v, m[0] ?? '')),
  // the agent's chats that failed in the last 6 hours, each with why and whether it has worked since
  route('GET', `/api/agents/${AGENT}/failed`, OWN(), async (v, m) => {
    const id = m[0] ?? '';
    await v.hub.t3.fresh(id);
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
    const [r] = await Promise.all([v.hub.agents.watches(id), v.hub.t3.fresh(id)]);
    const link = (thread: string) => (thread ? v.hub.t3.threadLink(id, thread) : '');
    return {
      ...r,
      waiting: watchAsks(r.watches),
      group: { ...r.group, link: link(r.group.thread) },
      watches: r.watches.map((w) => ({
        ...w,
        link: link(w.thread),
        checks: { ...w.checks, link: link(w.checks.thread) },
      })),
    };
  }),
  route('GET', '/api/companions/([\\w-]+)', 'companion:{0}', (v, m) => companionPage(v, m[0] ?? '')),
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
  route('GET', '/api/cleanup', 'page.cleanup', (v) => cleanup(v)),
];

// A change on the agent's, answered with `said` once it went through.
async function agentPost(make: () => Promise<unknown>, said: string): Promise<string> {
  await make();
  return said;
}

const POSTS: readonly Route[] = [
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
    const chats = (n: number) => plural(n, 'chat');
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
  route('POST', `/api/agents/${AGENT}/keepalive`, OWN(), (v, m, b) => {
    const saved = KeepaliveSave.safeParse(b);
    if (!saved.success) throw new Refusal('That setting is not valid.');
    return v.hub.agents.post(m[0] ?? '', 'saveKeepalive', saved.data);
  }),
  // the owner's model settings saved whole
  route('POST', `/api/agents/${AGENT}/models`, OWN(), (v, m, b) => {
    const settings = ModelSettings.safeParse(b);
    if (!settings.success) throw new Refusal('Those model settings are not valid.');
    return v.hub.agents.post(m[0] ?? '', 'saveModels', settings.data);
  }),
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
    // several PRs (the list's selection, or a pasted list) start as one batch under one shared check
    const prs = Array.isArray(b['prs']) ? b['prs'].map(str).filter(Boolean) : [];
    if (prs.length > 1) return v.hub.agents.watch(m[0] ?? '', { startMany: { prs, hours, by: HUB_OWNER } });
    return v.hub.agents.watch(m[0] ?? '', { start: { pr: prs[0] ?? str(b['pr']), hours, by: HUB_OWNER } });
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
  route('POST', '/api/companions/([\\w-]+)/(restart)', 'companion:{0}', (v, m, b) =>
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
  route('POST', '/api/companions/([\\w-]+)/(feature)', COMPANION_OWN(['companion.settings']), (v, m, b) =>
    actions.companion(v.hub, v.ctx, m[0] ?? '', m[1] ?? '', b),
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
    `/api/channels/(${CHANNEL_ID.source.slice(1, -1)})/(secret|pause|resume|restart|whatsapp-link|remove|attach|detach|move|label)`,
    'page.channels',
    (v, m, b) => channelAct(v, m[0] ?? '', m[1] ?? '', b),
  ),
  route('POST', '/api/cleanup/(run|preview)', 'page.cleanup', (v, m) => actions.cleanup(v.hub, m[0] ?? '')),
];

// Every route, each feature's own beside the ones not moved into a feature yet.
const ROUTES: readonly Route[] = [
  ...OVERVIEW_ROUTES,
  ...AGENTS_ROUTES,
  ...INBOX_ROUTES,
  ...JOBS_ROUTES,
  ...DEPLOYS_ROUTES,
  ...STACKS_ROUTES,
  ...STORAGE_ROUTES,
  ...SECRETS_ROUTES,
  ...PUSH_ROUTES,
  ...DISPLAY_ROUTES,
  ...ROUTING_ROUTES,
  ...PAIRING_ROUTES,
  ...COMPUTERS_ROUTES,
  ...GETS,
  ...POSTS,
];

export const GET: readonly Route[] = ROUTES.filter((r) => r.method === 'GET');
export const POST: readonly Route[] = ROUTES.filter((r) => r.method === 'POST');
