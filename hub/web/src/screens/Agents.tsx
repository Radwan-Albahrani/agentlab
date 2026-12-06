import { Link } from 'react-router';
import { useAgents, useNav, useNowBoard } from '../api/queries';
import type { AgentCard, NowAgent } from '../api/types';
import { AGENT_STATES, agentState, ONLINE } from '../lib/agentState';
import { chatApp, resumesLabel } from '../lib/companion';
import { glanceOf, OTHERS_LINE, statsOf, totalsOf, type Totals } from '../lib/fleet';
import { gbFromMB, pct, plural } from '../lib/format';
import { peopleOnline } from '../lib/hostAgent';
import { useWide } from '../lib/useMedia';
import { useCanSee } from '../api/useCanSee';
import {
  AgentGlanceCard,
  AgentGrid,
  AgentMark,
  Button,
  EmptyState,
  Footnote,
  GlanceStrip,
  Group,
  Icon,
  page,
  Row,
  Screen,
  SectionHeader,
  SkeletonRows,
  Stack,
  Status,
  type GlanceTile,
} from '../ds';
import { HostAgentCard } from './host';

function AgentRow({ a, now }: { a: AgentCard; now?: NowAgent }) {
  const online = ONLINE[a.state ?? (a.online ? 'online' : 'offline')];
  const work = now && a.online ? agentState(now) : null;
  const shown = work && work.state !== 'done' ? AGENT_STATES[work.state] : null;
  return (
    <Row
      icon={<AgentMark name={a.name} />}
      title={a.name}
      detail={work?.step ?? online.label}
      trailing={
        shown ? (
          <Status tone={shown.tone} live={work?.state === 'working'}>
            {shown.label}
          </Status>
        ) : (
          <Status tone={online.tone}>{online.label}</Status>
        )
      }
      chevron
      render={page(`/agents/${a.name}`)}
    />
  );
}

/** A desktop's card for one agent: where it stands, what it is doing, its counts and its companions. */
function AgentGlance({ a, now, waitingOf }: { a: AgentCard; now?: NowAgent; waitingOf: (name: string) => number }) {
  const g = glanceOf(a, now);
  const live = a.online ? now : undefined;
  const r = a.resources;
  return (
    <AgentGlanceCard
      name={a.name}
      to={`/agents/${a.name}`}
      state={{ label: g.label, tone: g.tone, live: g.live }}
      since={g.since}
      line={g.line}
      quiet={g.line === OTHERS_LINE}
      stats={live && statsOf(live)}
      notes={g.notes}
      meter={
        r?.limitMB
          ? { value: pct(r.usedMB, r.limitMB), label: `Memory · ${gbFromMB(r.usedMB)} of ${gbFromMB(r.limitMB, 0)} GB` }
          : undefined
      }
      companions={(a.companions ?? []).map((c) => ({
        name: c.name,
        title: c.display,
        app: c.app ?? c.apps[0] ?? '',
        detail: c.apps.map((x) => chatApp(x).name).join(', ') || 'Companion',
        live: c.live,
        waiting: waitingOf(c.name),
        to: `/companions/${c.name}`,
      }))}
      noCompanions="No companion"
    />
  );
}

function glanceTiles(t: Totals, soonest: number | null): GlanceTile[] {
  return [
    { label: 'Working', value: t.working, tone: 'info', detail: t.working === 1 ? 'chat running' : 'chats running' },
    { label: 'Waiting on you', value: t.you, tone: 'warn', detail: 'chats and companions', to: '/' },
    { label: 'Paused', value: t.paused, tone: 'idle', detail: t.paused && soonest ? resumesLabel(soonest) : 'usage limit' },
    { label: 'Stuck', value: t.stuck, tone: 'bad', detail: 'failing in the last 6 h' },
    { label: 'Agents online', value: t.online, tone: t.online === t.agents ? 'ok' : 'warn', detail: `of ${t.agents}` },
    {
      label: 'Companions live',
      value: t.live,
      tone: t.live === t.companions ? 'ok' : 'warn',
      detail: `of ${t.companions}`,
      to: '/companions',
    },
  ];
}

