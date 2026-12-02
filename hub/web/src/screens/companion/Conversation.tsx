import * as stylex from '@stylexjs/stylex';
import { type ReactNode, useState } from 'react';
import { useParams } from 'react-router';
import type { ConversationLine, Task } from '../../api/types';
import { chatApp, fraction, inSlackMarkup } from '../../lib/companion';
import { dayLabel, plural, timeOfDay } from '../../lib/format';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { ActButton } from '../../ui/actions';
import { Button, LinkButton } from '../../ui/Button';
import { Disclosure } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Avatar, Meter } from '../../ui/status';
import { DayRule } from '../../ui/text';
import { emojify } from '../../lib/markdown';
import { Markdown } from '../../ui/Markdown';

const SHOWN = 40; // the newest messages first shown; older ones a tap away
const RUN = 300; // seconds: one person's messages this close together read as one block, as in Slack

const styles = stylex.create({
  // what the agent made of a long case: read first, the conversation below for the details
  summary: {
    display: 'grid',
    gap: space.sm,
    padding: space.lg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.sunk,
  },
  summaryHead: { display: 'flex', alignItems: 'center', gap: space.sm, fontWeight: 600 },
  summaryText: { overflowWrap: 'anywhere', fontSize: text.md },
  faint: { color: colors.faint, fontSize: text.sm, fontWeight: 400 },
  box: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    minWidth: 0,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
  },
  // the app and the place, like the header of a Slack thread
  bar: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    flexWrap: 'wrap',
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,
    fontSize: text.sm,
    color: colors.muted,
  },
  where: { fontWeight: 600, color: colors.fg },
  open: { marginInlineStart: 'auto', display: 'flex', alignItems: 'center', gap: space.xs, flexWrap: 'wrap' },
  progress: {
    display: 'grid',
    gap: space.sm,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,
    fontSize: text.sm,
    color: colors.muted,
  },
  progressRow: { display: 'grid', gap: space.xxs },
  list: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', paddingBlock: space.sm },
  day: { paddingInline: space.lg },
  more: { paddingInline: space.lg, paddingBlock: space.xs },
  // every entry, whatever it is: a face or an icon, then who and what, then its time on the right
  row: {
    display: 'grid',
    gridTemplateColumns: '36px minmax(0, 1fr) auto',
    columnGap: space.md,
    paddingBlock: space.xs,
    paddingInlineStart: `calc(${space.lg} - 2px)`,
    paddingInlineEnd: space.lg,
    borderLeftWidth: 2,
    borderLeftStyle: 'solid',
    borderLeftColor: 'transparent',
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
  },
  first: { paddingTop: space.md },
  // the companion's own words in the thread
  ours: { borderLeftColor: colors.accent },
  // between you and the companion: the colleague never sees it
  private: { borderLeftStyle: 'dashed', borderLeftColor: colors.line2 },
  gutter: { display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: 2, color: colors.muted },
  time: {
    fontSize: text.xs,
    color: colors.faint,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    paddingTop: 3,
    textAlign: 'end',
  },
  timeLink: { color: { default: colors.faint, ':hover': colors.accent } },
  content: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space.xxs, minWidth: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap', minWidth: 0 },
  name: { fontWeight: 700 },
  tag: {
    fontSize: text.xxs,
    fontWeight: 600,
    paddingInline: space.xxs,
    borderRadius: radius.xs,
    color: colors.muted,
    backgroundColor: colors.raised,
  },
  text: { overflowWrap: 'anywhere', fontSize: text.md },
  gone: { fontStyle: 'italic', color: colors.faint, fontSize: text.md },
  edited: { fontSize: text.xs, color: colors.faint },
  files: { display: 'flex', flexWrap: 'wrap', gap: space.xs, paddingTop: space.xxs },
  file: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    paddingBlock: space.xxxs,
    paddingInline: space.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    fontSize: text.sm,
    color: colors.muted,
  },
  privateRow: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0, flexGrow: 1, fontSize: text.md },
  privateWho: { fontWeight: 600, color: colors.fg, whiteSpace: 'nowrap' },
  privateFirst: {
    flexGrow: 1,
    minWidth: 0,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  privateBody: { paddingTop: space.sm, fontSize: text.md },
});

/** The agent's summary of a long case: what was asked, what was done, where it stands, what needs you. */
export function CaseSummary({ t, me }: { t: Task; me: string }) {
  if (!t.summary) return null;
  return (
    <section {...stylex.props(styles.summary)} aria-label="Summary so far">
      <span {...stylex.props(styles.summaryHead)}>
        <Icon name="bot" size={16} />
        So far
        <span {...stylex.props(styles.faint)}>
          summarized by {me} · {plural(theirs(t).length, 'message')}
        </span>
      </span>
      <div {...stylex.props(styles.summaryText)}>
        <Markdown text={t.summary} />
      </div>
    </section>
  );
}

