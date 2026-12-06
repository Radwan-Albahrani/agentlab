import { Link, useSearchParams } from 'react-router';
import { useAgentNow, useAgents, useNowBoard } from '../api/queries';
import type { AgentCard, AgentNow, NeedItem, NowAgent } from '../api/types';
import { useCanSee } from '../api/useCanSee';
import { agentState, pageOf } from '../lib/agentState';
import {
  ASK_LABEL,
  askTitle,
  chipOf,
  downFor,
  lineOf,
  pausedUntil,
  pick,
  statusOf,
  summaryOf,
  upSince,
  type Line,
} from '../lib/agentsPage';
import { stageLabel, STEPS, stepOf } from '../lib/docket';
import { ago, gbFromMB, plural, span, timeOfDay } from '../lib/format';
import { HOST_AGENT, HOST_AGENT_ROLE, THIS_MACHINE } from '../lib/hostAgent';
import { useNow } from '../lib/useNow';
import { useWide } from '../lib/useMedia';
import {
  AgentDetail,
  AgentListRow,
  AgentsSummary,
  AgentMark,
  AppTile,
  Button,
  CompanionChip,
  Count,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  link,
  Mono,
  page,
  Row,
  Screen,
  SkeletonRows,
  Stack,
  SplitView,
  Status,
  StepBar,
} from '../ds';
import { useAct } from './act';

/** A line of what an agent does: an identifier in code, then its words. */
function Said({ line }: { line: Line }) {
  return (
    <>
      {line.before && `${line.before} `}
      {line.id && (
        <>
          <Mono>{line.id}</Mono>
          {' · '}
        </>
      )}
      {line.text}
    </>
  );
}

/** One of your agents in the list: what it does in a line, its companions as chips. */
function MineRow({ a, now, at, selected, to }: { a: AgentCard; now?: NowAgent; at: number; selected: boolean; to: string }) {
  const status = statusOf(a, now);
  const line = a.host ? { text: HOST_AGENT_ROLE } : lineOf(a, now, at);
  return (
    <AgentListRow
      mark={<AgentMark name={a.name} host={a.host} />}
      name={a.host ? HOST_AGENT : a.name}
      status={
        <Status tone={status.tone} live={status.live}>
          {status.label}
        </Status>
      }
      line={<Said line={line} />}
      tone={line.tone}
      chips={
        a.online &&
        !!a.companions?.length &&
        a.companions.map((c) => {
          const chip = chipOf(c);
          return <CompanionChip key={c.name} app={c.app ?? c.apps[0] ?? ''} name={c.display} note={chip.note} tone={chip.tone} />;
        })
      }
      selected={selected}
      render={page(to)}
    />
  );
}

/** Someone else's agent: whether it is up, never more. */
function OtherRow({ a, at }: { a: AgentCard; at: number }) {
  const status = statusOf(a, undefined);
  return (
    <AgentListRow
      mark={<AgentMark name={a.name} />}
      name={a.name}
      status={<Status tone={status.tone}>{status.label}</Status>}
      line={['Status only', !a.online && downFor(a, at)].filter(Boolean).join(' · ')}
    />
  );
}

/** A companion's need as its button says it: its own action, "Review" where it opens the companion's work. */
function NeedButton({ need }: { need: NeedItem }) {
  const act = useAct();
  const a = need.actions[0];
  if (!a) return null;
  if (a.type === 'post' && a.url) {
    const url = a.url;
    return (
      <Button variant="gray" size="sm" onClick={() => void act(url, a.body ?? {})}>
        {a.label}
      </Button>
    );
  }
  return (
    <Button variant="gray" size="sm" render={link(a.href ?? '')}>
      {a.label === 'Decide here' ? 'Review' : a.label}
    </Button>
  );
}

const COMPANION_STATE = {
  live: ['Live', 'ok'],
  disconnected: ['Disconnected', 'bad'],
  offline: ['Offline', 'bad'],
  unconfigured: ['Not set up', 'idle'],
} as const;