export default function Agents() {
  const agents = useAgents();
  const canSee = useCanSee();
  const wide = useWide();
  const nav = useNav().data;
  const now = useNowBoard().data?.agents ?? [];
  const all = agents.data?.agents ?? [];
  const host = all.find((a) => a.host);
  const mine = all.filter((a) => !a.host && a.mine !== false);
  const others = all.filter((a) => !a.host && a.mine === false);
  const memory = agents.data?.memory;
  const { online, total } = peopleOnline(all);
  const nowOf = (name: string) => now.find((n) => n.name === name);
  const waitingOf = (name: string) => nav?.agents.flatMap((a) => a.companions).find((c) => c.name === name)?.waiting ?? 0;
  const memoryLine = memory
    ? `Every agent together uses ${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB, 0)} GB of memory.`
    : undefined;
  const people = mine.length + others.length;
  const empty = (
    <EmptyState
      icon={<Icon name="bot" />}
      title="No agents yet"
      action={
        canSee('/manage') ? (
          <Button variant="tinted" render={<Link to="/manage" />}>
            Add an agent
          </Button>
        ) : undefined
      }
    >
      Each person gets an agent of their own, in its own container.
    </EmptyState>
  );
  const soonest = now.reduce<number | null>((s, n) => (n.resumesAt && (!s || n.resumesAt < s) ? n.resumesAt : s), null);
  return (
    <Screen
      title="Agents"
      width={wide ? 'wide' : undefined}
      status={
        agents.data &&
        total > 0 && <Status tone={online === total ? 'ok' : 'warn'}>{`${online} of ${plural(total, 'agent')} online`}</Status>
      }
    >
      {agents.isPending ? (
        <SkeletonRows count={3} />
      ) : wide ? (
        <>
          {people > 0 && <GlanceStrip label="At a glance" tiles={glanceTiles(totalsOf(all, now, waitingOf), soonest)} />}
          {host && <HostAgentCard a={host} now={nowOf(host.name)} />}
          {people === 0 ? (
            empty
          ) : (
            <>
              {mine.length > 0 && (
                <Stack gap="section">
                  <SectionHeader title={others.length ? 'Yours' : 'Agents'} count={mine.length} />
                  <AgentGrid label={others.length ? 'Your agents' : 'Agents'}>
                    {mine.map((a) => (
                      <AgentGlance key={a.name} a={a} now={nowOf(a.name)} waitingOf={waitingOf} />
                    ))}
                  </AgentGrid>
                  {memoryLine && <Footnote>{memoryLine}</Footnote>}
                </Stack>
              )}
              {others.length > 0 && (
                <Stack gap="section">
                  <SectionHeader title={mine.length ? 'Others' : 'Agents'} count={others.length} />
                  <AgentGrid label="Others’ agents">
                    {others.map((a) => (
                      <AgentGlance key={a.name} a={a} waitingOf={waitingOf} />
                    ))}
                  </AgentGrid>
                  <Footnote>You see whether they’re up and their companions are live, never their chats.</Footnote>
                </Stack>
              )}
            </>
          )}
        </>
      ) : (
        <>
          {host && <HostAgentCard a={host} now={nowOf(host.name)} />}
          {people === 0 ? (
            empty
          ) : (
            <>
              {mine.length > 0 && (
                <Group header={others.length ? 'Yours' : host ? 'Agents' : undefined} footer={memoryLine}>
                  {mine.map((a) => (
                    <AgentRow key={a.name} a={a} now={nowOf(a.name)} />
                  ))}
                </Group>
              )}
              {others.length > 0 && (
                <Group header={mine.length ? 'Others' : 'Agents'} footer="You see whether they’re up, never their chats.">
                  {others.map((a) => (
                    <AgentRow key={a.name} a={a} now={nowOf(a.name)} />
                  ))}
                </Group>
              )}
            </>
          )}
        </>
      )}
    </Screen>
  );
}
