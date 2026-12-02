import * as stylex from '@stylexjs/stylex';
import type { Event } from '../api/types';
import { capitalize } from '../lib/format';
import { colors, font, space, text } from '../theme/tokens.stylex';
import { Card } from './Card';
import { Icon } from './Icon';
import { Empty, Section } from './page';
import { When } from './When';
import { usePages } from '../lib/usePages';
import { Pager } from './Pager';

const styles = stylex.create({
  feed: { display: 'grid', paddingBlock: space.sm },
  // a timeline: each event hangs off one thin line running down the left
  ev: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: '22px minmax(0, 1fr) auto',
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xxl,
    alignItems: 'start',
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    transitionProperty: 'background-color',
    transitionDuration: '160ms',
    '::before': {
      content: '""',
      position: 'absolute',
      insetInlineStart: 26.5,
      top: 0,
      bottom: 0,
      width: 1,
      backgroundColor: colors.line2,
    },
  },
  mark: {
    position: 'relative',
    zIndex: 1,
    width: 22,
    height: 22,
    display: 'grid',
    placeItems: 'center',
    borderRadius: '50%',
    color: colors.faint,
    backgroundColor: colors.panel,
  },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  info: { color: colors.info },
  warn: { color: colors.warn },
  body: { minWidth: 0 },
  meta: { fontSize: text.xxs, color: colors.faint },
  word: { fontWeight: 600 },
  title: { fontWeight: 500, overflowWrap: 'anywhere' },
  detail: {
    color: colors.muted,
    fontSize: text.md,
    overflowWrap: 'anywhere',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  when: { fontFamily: font.mono, color: colors.faint, fontSize: text.xs, whiteSpace: 'nowrap' },
});

interface Kind {
  word: string;
  icon: string;
  tone?: 'ok' | 'bad' | 'info' | 'warn';
}

// each kind is a word and an icon, so its colour is never the only clue
const KINDS: Record<string, Kind> = {
  sent: { word: 'Sent', icon: 'send', tone: 'ok' },
  received: { word: 'Received', icon: 'inbox' },
  files: { word: 'Files', icon: 'files', tone: 'ok' },
  finished: { word: 'Done', icon: 'check', tone: 'ok' },
  approved: { word: 'Approved', icon: 'check', tone: 'ok' },
  cleanup: { word: 'Cleanup', icon: 'broom', tone: 'ok' },
  deploy: { word: 'Deploy', icon: 'layers' },
  task: { word: 'Task', icon: 'next' },
  private: { word: 'Private', icon: 'eye' },
  live: { word: 'Live', icon: 'power', tone: 'info' },
  started: { word: 'Started', icon: 'next', tone: 'info' },
  secret: { word: 'Secret', icon: 'key', tone: 'info' },
  restart: { word: 'Restart', icon: 'refresh', tone: 'info' },
  approval: { word: 'Needs you', icon: 'bell', tone: 'warn' },
  retry: { word: 'Retry', icon: 'refresh', tone: 'warn' },
  alert: { word: 'Alert', icon: 'alert', tone: 'warn' },
  failed: { word: 'Failed', icon: 'x', tone: 'bad' },
};

const FAILED: Kind = { word: 'Failed', icon: 'x', tone: 'bad' };

const kindOf = (e: Event): Kind =>
  e.ok === false ? FAILED : (KINDS[e.kind] ?? { word: capitalize(e.kind || 'event'), icon: 'history' });

interface FeedProps {
  events: Event[];
  showSource?: boolean;
  empty?: string;
}

export function Feed({ events, showSource = false, empty = 'Activity shows up here as it happens.' }: FeedProps) {
  if (!events.length) return <Empty title="Nothing yet" text={empty} icon="clock" />;
  return (
    <div {...stylex.props(styles.feed)}>
      {events.map((e, i) => {
        const kind = kindOf(e);
        const tone = kind.tone && styles[kind.tone];
        return (
          <div key={`${e.at}-${i}`} {...stylex.props(styles.ev)}>
            <span aria-hidden {...stylex.props(styles.mark, tone)}>
              <Icon name={kind.icon} size={14} />
            </span>
            <div {...stylex.props(styles.body)}>
              <div {...stylex.props(styles.meta)}>
                <span {...stylex.props(styles.word, tone)}>{kind.word}</span>
                {showSource && e.source && ` · ${e.source}`}
              </div>
              <div {...stylex.props(styles.title)}>
                {e.title}
                {e.to && (
                  <>
                    {' '}
                    → <b>{e.to}</b>
                  </>
                )}
              </div>
              {e.detail && <div {...stylex.props(styles.detail)}>{e.detail}</div>}
            </div>
            <div {...stylex.props(styles.when)}>
              <When t={e.at} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

const PAGE = 8;

export function FeedSection({ title, sub, events, ...feed }: FeedProps & { title: string; sub?: string }) {
  const pages = usePages(events, PAGE);
  return (
    <Section title={title} sub={sub} right={<Pager {...pages} />}>
      <Card>
        <Feed events={pages.shown} {...feed} />
      </Card>
    </Section>
  );
}
