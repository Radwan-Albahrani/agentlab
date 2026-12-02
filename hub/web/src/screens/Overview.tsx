import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useNowBoard, useOverview } from '../api/queries';
import type { NeedItem, NowAgent, Overview as Data } from '../api/types';
import { Screen } from '../app/Screen';
import { ago, dateLabel, plural } from '../lib/format';
import { askedBy, inbox, whoWaits, worthALook, type InboxRow } from '../lib/inbox';
import { useWide } from '../lib/useMedia';
import { useNow } from '../lib/useNow';
import { Actions } from '../ui/actions';
import { Card } from '../ui/Card';
import { LinkList } from '../ui/chrome';
import { Dialog, Sheet } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { PageHead, Section } from '../ui/page';
import { List, Row } from '../ui/Row';
import { Avatar } from '../ui/status';
import { DecisionCard } from './companion/Approvals';
import { ChatAppContext } from './companion/chatApp';
import { working } from './Status';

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

const rowKey = (r: InboxRow) => (r.d ? `${r.need.companion?.name}/${r.d.id}` : r.need.title);

/** Everything waiting on you, across companions, one tappable row each: a decision opens on its own, anything else
 * opens where it is fixed. The `decision` in the address is the one open (a link can open on it). */
function Inbox({ rows }: { rows: InboxRow[] }) {
  const now = useNow(30_000);
  const [params, setParams] = useSearchParams();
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
  return (
    <section aria-label="Needs you">
      <LinkList
        label="Waiting on you"
        rows={rows.map((r) => {
          const who = whoWaits(r);
          const at = r.d ? r.d.at : r.need.since;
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
              at && ago(at, now),
            ]
              .filter(Boolean)
              .join(' · '),
            icon: who ? <Avatar name={who} src={r.d?.avatar} size={30} /> : <Icon name={r.need.icon} size={18} />,
            tile: who ? undefined : r.need.tone === 'bad' ? 'bad' : true,
          };
        })}
      />
      <DecisionSheet
        row={rows.find((r) => r.d && rowKey(r) === params.get('decision'))}
        onClose={() => {
          show(null);
        }}
      />
    </section>
  );
}

/** One decision to a screen: a sheet on a phone, a dialog on a wide screen. */
function DecisionSheet({ row, onClose }: { row?: InboxRow; onClose: () => void }) {
  const wide = useWide();
  // the last one stays on it while it closes
  const [shown, setShown] = useState(row);
  if (row && row !== shown) setShown(row);
  const c = shown?.need.companion;
  if (!shown?.d || !c) return null;
  const card = (
    <ChatAppContext.Provider value={c.app}>
      <DecisionCard
        key={shown.d.id}
        name={c.name}
        display={c.display}
        d={shown.d}
        alone={{ onDone: onClose }}
        face={shown.d.avatar}
      />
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

/** How everything is doing, folded into one row: "All good" with the few numbers that matter, or what is wrong. */
function StatusRow({ d, agents }: { d: Data; agents?: NowAgent[] }) {
  const t = d.tiles;
  const downStacks = d.stacks?.rows.filter((s) => s.containers.some((c) => !c.healthy)) ?? [];
  const down = downStacks.flatMap((s) => s.containers.filter((c) => !c.healthy).map((c) => c.service));
  const offline = t ? t.agents.total - t.agents.online : 0;
  const companionsOff = t?.companions ? t.companions.total - t.companions.live : 0;
  const busy = working(agents);
  const wrong = [
    down.length > 0 && `down: ${down.join(', ')}`,
    offline > 0 && `${plural(offline, 'agent')} offline`,
    companionsOff > 0 && `${plural(companionsOff, 'companion')} offline`,
  ].filter(Boolean);
  const good = [busy ? `${busy} working` : 'all idle', t?.disk && `${((t.disk.avail || 0) / 2 ** 30).toFixed(0)} GB free`].filter(
    Boolean,
  );
  return (
    <LinkList
      label="Status"
      rows={[
        {
          to: '/status',
          title: 'Status',
          detail: (wrong.length ? wrong : ['All good', ...good]).join(' · '),
          icon: <Icon name={wrong.length ? 'alert' : 'check'} size={18} />,
          tile: wrong.length ? 'bad' : true,
        },
      ]}
    />
  );
}

/** The inbox first; everything else folded into one Status row (the dashboard is a tap away). */
function OverviewView({ d, agents }: { d: Data; agents?: NowAgent[] }) {
  const now = useNow(30_000);
  const rows = inbox(d.needs ?? []);
  // the hub counts what waits on you (hub/needs.py): the rest is worth a look but waits on no one
  const count = (d.needs ?? []).reduce((n, a) => n + a.count, 0);
  const notices = worthALook(d.needs ?? []);
  return (
    <>
      <PageHead
        eyebrow={dateLabel(now)}
        title="Needs you"
        sub={count ? `${count} ${count === 1 ? 'needs' : 'need'} you` : 'All clear: nothing needs you right now.'}
      />
      {rows.length > 0 && <Inbox rows={rows} />}
      {notices.length > 0 && (
        <Section title="Worth a look" sub="Not waiting on you, but not right either.">
          <Card>
            <NeedRows needs={notices} />
          </Card>
        </Section>
      )}
      <StatusRow d={d} agents={agents} />
    </>
  );
}