/** The case's thread as it stands in its chat app, read like the app itself: avatars, names, the app's mark on bots,
 * one block per run of messages, days apart, edits and deletions shown. The same conversation your copy thread has.
 * `link`: the case in its chat app, the one way there. */
export function Conversation({
  t,
  lines,
  talk,
  events,
  me,
  link,
}: {
  t: Task;
  lines: ConversationLine[];
  talk: ConversationLine[];
  events: TimelineEvent[];
  me: string;
  link: string;
}) {
  const { name = '' } = useParams();
  const [head] = [...lines, ...talk];
  if (!head && !events.length) return null;
  const app = chatApp(head?.app);
  // read from the app (a saved thread), else from the companion's ledger (a case from before the thread was saved)
  const saved = lines.some((l) => l.link !== '' || l.where !== '');
  const where = saved && head ? head.where : `${me}'s records`;
  return (
    <section {...stylex.props(styles.box)} aria-label={`The conversation in ${where}`}>
      <div {...stylex.props(styles.bar)}>
        <Icon name={saved ? app.icon : 'history'} size={14} />
        <span {...stylex.props(styles.where)}>{where}</span>
        <span>· {plural(lines.length, 'message')}</span>
        <span {...stylex.props(styles.open)}>
          {saved && (
            <ActButton
              label="Copy again"
              icon="refresh"
              small
              variant="quiet"
              url={`/api/companions/${name}/remirror`}
              body={{ task: t.id }}
              confirm={{
                text: `Copy this conversation into your ${app.name} DM again? The old copy is deleted as the new one fills.`,
                action: 'Copy again',
              }}
            />
          )}
          {link && <LinkButton label={`Open in ${app.name}`} icon={app.icon} to={link} small />}
        </span>
      </div>
      {saved && <CopyState t={t} app={app.name} />}
      <Timeline lines={lines} talk={talk} events={events} me={me} />
    </section>
  );
}

/** A decision or a change in the case (an approval, a refusal, an edit), placed in the timeline at its time. */
export interface TimelineEvent {
  key: string;
  at: number;
  node: ReactNode;
}

/** One row of the case's timeline, the same for a message, a private line and an event with its decision: `gutter` (a
 * face, an icon, or nothing in a run), the row itself, and `time` on the right. `mark`: the companion's words, or
 * private. */
export function TimelineRow({
  gutter,
  time,
  label,
  mark,
  first = true,
  children,
}: {
  gutter?: ReactNode;
  time: ReactNode;
  label: string;
  mark?: 'ours' | 'private';
  first?: boolean;
  children: ReactNode;
}) {
  return (
    <article {...stylex.props(styles.row, first && styles.first, mark && styles[mark])} aria-label={label}>
      <div {...stylex.props(styles.gutter)}>{gutter}</div>
      <div {...stylex.props(styles.content)}>{children}</div>
      <div {...stylex.props(styles.time)}>{time}</div>
    </article>
  );
}

/** The top line of a row: who (or what), its marks and its state, wrapping on a narrow screen. */
export const RowHead = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.head)}>{children}</div>;

/** A small mark beside a name: APP on a bot, "side answer", "question". */
export const RowTag = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.tag)}>{children}</span>;

/** A row's words. */
export const RowText = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.text)}>{children}</div>;

/** The files on a message, one chip each. */
export function RowFiles({ files }: { files: string[] }) {
  if (!files.length) return null;
  return (
    <div {...stylex.props(styles.files)}>
      {files.map((f) => (
        <span key={f} {...stylex.props(styles.file)}>
          <Icon name="files" size={12} />
          {f}
        </span>
      ))}
    </div>
  );
}

type Entry =
  | { kind: 'said'; at: number; key: string; line: ConversationLine }
  | { kind: 'private'; at: number; key: string; line: ConversationLine }
  | { kind: 'event'; at: number; key: string; node: ReactNode };

/** The whole case in time order: the colleague's thread as the app shows it, your private exchange with the companion
 * folded where it happened, and the events with their decisions between them. Days apart, one block per run of one
 * person's messages, the newest SHOWN first with the rest a tap away. */