// a down agent's one row, by why it is down
const DOWN = {
  online: 'It answers again',
  starting: 'It is starting',
  'not answering': 'Its container runs, but it doesn’t answer',
  offline: 'Its container is stopped',
} as const;

/** The open agent: what waits on you, what runs now, its companions, the last six hours. */
function Panel({ a, d, at, wide }: { a: AgentCard; d: AgentNow | undefined; at: number; wide: boolean }) {
  const act = useAct();
  const now = d ? { name: a.name, chat: '', ...d.live, docket: d.docket } : undefined;
  const status = statusOf(a, now);
  const runs = d?.docket?.runs ?? [];
  const asks = runs.filter((r) => r.ask);
  const going = runs.filter((r) => r.stage);
  const needs = (d?.waiting ?? []).filter((n) => n.count > 0 || n.tone === 'bad');
  const live = d?.live;
  const failed = live ? live.failed - live.recovered : 0;
  const doneRuns = d?.docket?.done ?? [];
  const failedRuns = d?.docket?.failed ?? [];
  const doneN = doneRuns.length + (live?.done ?? 0);
  const failedN = failedRuns.length + failed;
  const memory = a.resources;
  const foot = [
    memory &&
      (memory.limitMB
        ? `Uses ${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.limitMB, 0)} GB of memory.`
        : `Uses ${gbFromMB(memory.usedMB)} GB of memory.`),
    d?.upSince && `Online ${upSince(d.upSince, at)}.`,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <AgentDetail
      mark={<AgentMark name={a.name} host={a.host} size="head" />}
      name={a.host ? HOST_AGENT : a.name}
      status={
        <Status tone={status.tone} live={status.live}>
          {status.label}
        </Status>
      }
      actions={
        a.links && (
          <>
            {a.links.terminal && (
              <Button variant="gray" size={wide ? 'sm' : 'md'} render={link(a.links.terminal)}>
                <Icon name="terminal" aria-hidden />
                Terminal
              </Button>
            )}
            <Button variant="filled" size={wide ? 'sm' : 'md'} render={link(a.links.chat)}>
              <Icon name="external" aria-hidden />
              Open chat
            </Button>
          </>
        )
      }
    >
      {!a.online ? (
        <Group header="Now">
          <Row
            icon={<GlyphTile icon="alert" tone={status.tone === 'bad' ? 'bad' : 'warn'} />}
            title={DOWN[a.state ?? 'offline']}
            detail={a.since ? `It last answered ${ago(a.since, at)}` : 'Its chats wait until it is back'}
            wrap={!wide}
            trailing={
              <Button variant="gray" size="sm" render={page(`/agents/${a.name}`)}>
                Open
              </Button>
            }
          />
        </Group>
      ) : !d ? (
        <SkeletonRows count={4} />
      ) : (
        <>
          {asks.length + d.asking.length + needs.length > 0 && (
            <Group header="Waiting on you">
              {asks.map((r) => {
                const kind = r.ask?.kind ?? 'question';
                const yes = kind === 'plan' ? 'Approve' : kind === 'start' ? 'Start' : '';
                return (
                  <Row
                    key={`ask ${r.identifier}`}
                    icon={<GlyphTile icon="alert" tone="warn" />}
                    title={askTitle(r)}
                    detail={
                      <>
                        {`${ASK_LABEL[kind]} · `}
                        <Mono>{r.identifier}</Mono>
                        {` · ${ago((r.ask?.at ?? r.started) / 1000, at)}`}
                      </>
                    }
                    wrap={!wide}
                    trailing={
                      yes ? (
                        <Button
                          variant="tinted"
                          size="sm"
                          onClick={() => void act('/api/docket/decide', { issue: r.identifier, yes: true })}
                        >
                          {yes}
                        </Button>
                      ) : (
                        <Button variant="gray" size="sm" render={page(`/docket/${r.identifier}`)}>
                          Review
                        </Button>
                      )
                    }
                  />
                );
              })}
              {d.asking.map((c) => (
                <Row
                  key={`chat ${c.thread}`}
                  icon={<GlyphTile icon={c.kind === 'approval' ? 'alert' : 'chat'} tone="warn" />}
                  title={c.text || c.title || 'A chat waits on you'}
                  detail={[c.kind === 'approval' ? 'Approval' : 'Question', c.title, ago(c.at, at)].filter(Boolean).join(' · ')}
                  wrap={!wide}
                  trailing={
                    <Button variant="gray" size="sm" render={link(c.link)}>
                      {c.kind === 'approval' ? 'Review' : 'Answer'}
                    </Button>
                  }
                />
              ))}
              {needs.map((n) => (
                <Row
                  key={`need ${n.title}`}
                  icon={
                    n.companion ? (
                      <AppTile app={n.companion.app} />
                    ) : (
                      <GlyphTile icon={n.icon} tone={n.tone === 'bad' ? 'bad' : 'warn'} />
                    )
                  }
                  title={n.title}
                  detail={n.detail}
                  wrap={!wide}
                  trailing={<NeedButton need={n} />}
                />
              ))}
            </Group>
          )}
          <Group header="Now">
            {going.map((r) => {
              const step = Math.min(stepOf(r), STEPS.length - 1);
              return (
                <Row
                  key={`run ${r.identifier}`}
                  icon={<GlyphTile icon="board" tone="info" />}
                  title={
                    <>
                      <Mono>{r.identifier}</Mono> {r.title}
                    </>
                  }
                  detail={`${r.note || stageLabel(r.stage)} · step ${step + 1} of ${STEPS.length} · ${span(at - r.started / 1000)}`}
                  wrap={!wide}
                  trailing={<StepBar at={step} of={STEPS.length} />}
                  render={page(`/docket/${r.identifier}`)}
                />
              );
            })}
            {d.working.map((c) => (
              <Row
                key={`working ${c.thread}`}
                icon={<GlyphTile icon="chat" tone="info" />}
                title={c.title || 'A chat'}
                detail={`${c.background ? 'In the background' : 'Running'} · ${span(at - c.since)}`}
                wrap={!wide}
                trailing={
                  <Status tone="info" live>
                    Working
                  </Status>
                }
                render={link(c.link)}
              />
            ))}
            {d.live.limited > 0 && (
              <Row
                icon={<GlyphTile icon="clock" />}
                title={`${plural(d.live.limited, 'chat')} paused for the usage limit`}
                detail={
                  d.live.resumesAt
                    ? `They resume at ${timeOfDay(d.live.resumesAt)}, in ${span(d.live.resumesAt - at)}`
                    : pausedUntil(null)
                }
                trailing={
                  <Button variant="gray" size="sm" render={page(`/agents/${a.name}#restarts`)}>
                    See chats
                  </Button>
                }
              />
            )}
            {failed > 0 && (
              <Row
                icon={<GlyphTile icon="close" tone="bad" />}
                title={`${plural(failed, 'chat')} failed`}
                detail="In the last 6 hours"
                trailing={
                  <Button variant="gray" size="sm" render={page(`/agents/${a.name}#failed`)}>
                    See why
                  </Button>
                }
              />
            )}
            {going.length + d.working.length + d.live.limited + failed === 0 && (
              <Row
                icon={<GlyphTile icon="check" tone="ok" />}
                title="Nothing running"
                detail="It starts when you or a board give it work"
              />
            )}
          </Group>
          {!a.host && (
            <Group header="Companions">
              {d.companions.length ? (
                d.companions.map((c) => {
                  const [word, tone] = COMPANION_STATE[c.state];
                  return (
                    <Row
                      key={c.name}
                      icon={<AppTile app={c.app} />}
                      title={c.display}
                      detail={c.apps.map((x) => x.name).join(' · ')}
                      trailing={
                        c.waiting > 0 ? (
                          <Count n={c.waiting} capsule label={`${plural(c.waiting, 'thing')} waiting on you`} />
                        ) : (
                          <Status tone={tone}>{word}</Status>
                        )
                      }
                      render={page(c.url)}
                    />
                  );
                })
              ) : (
                <Row
                  icon={<GlyphTile icon="chat" />}
                  title="No companion"
                  detail="Add one to reach this agent from a chat app"
                  trailing={
                    <Button variant="gray" size="sm" render={page(`/agents/${a.name}#companions`)}>
                      Add…
                    </Button>
                  }
                />
              )}
            </Group>
          )}
          <Group header="Last 6 hours" footer={foot || undefined}>
            <Row
              icon={<GlyphTile icon={failedN ? 'close' : 'check'} tone={failedN ? 'bad' : doneN ? 'ok' : undefined} />}
              title={
                doneN + failedN === 0 ? 'Nothing finished' : `${doneN} done, ${failedN ? `${failedN} failed` : 'nothing failed'}`
              }
              detail={
                doneRuns.length || failedRuns.length
                  ? [...failedRuns, ...doneRuns].slice(0, 3).map((r, i) => (
                      <span key={r.identifier}>
                        {i > 0 && ' · '}
                        <Mono>{r.identifier}</Mono> {r.title}
                      </span>
                    ))
                  : live?.done
                    ? `${plural(live.done, 'chat')} finished`
                    : undefined
              }
            />
          </Group>
        </>
      )}
    </AgentDetail>
  );
}

