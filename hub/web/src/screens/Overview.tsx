import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useNowBoard, useOverview } from '../api/queries';
import type { NeedItem, NowAgent, Overview as Data } from '../api/types';
import { NowBoard } from '../app/NowBoard';
import { Reviews } from '../app/Reviews';
import { Screen } from '../app/Screen';
import { WATCHER_PENDING } from '../app/stacks';
import { useCanSee } from '../app/useCanSee';
import { CHAT_APPS } from '../lib/companion';
import { ago, dateLabel, gb, gbFromMB, pct, plural } from '../lib/format';
import { askedBy, inbox, whoWaits, worthALook, type InboxRow } from '../lib/inbox';
import { useWide } from '../lib/useMedia';
import { useNow } from '../lib/useNow';
import { hueTheme } from '../theme/hues';
import { agent, colors, media, radius, space, text } from '../theme/tokens.stylex';
import { Actions } from '../ui/actions';
import { LinkButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { LinkList } from '../ui/chrome';
import { Dialog, Sheet } from '../ui/Dialog';
import { Feed } from '../ui/Feed';
import { Icon } from '../ui/Icon';
import { Tiles } from '../ui/layout';
import { Empty, PageHead, Section, Stat } from '../ui/page';
import { List, Row } from '../ui/Row';
import { Avatar, Meter } from '../ui/status';
import { When } from '../ui/When';
import { DecisionCard } from './companion/Approvals';
import { ChatAppContext } from './companion/chatApp';

const styles = stylex.create({
  clear: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xxl,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    color: colors.muted,
    fontSize: text.md,
  },
  clearMark: { width: 7, height: 7, backgroundColor: colors.ok },
  meterCell: { display: 'grid', gap: space.xs, paddingBlockStart: space.xxs },
  apps: { display: 'inline-flex', alignItems: 'center', gap: space.xs },
  split: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1.3fr) minmax(0, 1fr)', [media.narrow]: '1fr' },
    gap: space.huge,
    alignItems: 'start',
  },
  // health as small multiples: a row per stack, one square per container
  health: { display: 'grid' },
  stack: {
    display: 'grid',
    gridTemplateColumns: '10px minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.xxl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    marginBlockStart: -1,
    fontSize: text.md,
  },
  swatch: { width: 10, height: 10, backgroundColor: agent.hue },
  swatchInfra: { backgroundColor: 'transparent', borderWidth: 1, borderStyle: 'solid', borderColor: colors.faint },
  stackName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  nested: { paddingInlineStart: 34 },
  dim: { color: colors.muted },
  cells: { display: 'flex', gap: 3, alignItems: 'center' },
  cell: { width: 10, height: 14, backgroundColor: colors.ok },
  cellBad: { backgroundColor: colors.bad },
  foot: {
    paddingBlock: space.sm,
    paddingInline: space.xxl,
    fontSize: text.xxs,
    color: colors.faint,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
});

export function Overview() {
  const query = useOverview();
  const now = useNowBoard();
  return (
    <Screen title="Needs you" query={query}>
      {(d) => <OverviewView d={d} agents={now.data?.agents} />}
    </Screen>
  );
}

const sum = (agents: NowAgent[] | undefined, key: 'running' | 'waiting') =>
  agents?.reduce((n, a) => n + (key === 'running' ? a.running + a.background : a.waiting), 0) ?? 0;

function Head({ d, running, waiting }: { d: Data; running: number; waiting: number }) {
  const t = useNow(30_000);
  const down = d.stacks?.rows.filter((s) => s.containers.some((c) => !c.healthy)).length ?? 0;
  const date = dateLabel(t);
  return (
    <PageHead
      eyebrow={`${date} · ${down ? `${plural(down, 'stack')} down` : 'all systems nominal'}`}
      title="Needs you"
      sub={`${running ? plural(running, 'chat') : 'No chats'} running · ${waiting ? `${waiting} need you` : 'nothing needs you'}`}
    />
  );
}

