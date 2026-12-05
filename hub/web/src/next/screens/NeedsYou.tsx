import { useEffect, useState } from 'react';
import type { Asked } from '../../api/next';
import { useLater } from '../../api/next';
import { useNav, useOverview } from '../../api/queries';
import type { NeedItem } from '../../api/types';
import { ago, plural } from '../../lib/format';
import { askedBy, inbox, laterChoices, rowKey, worthALook, type InboxRow } from '../../lib/inbox';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import {
  AgentMark,
  DecisionCard,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  Inline,
  Kbd,
  link,
  LiveCard,
  page,
  PersonMark,
  press,
  Row,
  Screen,
  SectionHeader,
  SkeletonRows,
  SplitView,
  Stack,
  Status,
  Text,
  say,
  sayError,
} from '../ds';
import { answered, type DecisionState } from '../../lib/decision';
import { useShell } from '../shell/context';
import { nextPath } from '../shell/places';
import { useLive } from './live';

const shown = (s: DecisionState) =>
  s === 'held' || s === 'declining' || s === 'deciding' || s === 'done' || s === 'undoing' ? 'other' : s;
const toneIcon = (n: NeedItem) => (n.tone === 'bad' ? 'bad' : n.tone === 'warn' ? 'warn' : 'info');

/** Where a row without a decision opens: its page here, else the classic page or a link out. */
const opens = (to: string) => {
  const here = nextPath(to);
  return here ? page(here) : link(to);
};

function Decide({ row, keys }: { row: InboxRow & { d: NonNullable<InboxRow['d']> }; keys?: boolean }) {
  const { decisions } = useShell();
  const a: Asked = { companion: row.need.companion?.name ?? '', d: row.d };
  const companion = row.need.companion?.display ?? 'Companion';
  const state = shown(decisions.stateOf(row.d.id));
  return (
    <DecisionCard
      mark={<PersonMark name={row.d.who || companion} src={row.d.avatar || undefined} />}
      who={row.d.who ? `${companion} · ${askedBy(row.d)}` : companion}
      when={ago(row.d.at)}
      title={row.d.title}
      out={row.d.body}
      yes={row.d.yes || 'Send'}
      no={row.d.no || 'Decline'}
      canChange={!!row.d.change}
      state={state}
      error={decisions.errorOf(row.d.id)}
      keys={keys}
      onSend={() => void decisions.send(a)}
      onDecline={() => {
        decisions.decline(a);
      }}
      onChange={() => {
        decisions.startChange(a);
      }}
      onCancelChange={() => {
        decisions.cancelChange(a);
      }}
      onSubmitChange={(text) => void decisions.submitChange(a, text)}
      onRetry={() => {
        decisions.retry(a);
      }}
    />
  );
}

/** A counted item with no decision of its own: a chat asking, a channel down. Swipe to put it off. */
function NeedRow({ row, now, selected, onSelect }: { row: InboxRow; now: number; selected?: boolean; onSelect?: () => void }) {
  const later = useLater();
  const { need, d } = row;
  const putOff = (until: number, label: string) => {
    later(rowKey(row), until).then(
      () => say(`Moved to ${label.toLowerCase()}`, { undo: () => later(rowKey(row), 0) }),
      (e: unknown) => sayError(e),
    );
  };
  const [hour] = laterChoices(now);
  return (
    <Row
      icon={
        d ? (
          <PersonMark name={d.who || need.companion?.display || '?'} src={d.avatar || undefined} />
        ) : (
          <GlyphTile icon={need.icon || 'bell'} tone={toneIcon(need)} />
        )
      }
      title={d ? d.title : need.title}
      detail={d ? [need.companion?.display, askedBy(d), ago(d.at)].filter(Boolean).join(' · ') : need.detail}
      chevron={!d}
      aria-current={selected ? 'true' : undefined}
      render={d && onSelect ? press(onSelect) : need.to ? opens(need.to) : undefined}
      swipe={
        hour
          ? {
              trailing: [
                {
                  label: 'Later',
                  icon: <Icon name="clock" />,
                  tone: 'warn',
                  onAction: () => {
                    putOff(hour.until, hour.label);
                  },
                },
              ],
            }
          : undefined
      }
    />
  );
}