function OpenPanel({ a, at, wide }: { a: AgentCard; at: number; wide: boolean }) {
  const d = useAgentNow(a.online && (a.mine === true || a.host) ? a.name : '');
  return <Panel a={a} d={d.data} at={at} wide={wide} />;
}

export default function Agents() {
  const agents = useAgents();
  const canSee = useCanSee();
  const wide = useWide();
  const at = useNow(30_000);
  const [params] = useSearchParams();
  const nows = useNowBoard().data?.agents ?? [];
  const all = agents.data?.agents ?? [];
  const host = all.find((a) => a.host);
  const mine = all.filter((a) => !a.host && a.mine === true);
  const others = all.filter((a) => !a.host && a.mine !== true);
  const nowOf = (name: string) => nows.find((n) => n.name === name);
  const open = wide ? pick(all, nows, params.get('open')) : undefined;
  const summary = summaryOf(all, nows);
  // a desktop opens the agent beside the list; a phone goes to its page
  const toOf = (a: AgentCard) => {
    const now = nowOf(a.name);
    return wide ? `/agents?open=${a.name}` : pageOf(a, now && a.online ? agentState(now).state : undefined);
  };
  const row = (a: AgentCard) => (
    <MineRow key={a.name} a={a} now={nowOf(a.name)} at={at} selected={open?.name === a.name} to={toOf(a)} />
  );
  const list = (
    <Stack>
      {mine.length > 0 && <Group header={others.length || host ? 'Yours' : undefined}>{mine.map(row)}</Group>}
      {others.length > 0 && (
        <Group header={mine.length ? 'Others' : 'Agents'} footer="You see whether they’re up, never their chats.">
          {others.map((a) => (
            <OtherRow key={a.name} a={a} at={at} />
          ))}
        </Group>
      )}
      {host && <Group header={THIS_MACHINE}>{row(host)}</Group>}
    </Stack>
  );
  return (
    <Screen
      title="Agents"
      status={agents.data && mine.length + others.length > 0 && <AgentsSummary tone={summary.tone}>{summary.text}</AgentsSummary>}
    >
      {agents.isPending ? (
        <SkeletonRows count={3} />
      ) : mine.length + others.length === 0 ? (
        <>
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
            Each person gets an agent of their own, in its own container. It shows here with what it’s working on.
          </EmptyState>
          {host && <Group header={THIS_MACHINE}>{row(host)}</Group>}
        </>
      ) : wide && open ? (
        <SplitView aria-label="Agents" open list={list} detail={<OpenPanel key={open.name} a={open} at={at} wide />} />
      ) : (
        list
      )}
    </Screen>
  );
}