function Strip({ t, agents }: { t: NonNullable<Data['tiles']>; agents?: NowAgent[] }) {
  const running = sum(agents, 'running');
  const busy = agents?.filter((a) => a.running + a.background > 0).length ?? 0;
  return (
    <Tiles>
      <Stat
        label="Running now"
        value={running}
        sub={running ? `across ${plural(busy, 'agent')}` : 'all idle'}
        tone={running ? 'info' : 'idle'}
      />
      <Stat
        label="Agents online"
        value={t.agents.online}
        of={`/${t.agents.total}`}
        sub={t.agents.online === t.agents.total ? 'all online' : `${t.agents.total - t.agents.online} offline`}
        tone={t.agents.online === t.agents.total ? 'ok' : 'bad'}
        to={t.agents.link ? '/agents' : null}
      />
      {t.companions && (
        <Stat
          label="Companions"
          value={t.companions.live}
          of={`/${t.companions.total}`}
          sub={
            t.companions.live === t.companions.total ? (
              <span {...stylex.props(styles.apps)}>
                live
                {(t.companions.appIds ?? []).map((id) => (
                  <span key={id} title={CHAT_APPS[id].name}>
                    <Icon name={CHAT_APPS[id].icon} size={14} />
                  </span>
                ))}
              </span>
            ) : (
              'some offline'
            )
          }
          tone={t.companions.live === t.companions.total ? 'ok' : 'bad'}
          to={t.companions.link}
        />
      )}
      {t.memory && (
        <Stat
          label="Agent memory"
          value={gbFromMB(t.memory.usedMB)}
          of=" GB"
          sub={
            <span {...stylex.props(styles.meterCell)}>
              <Meter pct={pct(t.memory.usedMB, t.memory.poolMB)} />
              {`of ${gbFromMB(t.memory.poolMB, 0)} GB shared`}
            </span>
          }
        />
      )}
      {t.disk && (
        <Stat
          label={t.diskLabel ?? 'Disk'}
          value={((t.disk.avail || 0) / 2 ** 30).toFixed(0)}
          of=" GB free"
          sub={
            <span {...stylex.props(styles.meterCell)}>
              <Meter pct={pct(t.disk.used, t.disk.size)} />
              {`of ${gb(t.disk.size, 0)}`}
            </span>
          }
          to="/storage"
        />
      )}
    </Tiles>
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
function Inbox({ needs }: { needs: NeedItem[] }) {
  const now = useNow(30_000);
  const [params, setParams] = useSearchParams();
  const rows = inbox(needs);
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
  if (!rows.length)
    return (
      <div {...stylex.props(styles.clear)}>
        <i {...stylex.props(styles.clearMark)} />
        All clear: nothing needs you right now.
      </div>
    );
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
            icon: who ? <Avatar name={who} size={30} /> : <Icon name={r.need.icon} size={18} />,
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
      <DecisionCard key={shown.d.id} name={c.name} display={c.display} d={shown.d} alone={{ onDone: onClose }} />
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

function Health({ stacks }: { stacks: NonNullable<Data['stacks']> }) {
  const servicesLink = useCanSee()('/services');
  const down = stacks.rows.filter((s) => s.containers.some((c) => !c.healthy)).length;
  const containers = stacks.rows.reduce((n, s) => n + s.containers.length, 0);
  return (
    <Section
      title="Health"
      sub={stacks.rows.length ? (down ? `${plural(down, 'stack')} down` : `${containers} containers up`) : undefined}
      right={servicesLink ? <LinkButton label="Services" icon="layers" variant="quiet" small to="/services" /> : undefined}
    >
      <Card>
        {stacks.rows.length ? (
          <div {...stylex.props(styles.health)}>
            {stacks.rows.map((s) => {
              const bad = s.containers.filter((c) => !c.healthy);
              const owner = s.role && s.role !== 'agent' ? s.profile : null;
              return (
                <div
                  key={s.id}
                  {...stylex.props(hueTheme(s.profile), styles.stack, !!owner && styles.nested)}
                  title={bad.length ? `Down: ${bad.map((c) => c.service).join(', ')}` : undefined}
                >
                  <i {...stylex.props(styles.swatch, !s.profile && styles.swatchInfra)} />
                  <span {...stylex.props(styles.stackName, !!owner && styles.dim)}>{s.label}</span>
                  <span
                    {...stylex.props(styles.cells)}
                    aria-label={bad.length ? `${bad.length} of ${s.containers.length} down` : `${s.containers.length} up`}
                  >
                    {s.containers.map((c) => (
                      <i
                        key={c.name}
                        {...stylex.props(styles.cell, !c.healthy && styles.cellBad)}
                        title={`${c.service}: ${c.healthy ? 'up' : 'down'}`}
                      />
                    ))}
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <Empty {...WATCHER_PENDING} />
        )}
        <div {...stylex.props(styles.foot)}>
          Checked <When t={stacks.at} />
        </div>
      </Card>
    </Section>
  );
}

/** The inbox first; how everything is doing after it, calm, for a look when nothing waits. */
function OverviewView({ d, agents }: { d: Data; agents?: NowAgent[] }) {
  const running = sum(agents, 'running');
  // the hub counts what waits on you (hub/needs.py): the rest is worth a look but waits on no one
  const count = (d.needs ?? []).reduce((n, a) => n + a.count, 0);
  const notices = worthALook(d.needs ?? []);
  return (
    <>
      <Head d={d} running={running} waiting={count} />
      {d.needs !== undefined && <Inbox needs={d.needs} />}
      {notices.length > 0 && (
        <Section title="Worth a look" sub="Not waiting on you, but not right either.">
          <Card>
            <NeedRows needs={notices} />
          </Card>
        </Section>
      )}
      {d.tiles && (
        <Section title="Status" sub="How everything is doing.">
          <Strip t={d.tiles} agents={agents} />
        </Section>
      )}
      {agents && agents.length > 0 && (
        <Section title="Your agents, now" sub="live · refreshes every 3 s">
          <NowBoard agents={agents} />
        </Section>
      )}
      {!!d.reviews?.length && (
        <Section title="Pull request reviews" sub="click a count to see those pull requests">
          <Reviews reviews={d.reviews} />
        </Section>
      )}
      {(d.activity ?? d.stacks) && (
        <div {...stylex.props(styles.split)}>
          {d.activity && (
            <Section title="Recent activity">
              <Card>
                <Feed events={d.activity.slice(0, 6)} showSource />
              </Card>
            </Section>
          )}
          {d.stacks && <Health stacks={d.stacks} />}
        </div>
      )}
    </>
  );
}
