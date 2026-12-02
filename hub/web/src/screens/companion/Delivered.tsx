import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { Event } from '../../api/types';
import { SENT_FILTERS, delivery, sentTo, slackPlain, type SentTo } from '../../lib/companion';
import { dayLabel, timeOfDay } from '../../lib/format';
import { usePages } from '../../lib/usePages';
import { colors, font, media, space, text } from '../../theme/tokens.stylex';
import { Card } from '../../ui/Card';
import { Disclosure } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Inline } from '../../ui/layout';
import { Empty, Section, type SectionViews } from '../../ui/page';
import { Pager } from '../../ui/Pager';
import { Select } from '../../ui/Select';
import { DayRule } from '../../ui/text';
import { useChatApp } from './chatApp';

const PAGE = 15;

const ICON = { person: 'chat', github: 'github' } as const; // a channel shows its chat app's icon

const styles = stylex.create({
  day: { paddingTop: space.xs, paddingInline: { default: space.xxl, [media.phone]: space.lg } },
  // one line each: where it went, what it was, when
  row: {
    display: 'grid',
    gridTemplateColumns: { default: '18px minmax(0, 13rem) minmax(0, 1fr) auto', [media.phone]: '18px minmax(0, 1fr) auto' },
    gridTemplateAreas: { default: '"icon to what when"', [media.phone]: '"icon to when" ". what what"' },
    columnGap: space.md,
    rowGap: space.xxs,
    alignItems: 'baseline',
    paddingBlock: space.md,
    paddingInline: { default: space.xxl, [media.phone]: space.lg },
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  icon: {
    gridColumnEnd: 'icon',
    gridColumnStart: 'icon',
    gridRowEnd: 'icon',
    gridRowStart: 'icon',
    alignSelf: 'center',
    display: 'flex',
    color: colors.faint,
  },
  to: {
    gridColumnEnd: 'to',
    gridColumnStart: 'to',
    gridRowEnd: 'to',
    gridRowStart: 'to',
    fontWeight: 600,
    minWidth: 0,
    overflowWrap: 'anywhere',
    color: colors.fg,
  },
  toLink: { color: { default: colors.fg, ':hover': colors.accent } },
  // what it was and its note, over two lines at most; the whole message folds open under the row
  what: {
    gridColumnEnd: 'what',
    gridColumnStart: 'what',
    gridRowEnd: 'what',
    gridRowStart: 'what',
    minWidth: 0,
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
  },
  note: { color: colors.muted },
  when: {
    gridColumnEnd: 'when',
    gridColumnStart: 'when',
    gridRowEnd: 'when',
    gridRowStart: 'when',
    fontFamily: font.mono,
    fontSize: text.sm,
    color: colors.faint,
    whiteSpace: 'nowrap',
  },
  bad: { color: colors.bad },
  // the whole message, under its row
  full: {
    paddingBottom: space.md,
    paddingInline: { default: space.xxl, [media.phone]: space.lg },
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,
  },
  fullText: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: colors.fg, fontSize: text.md, lineHeight: 1.5 },
});

/** A message longer than its one-line note: the full text, for a Disclosure under the row. */
function fullText(e: Event, note: string) {
  const all = slackPlain(e.detail ?? '').trim();
  return all && all !== note.trim() ? all : '';
}

function Item({ e }: { e: Event }) {
  const d = delivery(e);
  const full = fullText(e, d.note);
  return full ? (
    <div>
      <Row e={e} />
      <div {...stylex.props(styles.full)}>
        <Disclosure label="Full message">
          <div {...stylex.props(styles.fullText)}>{full}</div>
        </Disclosure>
      </div>
    </div>
  ) : (
    <Row e={e} />
  );
}

function Row({ e }: { e: Event }) {
  const d = delivery(e);
  const app = useChatApp();
  const failed = e.ok === false;
  return (
    <div {...stylex.props(styles.row)}>
      <span {...stylex.props(styles.icon, failed && styles.bad)}>
        <Icon name={failed ? 'alert' : d.where === 'channel' ? app.icon : ICON[d.where]} size={16} />
      </span>
      {d.link ? (
        <a href={d.link} target="_blank" rel="noopener" {...stylex.props(styles.to, styles.toLink)}>
          {d.to}
        </a>
      ) : (
        <span {...stylex.props(styles.to)}>{d.to}</span>
      )}
      <span {...stylex.props(styles.what)}>
        {failed ? <span {...stylex.props(styles.bad)}>Not sent: {d.what}</span> : d.what}
        {d.note && <span {...stylex.props(styles.note, failed && styles.bad)}> · {d.note}</span>}
      </span>
      <span {...stylex.props(styles.when)}>{timeOfDay(e.at)}</span>
    </div>
  );
}

/** Everything the companion delivered, by day: who or where on the left, what it was in the middle. */
export function Delivered({ events: all, views }: { events: Event[]; views?: SectionViews }) {
  const [to, setTo] = useState<SentTo>('all');
  const events = to === 'all' ? all : all.filter((e) => sentTo(e) === to);
  const pages = usePages(events, PAGE);
  const app = useChatApp();
  // a dropdown, as the other History filters: these labels are too long for a segmented row on a phone
  const options = SENT_FILTERS.map((f) => {
    // "Channels" is the hub's word for chat apps; the app's own channels are named for it
    const name = f.value === 'channel' ? `In ${app.name} channels` : f.label;
    const count = f.value === 'all' ? all.length : all.filter((e) => sentTo(e) === f.value).length;
    return { value: f.value, label: `${name} · ${count}` };
  });
  const days: [string, Event[]][] = [];
  for (const e of pages.shown) {
    const label = dayLabel(e.at);
    const last = days.at(-1);
    if (last?.[0] === label) last[1].push(e);
    else days.push([label, [e]]);
  }
  return (
    <Section
      title="Sent"
      views={views}
      icon="send"
      sub="Who or where it sent to, and what."
      right={
        <Inline gap="md">
          <Select
            label="Filter deliveries"
            value={to}
            options={options}
            onChange={(v) => {
              setTo(v as SentTo);
              pages.setPage(0);
            }}
          />
          <Pager {...pages} />
        </Inline>
      }
    >
      <Card>
        {events.length ? (
          days.map(([label, list]) => (
            <section key={label} aria-label={label}>
              <div {...stylex.props(styles.day)}>
                <DayRule>{label}</DayRule>
              </div>
              {list.map((e, i) => (
                <Item key={`${e.at}-${i}`} e={e} />
              ))}
            </section>
          ))
        ) : (
          <Empty
            title={all.length ? 'Nothing here' : 'Nothing sent yet'}
            text={all.length ? 'Nothing it sent matches this filter.' : 'Messages, files and logins sent for you show up here.'}
            icon="send"
          />
        )}
      </Card>
    </Section>
  );
}