function Timeline({
  lines,
  talk,
  events,
  me,
}: {
  lines: ConversationLine[];
  talk: ConversationLine[];
  events: TimelineEvent[];
  me: string;
}) {
  const [all, setAll] = useState(false);
  const entries: Entry[] = [
    ...lines.map((l): Entry => ({ kind: 'said', at: l.at, key: `t${l.ts}`, line: l })),
    ...talk.map((l): Entry => ({ kind: 'private', at: l.at, key: `p${l.ts}`, line: l })),
    ...events.map((e): Entry => ({ kind: 'event', at: e.at, key: `e${e.key}`, node: e.node })),
  ].sort((a, b) => a.at - b.at);
  const shown = all ? entries : entries.slice(-SHOWN);
  const hidden = entries.length - shown.length;
  return (
    <div {...stylex.props(styles.list)}>
      {hidden > 0 && (
        <div {...stylex.props(styles.more)}>
          <Button
            label={`Show ${plural(hidden, 'earlier entry', 'earlier entries')}`}
            icon="history"
            small
            onClick={() => {
              setAll(true);
            }}
          />
        </div>
      )}
      {shown.map((e, i) => {
        const prev = shown[i - 1];
        const newDay = !prev || dayLabel(prev.at) !== dayLabel(e.at);
        const run = e.kind === 'said' && prev?.kind === 'said' && !newDay && prev.line.who === e.line.who && e.at - prev.at < RUN;
        return (
          <div key={e.key}>
            {newDay && (
              <div {...stylex.props(styles.day)}>
                <DayRule>{dayLabel(e.at)}</DayRule>
              </div>
            )}
            {e.kind === 'said' ? (
              <Message l={e.line} run={run} />
            ) : e.kind === 'private' ? (
              <PrivateLine l={e.line} me={me} />
            ) : (
              e.node
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One message of your private exchange with the companion, folded where it happened: who to whom and its first
 * words; a tap shows it whole. The colleague never sees it. */
function PrivateLine({ l, me }: { l: ConversationLine; me: string }) {
  const fromYou = l.kind === 'owner';
  const who = fromYou ? `You → ${me}` : `${me} → you`;
  // its first real words: emoji drawn, Markdown marks dropped, a bare "Leafy → you:" label line skipped
  const first =
    emojify(l.text)
      .split('\n')
      .map((s) => s.replace(/\*\*|__|`|^[>#\s]+|~~/g, '').trim())
      .find((s) => s && !/^\S+ → \S+:$/.test(s)) ?? '';
  return (
    <TimelineRow gutter={<Avatar name={fromYou ? 'You' : me} size={24} />} time={timeOfDay(l.at)} label={who} mark="private">
      <Disclosure
        label={
          <span {...stylex.props(styles.privateRow)}>
            <span {...stylex.props(styles.privateWho)}>{who}</span>
            <span {...stylex.props(styles.privateFirst)}>{first}</span>
          </span>
        }
      >
        <div {...stylex.props(styles.privateBody)}>
          <Markdown text={l.text} slack={inSlackMarkup(l) && l.link !== ''} />
        </div>
      </Disclosure>
    </TimelineRow>
  );
}

/** The colleague's thread (lines saved before there was a side are the thread's). */
export const theirs = (t: Task) => t.conversation.filter((l) => l.side !== 'private');

/** Your private thread with the companion about the case, kept in its database (two-thread cases only). */
export const privateTalk = (t: Task) => t.conversation.filter((l) => l.side === 'private');

/** How your DM copy is doing: being copied, an old copy being removed, or up to date (nothing shown). */
function CopyState({ t, app }: { t: Task; app: string }) {
  const [copied, total] = fraction(t.copied);
  const [cleared, old] = fraction(t.clearing);
  const rows: [string, number][] = [];
  if (total > copied) rows.push([`Copying into your ${app} DM · ${copied} of ${total}`, copied / total]);
  if (old) rows.push([`Removing the old copy · ${cleared} of ${old}`, cleared / old]);
  if (!rows.length) return null;
  return (
    <output {...stylex.props(styles.progress)}>
      {rows.map(([label, share]) => (
        <div key={label} {...stylex.props(styles.progressRow)}>
          <span>{label}</span>
          <Meter pct={Math.round(share * 100)} label={label} />
        </div>
      ))}
    </output>
  );
}

function Message({ l, run }: { l: ConversationLine; run: boolean }) {
  const bot = l.kind === 'app' || l.kind === 'companion';
  const time = timeOfDay(l.at);
  return (
    <TimelineRow
      gutter={run ? null : <Avatar name={l.who} src={l.avatar} size={36} />}
      time={
        l.link ? (
          <a href={l.link} target="_blank" rel="noreferrer" {...stylex.props(styles.timeLink)}>
            {time}
          </a>
        ) : (
          time
        )
      }
      label={`${l.who} at ${time}`}
      mark={l.kind === 'companion' ? 'ours' : undefined}
      first={!run}
    >
      {!run && (
        <RowHead>
          <span {...stylex.props(styles.name)}>{l.who}</span>
          {bot && <RowTag>APP</RowTag>}
          {l.state === 'edited' && <span {...stylex.props(styles.edited)}>edited</span>}
        </RowHead>
      )}
      {l.state === 'deleted' ? (
        <span {...stylex.props(styles.gone)}>This message was deleted.</span>
      ) : (
        <RowText>
          <Markdown text={l.text} slack={inSlackMarkup(l)} />
          {run && l.state === 'edited' && <span {...stylex.props(styles.edited)}>edited</span>}
        </RowText>
      )}
      <RowFiles files={l.files} />
    </TimelineRow>
  );
}
