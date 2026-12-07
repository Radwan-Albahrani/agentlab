import { useOpenT3 } from '../api/t3';
import type { NowAgent } from '@agentlab/contracts/hub';
import type { AgentCard } from '@agentlab/contracts/hub-agents';
import { AGENT_STATES, agentState, chatsLine, ONLINE, pageOf } from '../lib/agentState';
import { HOST_AGENT, HOST_AGENT_LINE } from '../lib/hostAgent';
import { HostCard, Status } from '../ds';

/** The host agent at the top of Agents and System: up or down (or what it's busy with), its page and its chat. */
export function HostAgentCard({ a, now }: { a: AgentCard; now?: NowAgent }) {
  const online = ONLINE[a.state ?? (a.online ? 'online' : 'offline')];
  const work = now && a.online ? agentState(now) : null;
  const shown = work && work.state !== 'done' ? AGENT_STATES[work.state] : null;
  const openT3 = useOpenT3();
  const chat = a.links?.chat;
  return (
    <HostCard
      title={HOST_AGENT}
      detail={(shown && now ? chatsLine(now) : '') || HOST_AGENT_LINE}
      status={
        shown ? (
          <Status tone={shown.tone} live={work?.state === 'working'}>
            {work?.step ?? shown.label}
          </Status>
        ) : (
          <Status tone={online.tone}>{online.label}</Status>
        )
      }
      to={pageOf(a, work?.state)}
      onChat={a.online && chat ? openT3(chat) : undefined}
    />
  );
}