export default function NeedsYou() {
  const overview = useOverview();
  const nav = useNav().data;
  const { decisions } = useShell();
  const { live } = useLive();
  const wide = useWide();
  const now = useNow();
  const needs = overview.data?.needs ?? [];
  const rows = inbox(needs).filter(
    (r) => !r.d || (r.d.state === 'waiting' && !answered(decisions.stateOf(r.d.id))) || decisions.stateOf(r.d.id) === 'failed',
  );
  const asks = rows.filter((r): r is InboxRow & { d: NonNullable<InboxRow['d']> } => !!r.d);
  const others = rows.filter((r) => !r.d);
  const look = worthALook(needs);
  const [picked, setPicked] = useState('');
  const current = asks.find((r) => rowKey(r) === picked) ?? asks[0];

  // a desktop decides with keys: J and K move, A sends, D declines, C changes
  useEffect(() => {
    if (!wide) return;
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return;
      const i = current ? asks.indexOf(current) : -1;
      const a = current && { companion: current.need.companion?.name ?? '', d: current.d };
      const k = e.key.toLowerCase();
      const next = asks[i + 1];
      const before = asks[i - 1];
      if (k === 'j' && next) setPicked(rowKey(next));
      else if (k === 'k' && before) setPicked(rowKey(before));
      else if (a && k === 'a') void decisions.send(a);
      else if (a && k === 'd') decisions.decline(a);
      else if (a && k === 'c' && a.d.change) decisions.startChange(a);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
    };
  }, [wide, asks, current, decisions]);

  const waiting = rows.length;
  const status = overview.isPending ? undefined : waiting ? (
    <Status tone="warn" toned>
      {plural(waiting, 'thing')} waiting
    </Status>
  ) : (
    <Status tone="ok">All caught up</Status>
  );

  return (
    <Screen title="Needs you" status={status}>
      {live.length > 0 && (
        <Stack gap="section" label="Working now">
          <SectionHeader title="Working now" count={live.length} />
          {live.slice(0, wide ? 4 : 2).map((l) => (
            <LiveCard
              key={l.key}
              mark={<AgentMark name={l.agent} hues={nav?.colors} />}
              title={l.title}
              step={l.step}
              waiting={l.waiting}
              elapsed={l.elapsed}
              steps={l.steps}
              at={l.at}
              to={l.to}
            />
          ))}
        </Stack>
      )}
      {overview.isPending ? (
        <SkeletonRows count={5} />
      ) : waiting === 0 ? (
        <EmptyState icon={<Icon name="check" />} tone="ok" title="You're all caught up">
          New asks from your companions show up here.
        </EmptyState>
      ) : (
        <>
          {asks.length > 0 &&
            (wide ? (
              <Stack gap="section" label="Decisions">
                <SectionHeader title="To decide" count={asks.length} />
                <SplitView
                  aria-label="Decisions"
                  open={!!current}
                  list={
                    <Group>
                      {asks.map((r) => (
                        <NeedRow
                          key={rowKey(r)}
                          row={r}
                          now={now}
                          selected={r === current}
                          onSelect={() => {
                            setPicked(rowKey(r));
                          }}
                        />
                      ))}
                    </Group>
                  }
                  detail={
                    current && (
                      <Stack gap="section">
                        <Decide key={rowKey(current)} row={current} keys />
                        <Inline gap="sm">
                          <Text variant="footnote" tone="muted">
                            <Kbd>J</Kbd> <Kbd>K</Kbd> move · <Kbd>A</Kbd> send · <Kbd>C</Kbd> change · <Kbd>D</Kbd> decline
                          </Text>
                        </Inline>
                      </Stack>
                    )
                  }
                />
              </Stack>
            ) : (
              <Stack gap="section" label="Decisions">
                <SectionHeader title="To decide" count={asks.length} />
                {asks.map((r) => (
                  <Decide key={rowKey(r)} row={r} />
                ))}
              </Stack>
            ))}
          {others.length > 0 && (
            <Stack gap="section" label="Also waiting">
              <SectionHeader title="Also waiting" count={others.length} />
              <Group>
                {others.map((r) => (
                  <NeedRow key={rowKey(r)} row={r} now={now} />
                ))}
              </Group>
            </Stack>
          )}
        </>
      )}
      {look.length > 0 && (
        <Group header="Worth a look">
          {look.map((n) => (
            <Row
              key={n.title}
              icon={<GlyphTile icon={n.icon || 'info'} tone={toneIcon(n)} />}
              title={n.title}
              detail={n.detail}
              chevron={!!n.to}
              render={n.to ? opens(n.to) : undefined}
            />
          ))}
        </Group>
      )}
    </Screen>
  );
}
