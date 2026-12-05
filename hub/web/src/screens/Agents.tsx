import { Link } from 'react-router';
import { useAgents, useNowBoard } from '../api/queries';
import type { AgentCard, NowAgent } from '../api/types';
import { AGENT_STATES, agentState, ONLINE } from '../lib/agentState';
import { gbFromMB, plural } from '../lib/format';
import { agentName, HOST_AGENT_ABOUT } from '../lib/hostAgent';
import { useCanSee } from '../api/useCanSee';
import { AgentMark, Button, EmptyState, Group, Icon, page, Row, Screen, SkeletonRows, Status } from '../ds';

function AgentRow({ a, now }: { a: AgentCard; now?: NowAgent }) {
  const online = ONLINE[a.state ?? (a.online ? 'online' : 'offline')];
  const work = now && a.online ? agentState(now) : null;
  const shown = work && work.state !== 'done' ? AGENT_STATES[work.state] : null;
  return (
    <Row
      icon={<AgentMark name={a.name} />}
      title={agentName(a)}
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

export default function Agents() {
  const agents = useAgents();
  const canSee = useCanSee();
  const now = useNowBoard().data?.agents ?? [];
  const all = agents.data?.agents ?? [];
  const host = all.filter((a) => a.host);
  const mine = all.filter((a) => !a.host && a.mine !== false);
  const others = all.filter((a) => !a.host && a.mine === false);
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
      ) : (
        <>
          {host.length > 0 && (
            <Group header="Host" footer={`${HOST_AGENT_ABOUT} Only admins see it.`}>
              {host.map((a) => (
                <AgentRow key={a.name} a={a} now={nowOf(a.name)} />
              ))}
            </Group>
          )}
          {mine.length + others.length === 0 ? (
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
          ) : (
            <>
              {mine.length > 0 && (
                <Group
                  header={others.length || host.length ? 'Yours' : undefined}
                  footer={
                    memory
                      ? `Every agent together uses ${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB, 0)} GB of memory.`
                      : undefined
                  }
                >
                  {mine.map((a) => (
                    <AgentRow key={a.name} a={a} now={nowOf(a.name)} />
                  ))}
                </Group>
              )}
              {others.length > 0 && (
                <Group header="Others" footer="You see whether they’re up, never their chats.">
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
