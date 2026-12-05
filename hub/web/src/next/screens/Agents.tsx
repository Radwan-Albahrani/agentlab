import { useAgents, useNav, useNowBoard } from '../../api/queries';
import type { AgentCard, NowAgent } from '../../api/types';
import { AGENT_STATES, agentState, ONLINE } from '../../lib/agentState';
import { gbFromMB, plural } from '../../lib/format';
import { AgentMark, EmptyState, Group, Icon, page, Row, Screen, SkeletonRows, Status } from '../ds';

function AgentRow({ a, now, hues }: { a: AgentCard; now?: NowAgent; hues?: Record<string, string> }) {
  const online = ONLINE[a.state ?? (a.online ? 'online' : 'offline')];
  const work = now && a.online ? agentState(now) : null;
  const shown = work && work.state !== 'done' ? AGENT_STATES[work.state] : null;
  return (
    <Row
      icon={<AgentMark name={a.name} hues={hues} />}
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
      render={page(`/next/agents/${a.name}`)}
    />
  );
}

export default function Agents() {
  const agents = useAgents();
  const now = useNowBoard().data?.agents ?? [];
  const hues = useNav().data?.colors;
  const all = agents.data?.agents ?? [];
  const mine = all.filter((a) => a.mine !== false);
  const others = all.filter((a) => a.mine === false);
  const memory = agents.data?.memory;
  const online = all.filter((a) => a.online).length;
  const nowOf = (name: string) => now.find((n) => n.name === name);
  return (
    <Screen
      title="Agents"
      status={
        agents.data && (
          <Status tone={online === all.length ? 'ok' : 'warn'}>{`${online} of ${plural(all.length, 'agent')} online`}</Status>
        )
      }
    >
      {agents.isPending ? (
        <SkeletonRows count={3} />
      ) : all.length === 0 ? (
        <EmptyState icon={<Icon name="bot" />} title="No agents yet">
          An admin adds agents with agentctl.
        </EmptyState>
      ) : (
        <>
          <Group
            header={others.length ? 'Yours' : undefined}
            footer={memory ? `Using ${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB)} GB of memory.` : undefined}
          >
            {mine.map((a) => (
              <AgentRow key={a.name} a={a} now={nowOf(a.name)} hues={hues} />
            ))}
          </Group>
          {others.length > 0 && (
            <Group header="Others" footer="You see whether they're up, never their chats.">
              {others.map((a) => (
                <AgentRow key={a.name} a={a} now={nowOf(a.name)} hues={hues} />
              ))}
            </Group>
          )}
        </>
      )}
    </Screen>
  );
}
