import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useDecide, useNav, useNowBoard, useOverview, useSnooze, useUndo } from '../api/queries';
import type { Decision, Event, Nav, NeedItem, NowAgent, Overview as Data } from '../api/types';
import { HOST_AGENT, HOST_AGENT_NOTE, HOST_GROUP } from '../app/menu';
import { Screen } from '../app/Screen';
import { agentState, ONLINE } from '../lib/agentState';
import { useFeedback } from '../lib/feedback';
import { ago, dateLabel, plural, timeOfDay } from '../lib/format';
import { askedBy, inbox, laterChoices, rowKey, samePerson, whoWaits, worthALook, type InboxRow } from '../lib/inbox';
import { useWide } from '../lib/useMedia';
import { useNow } from '../lib/useNow';
import { Actions } from '../ui/actions';
import { Button, LinkButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { LinkList } from '../ui/chrome';
import { Disclosure } from '../ui/controls';
import { Dialog, Sheet } from '../ui/Dialog';
import { Feed } from '../ui/Feed';
import { Icon } from '../ui/Icon';
import { Inline, Stack } from '../ui/layout';
import { PageHead, Section } from '../ui/page';
import { List, Row } from '../ui/Row';
import { StateLine } from '../ui/StateLine';
import { isHostAgent } from '../theme/hues';
import { Avatar, Badge, HostTag, Pill } from '../ui/status';
import { DecisionCard, UNDO_MS } from './companion/Approvals';
import { ChatAppContext } from './companion/chatApp';

export function Overview() {
  const query = useOverview();
  const now = useNowBoard();
  return (
    <Screen title="Needs you" query={query}>
      {(d) => <OverviewView d={d} agents={now.data?.agents} />}
    </Screen>
  );
}

/** Each item, with what it says and what to do about it. */
function NeedRows({ needs }: { needs: NeedItem[] }) {
  return (
    <List>
      {needs.map((n, i) => (
        <Row
          key={`${n.title}-${i}`}
          icon={n.icon}
          tone={n.tone}
          title={n.title}
          detail={
            <>
              {n.detail}
              {n.since ? (
                <>
                  {' '}
                  · {n.icon === 'bot' ? 'last heartbeat ' : 'started '}
                  {ago(n.since)}
                </>
              ) : null}
            </>
          }
          actions={n.actions.length ? <Actions actions={n.actions} /> : undefined}
        />
      ))}
    </List>
  );
}

/** Everything waiting on you, across companions, one tappable row each: a decision opens on its own, anything else
 * opens where it is fixed. The `decision` in the address is the one open (a link can open on it). A row put off for
 * later (a swipe left, or Later on its sheet) waits under Later until its time. */
function Inbox({ rows, snoozed }: { rows: InboxRow[]; snoozed: Record<string, number> }) {
  const now = useNow(30_000);
  const snooze = useSnooze();
  const { toast } = useFeedback();
  const [params, setParams] = useSearchParams();
  const until = (r: InboxRow) => snoozed[rowKey(r)] ?? 0;
  const putOff = async (r: InboxRow, at: number) => {
    try {
      toast(await snooze(rowKey(r), at));
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const show = (key: string | null) => {
    setParams(
      (p) => {
        if (key) p.set('decision', key);
        else p.delete('decision');
        return p;
      },
      { replace: true },
    );
  };
  const link = (r: InboxRow) => {
    const who = whoWaits(r);
    const at = r.d ? r.d.at : r.need.since;
    const off = until(r) > now;
    return {
      id: rowKey(r),
      to: r.need.to ?? '/',
      onPress: r.d
        ? () => {
            show(rowKey(r));
          }
        : undefined,
      title: r.d ? r.d.title : r.need.title,
      // the title keeps the width: who, where and since go under it
      detail: [
        r.d ? [askedBy(r.d), r.need.companion?.display].filter(Boolean).join(' · ') : r.need.detail,
        off ? `back ${timeOfDay(until(r))}` : at && ago(at, now),
      ]
        .filter(Boolean)
        .join(' · '),
      icon: who ? <Avatar name={who} src={r.d?.avatar} size={30} /> : <Icon name={r.need.icon} size={18} />,
      tile: who ? undefined : r.need.tone === 'bad' ? ('bad' as const) : true,
      // a swipe only ever puts off or brings back: never an answer
      swipe: () => void putOff(r, off ? 0 : now + 3600),
    };
  };
  const open = rows.filter((r) => until(r) <= now);
  const later = rows.filter((r) => until(r) > now);
  const row = rows.find((r) => r.d && rowKey(r) === params.get('decision'));
  return (
    <section aria-label="Needs you">
      {open.length > 0 && <LinkList label="Waiting on you" rows={open.map(link)} />}
      {later.length > 0 && (
        <Disclosure label={`Later · ${later.length}`}>
          <LinkList label="Later" rows={later.map(link)} />
        </Disclosure>
      )}
      <DecisionSheet
        row={row}
        rows={rows}
        snoozed={!!row && until(row) > now}
        onLater={(at) => {
          if (row) void putOff(row, at);
          show(null);
        }}
        onClose={() => {
          show(null);
        }}
      />
    </section>
  );
}

/** One decision to a screen: a sheet on a phone, a dialog on a wide screen. Under it: put it off for later (or bring
 * it back), and approve every one from the same person at once. */
function DecisionSheet({
  row,
  rows,
  snoozed,
  onLater,
  onClose,
}: {
  row?: InboxRow;
  rows: InboxRow[];
  snoozed: boolean;
  onLater: (until: number) => void;
  onClose: () => void;
}) {
  const wide = useWide();
  const now = useNow(60_000);
  // the last one stays on it while it closes
  const [shown, setShown] = useState(row);
  if (row && row !== shown) setShown(row);
  const c = shown?.need.companion;
  if (!shown?.d || !c) return null;
  const same = samePerson(rows, shown);
  const card = (
    <ChatAppContext.Provider value={c.app}>
      <Stack gap="lg">
        <DecisionCard
          key={shown.d.id}
          name={c.name}
          display={c.display}
          d={shown.d}
          alone={{ onDone: onClose }}
          face={shown.d.avatar}
        />
        {same.length > 1 && (
          <ApproveAll key={`all-${shown.d.id}`} name={c.name} who={shown.d.who} decisions={same} onDone={onClose} />
        )}
        <Inline gap="xs">
          {snoozed ? (
            <Button
              label="Back now"
              icon="inbox"
              variant="quiet"
              small
              onClick={() => {
                onLater(0);
              }}
            />
          ) : (
            laterChoices(now).map((l) => (
              <Button
                key={l.label}
                label={`Later: ${l.label.toLowerCase()}`}
                icon="clock"
                variant="quiet"
                small
                onClick={() => {
                  onLater(l.until);
                }}
              />
            ))
          )}
        </Inline>
      </Stack>
    </ChatAppContext.Provider>
  );
  return wide ? (
    <Dialog open={!!row} onClose={onClose} title={shown.d.title}>
      {card}
    </Dialog>
  ) : (
    <Sheet
      open={!!row}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={shown.d.title}
    >
      {card}
    </Sheet>
  );
}

/** "Approve all 3 from Sam": first a confirm that lists exactly what goes, then each held like one Approve, with one
 * Undo for them all. */
function ApproveAll({ name, who, decisions, onDone }: { name: string; who: string; decisions: Decision[]; onDone: () => void }) {
  const decide = useDecide(name);
  const undo = useUndo(name);
  const { toast, undoable } = useFeedback();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const all = `Approve all ${decisions.length} from ${who}`;
  const go = async () => {
    setBusy(true);
    const until = Date.now() + UNDO_MS;
    const sent: Decision[] = [];
    try {
      // one at a time: each answer is held in the hub like a single Approve
      for (const d of decisions)
        await decide(d.id, true, () => {
          sent.push(d);
        });
    } catch (e) {
      toast((e as Error).message, true);
    }
    setBusy(false);
    if (!sent.length) return;
    undoable(`Approved ${sent.length} from ${who}`, until, async () => {
      await Promise.all(sent.map((d) => undo(d.id)));
      return 'Undone: nothing was sent.';
    });
    onDone();
  };
  if (!asking)
    return (
      <Button
        label={`${all}…`}
        icon="check"
        small
        onClick={() => {
          setAsking(true);
        }}
      />
    );
  return (
    <section aria-label={all}>
      <Card>
        <Stack gap="sm">
          <strong>{`${all}? These go:`}</strong>
          <ul>
            {decisions.map((d) => (
              <li key={d.id}>{d.title}</li>
            ))}
          </ul>
          <Inline gap="xs">
            <Button label={all} icon="check" variant="primary" small busy={busy} disabled={busy} onClick={go} />
            <Button
              label="Cancel"
              variant="quiet"
              small
              disabled={busy}
              onClick={() => {
                setAsking(false);
              }}
            />
          </Inline>
        </Stack>
      </Card>
    </section>
  );
}

/** Worth seeing on Home: what failed that no later run of the same kind put right, and storage work (a disk filling, a
 * conversion copying). `all` is newest first. */
export const notable = (e: Event, i: number, all: readonly Event[]) =>
  e.group === 'storage' ||
  (e.ok === false && !all.slice(0, i).some((n) => n.ok === true && n.kind === e.kind && n.source === e.source));

/** How everything is doing, calm: one "All good" line when nothing is wrong (with the newest notable event, so work
 * under way is never invisible), else a row for each thing that is. The dashboard is a tap away. */
function StatusRow({ d, now }: { d: Data; now: number }) {
  const t = d.tiles;
  const downStacks = d.stacks?.rows.filter((s) => s.containers.some((c) => !c.healthy)) ?? [];
  const down = downStacks.flatMap((s) => s.containers.filter((c) => !c.healthy).map((c) => c.service));
  // an agent that is starting is on its way: only one that is offline or silent is wrong
  const agentsOff = (t?.agents.off ?? []).filter((a) => a.state !== 'starting');
  const companionsOff = t?.companions ? t.companions.total - t.companions.live : 0;
  const wrong = [
    down.length > 0 && `Down: ${down.join(', ')}`,
    ...agentsOff.map((a) => `${a.name} ${ONLINE[a.state].label.toLowerCase()}`),
    companionsOff > 0 && `${plural(companionsOff, 'companion')} offline`,
  ].filter((w): w is string => !!w);
  const latest = d.activity?.find(notable);
  return (
    <LinkList
      label="Status"
      rows={[
        {
          to: '/status',
          title: wrong.length ? `${plural(wrong.length, 'thing')} not right` : 'All good',
          detail: latest ? `${latest.title} · ${ago(latest.at, now)}` : undefined,
          icon: <Icon name={wrong.length ? 'alert' : 'check'} size={18} />,
          tile: wrong.length ? 'bad' : true,
        },
        ...wrong.map((w) => ({ to: '/status', id: w, title: w, icon: <Icon name="alert" size={18} />, tile: 'bad' as const })),
      ]}
    />
  );
}

/** The last few events, newest first, with the whole feed a tap away. */
function Recent({ events }: { events: Event[] }) {
  const shown = events.slice(0, 5);
  return (
    <Section title="Recent" right={<LinkButton label="All activity" icon="next" variant="quiet" small to="/activity" />}>
      <Card>
        <Feed events={shown} showSource />
      </Card>
    </Section>
  );
}

/** The host agent on its own, above the people's agents: how it is and, while it works, what it is doing. Admins
 *  only (the nav lists it to them alone). */
function HostAgent({ host, live }: { host: Nav['agents'][number]; live?: NowAgent }) {
  const off = host.state !== 'online' ? ONLINE[host.state] : null;
  const busy = live && agentState(live);
  return (
    <Section title={HOST_GROUP} icon="server">
      <LinkList
        label={HOST_AGENT}
        rows={[
          {
            to: `/agents/${host.name}`,
            title: HOST_AGENT,
            detail: busy && busy.state !== 'done' ? <StateLine {...busy} /> : `${HOST_AGENT_NOTE} · manages the cluster`,
            icon: <Badge name={host.name} size="sm" />,
            end: off ? (
              <Pill tone={off.tone} dot>
                {off.label}
              </Pill>
            ) : (
              <HostTag />
            ),
          },
        ]}
      />
    </Section>
  );
}

/** Your agents that are not idle, each in its state (counts only, never what the chats are about). */
function AtWork({ agents, titled }: { agents: NowAgent[]; titled: boolean }) {
  const busy = agents
    .filter((a) => !isHostAgent(a.name))
    .map((a) => ({ a, s: agentState(a) }))
    .filter(({ s }) => s.state !== 'done');
  if (!busy.length) return null;
  const list = (
    <LinkList
      label="Agents at work"
      rows={busy.map(({ a, s }) => ({
        to: `/agents/${a.name}`,
        title: a.name,
        detail: <StateLine {...s} />,
        icon: <Badge name={a.name} size="sm" />,
      }))}
    />
  );
  // below the host agent's section, the container agents get their own heading
  return titled ? (
    <Section title="Container agents" icon="container">
      {list}
    </Section>
  ) : (
    list
  );
}

/** The inbox first; everything else folded into one Status row (the dashboard is a tap away). */
function OverviewView({ d, agents }: { d: Data; agents?: NowAgent[] }) {
  const now = useNow(30_000);
  const rows = inbox(d.needs ?? []);
  // the hub counts what waits on you (hub/needs.py): the rest is worth a look but waits on no one
  const count = (d.needs ?? []).reduce((n, a) => n + a.count, 0);
  const notices = worthALook(d.needs ?? []);
  const host = useNav().data?.agents.find((a) => a.host);
  return (
    <>
      <PageHead
        eyebrow={dateLabel(now)}
        title="Needs you"
        sub={count ? `${count} ${count === 1 ? 'needs' : 'need'} you` : 'All clear: nothing needs you right now.'}
      />
      {rows.length > 0 && <Inbox rows={rows} snoozed={d.snoozed ?? {}} />}
      {notices.length > 0 && (
        <Section title="Worth a look" sub="Not waiting on you, but not right either.">
          <Card>
            <NeedRows needs={notices} />
          </Card>
        </Section>
      )}
      {host && <HostAgent host={host} live={agents?.find((a) => a.name === host.name)} />}
      {agents && <AtWork agents={agents} titled={!!host} />}
      <StatusRow d={d} now={now} />
      {!!d.activity?.length && <Recent events={d.activity} />}
    </>
  );
}
