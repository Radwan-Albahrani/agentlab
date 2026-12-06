import { Link } from 'react-router';
import { useAgents, useNav, useNowBoard } from '../api/queries';
import { fleetOf, summaryOf, type FleetEntry, type Lane } from '../lib/fleet';
import { gbFromMB, plural } from '../lib/format';
import { useCanSee } from '../api/useCanSee';
import {
  Button,
  EmptyState,
  FleetGroup,
  FleetQuiet,
  FleetRow,
  Footnote,
  Icon,
  Screen,
  SkeletonRows,
  Status,
  StatusPart,
  type FleetRun,
} from '../ds';
import { useLive } from './live';

const LANES: { lane: Exclude<Lane, 'idle'>; title: string }[] = [
  { lane: 'attention', title: 'Needs attention' },
  { lane: 'working', title: 'Working' },
  { lane: 'paused', title: 'Paused' },
];

const chatOf = (href: string | undefined) => (href ? { label: 'Chat', href } : undefined);

/** Every agent at a glance: what needs you first, then what is at work or paused, the quiet rest in one line. */
export default function Agents() {
  const agents = useAgents();
  const canSee = useCanSee();
  const nav = useNav().data;
  const now = useNowBoard().data?.agents ?? [];
  const { live } = useLive();
  const all = agents.data?.agents ?? [];
  const waitingOf = (name: string) => nav?.agents.flatMap((a) => a.companions).find((c) => c.name === name)?.waiting ?? 0;
  const entries = fleetOf(all, now, waitingOf);
  const s = summaryOf(entries);
  const memory = agents.data?.memory;
  // the board's runs on each of your agents: the issue and the step it is on
  const runsOf = (e: FleetEntry): FleetRun[] =>
    e.mine
      ? live
          .filter((l) => l.agent === e.name && l.steps)
          .map((l) => ({
            key: l.key,
            title: l.title,
            step: l.waiting ? 'Waiting on you' : (l.steps?.[l.at ?? 0] ?? ''),
            waiting: l.waiting,
            to: l.to,
          }))
      : [];
  // the host agent's chat, while it is up
  const actionOf = (e: FleetEntry) => (e.host && e.up ? chatOf(all.find((a) => a.name === e.name)?.links?.chat) : undefined);
  const row = (e: FleetEntry) => <FleetRow key={e.name} entry={e} runs={runsOf(e)} action={actionOf(e)} />;
  const lanes = LANES.map((l) => ({ ...l, entries: entries.filter((e) => e.lane === l.lane) })).filter((l) => l.entries.length);
  const idleMine = entries.filter((e) => e.lane === 'idle' && e.mine);
  const idleOthers = entries.filter((e) => e.lane === 'idle' && !e.mine);
  const notes = [
    entries.some((e) => !e.mine) ? 'You see whether others’ agents are up, never their chats.' : '',
    memory ? `Every agent together uses ${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB, 0)} GB of memory.` : '',
  ].filter(Boolean);
  return (
    <Screen
      title="Agents"
      status={
        agents.data &&
        s.agents > 0 && (
          <>
            <Status tone={s.online === s.agents ? 'ok' : 'warn'}>{`${s.online} of ${plural(s.agents, 'agent')} online`}</Status>
            {s.you > 0 && <StatusPart>{`${s.you} waiting on you`}</StatusPart>}
            {s.look > 0 && <StatusPart>{`${s.look} need a look`}</StatusPart>}
          </>
        )
      }
    >
      {agents.isPending ? (
        <SkeletonRows count={4} />
      ) : entries.length === 0 ? (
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
          {lanes.map((l) => (
            <FleetGroup key={l.lane} title={l.title} count={l.entries.length}>
              {l.entries.map(row)}
            </FleetGroup>
          ))}
          {/* with nothing above them the idle agents keep their rows; otherwise they fold into one line */}
          {lanes.length === 0 && idleMine.length > 0 ? (
            <FleetGroup title="Idle" count={idleMine.length}>
              {idleMine.map(row)}
            </FleetGroup>
          ) : null}
          {(lanes.length > 0 ? idleMine.length : 0) + idleOthers.length > 0 && (
            <FleetQuiet
              lines={[
                { title: 'Idle', entries: lanes.length > 0 ? idleMine : [] },
                { title: 'Others', entries: idleOthers },
              ].filter((l) => l.entries.length)}
              actionOf={actionOf}
            />
          )}
          {notes.length > 0 && <Footnote>{notes.join(' ')}</Footnote>}
        </>
      )}
    </Screen>
  );
}
