import * as stylex from '@stylexjs/stylex';
import { type ReactNode, useState } from 'react';
import { useParams } from 'react-router';
import type { ConversationLine, Task } from '../../api/types';
import { chatApp, dayLabel, fraction } from '../../lib/companion';
import { plural } from '../../lib/format';
import { colors, font, radius, space, text } from '../../theme/tokens.stylex';
import { ActButton } from '../../ui/actions';
import { Button, LinkButton } from '../../ui/Button';
import { FoldRow } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Meter } from '../../ui/status';
import { emojify } from 'node-emoji';
import { Markdown } from '../../ui/Markdown';
import { Avatar } from './parts';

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
  day: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    fontSize: text.xs,
    fontWeight: 600,
    color: colors.faint,
    '::after': { content: '""', flexGrow: 1, height: 1, backgroundColor: colors.line },
  },
  msg: {
    display: 'grid',
    gridTemplateColumns: '36px minmax(0, 1fr)',
    columnGap: space.md,
    paddingBlock: space.xs,
    paddingInline: space.lg,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
  },
  first: { paddingTop: space.md },
  // the companion's own words: marked the way the copy thread marks the app
  ours: { boxShadow: `inset 2px 0 0 ${colors.accent}` },
  gutter: { paddingTop: 2 },
  stamp: {
    fontFamily: font.mono,
    fontSize: text.xxs,
    color: colors.faint,
    paddingTop: 4,
    whiteSpace: 'nowrap',
  },
  head: { display: 'flex', alignItems: 'baseline', gap: space.sm, flexWrap: 'wrap' },
  name: { fontWeight: 700 },
  app: {
    fontSize: text.xxs,
    fontWeight: 600,
    paddingInline: space.xxs,
    borderRadius: radius.xs,
    color: colors.muted,
    backgroundColor: colors.raised,
  },
  time: { fontSize: text.xs, color: colors.faint },
  text: { overflowWrap: 'anywhere', fontSize: text.md },
  content: { display: 'grid', gap: space.xxs, minWidth: 0 },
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
  more: { paddingInline: space.lg, paddingBlock: space.xs },
  // a decision between the messages, indented under the avatars' column
  event: { paddingBlock: space.xs, paddingInline: space.lg },
  // your private exchange with the companion: a quiet dashed rail, folded
  private: {
    marginInline: space.lg,
    marginBlock: space.xxs,
    paddingBlock: space.xs,
    paddingInline: space.md,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.line2,
    backgroundColor: colors.sunk,
  },
  privateRow: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0, flexGrow: 1 },
  privateWho: { fontWeight: 600, color: colors.fg, whiteSpace: 'nowrap' },
  privateFirst: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  privateBody: { paddingTop: space.sm, fontSize: text.md },
});

const time = (t: number) => new Date(t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The agent's summary of a long case: what was asked, what was done, where it stands, what waits on you. */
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
 * one block per run of messages, days apart, edits and deletions shown. The same conversation your copy thread has. */
export function Conversation({
  t,
  lines,
  talk,
  events,
  me,
}: {
  t: Task;
  lines: ConversationLine[];
  talk: ConversationLine[];
  events: TimelineEvent[];
  me: string;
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
              confirm={`Copy this conversation into your ${app.name} DM again, under a new head? The old copy is deleted as it goes.`}
            />
          )}
          {t.slack && <LinkButton label={`Open in ${app.name}`} icon={app.icon} to={t.slack} small />}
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

type Entry =
  | { kind: 'said'; at: number; key: string; line: ConversationLine }
  | { kind: 'private'; at: number; key: string; line: ConversationLine }
  | { kind: 'event'; at: number; key: string; node: ReactNode };

/** The whole case in time order: the colleague's thread as the app shows it, your private exchange with the companion
 * folded where it happened, and the decisions between them. Days apart, one block per run of one person's messages,
 * the newest SHOWN first with the rest a tap away. */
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
            {newDay && <div {...stylex.props(styles.day)}>{dayLabel(e.at)}</div>}
            {e.kind === 'said' ? (
              <Message l={e.line} run={run} />
            ) : e.kind === 'private' ? (
              <PrivateLine l={e.line} me={me} />
            ) : (
              <div {...stylex.props(styles.event)}>{e.node}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One message of your private exchange with the companion, folded where it happened: who to whom, its first words,
 * the time; a tap shows it whole. The colleague never sees it. */
function PrivateLine({ l, me }: { l: ConversationLine; me: string }) {
  const fromYou = l.kind === 'owner';
  // its first real words: emoji drawn, Markdown marks dropped, a bare "Leafy → you:" label line skipped
  const first =
    emojify(l.text)
      .split('\n')
      .map((s) => s.replace(/\*\*|__|`|^[>#\s]+|~~/g, '').trim())
      .find((s) => s && !/^\S+ → \S+:$/.test(s)) ?? '';
  return (
    <div {...stylex.props(styles.private)}>
      <FoldRow
        summary={
          <span {...stylex.props(styles.privateRow)}>
            <Icon name="key" size={12} />
            <span {...stylex.props(styles.privateWho)}>{fromYou ? `You → ${me}` : `${me} → you`}</span>
            <span {...stylex.props(styles.privateFirst)}>{first}</span>
            <span {...stylex.props(styles.time)}>{time(l.at)}</span>
          </span>
        }
      >
        <div {...stylex.props(styles.privateBody)}>
          <Markdown text={l.text} slack={l.app === 'slack' && l.link !== ''} />
        </div>
      </FoldRow>
    </div>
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
  return (
    <article
      {...stylex.props(styles.msg, !run && styles.first, l.kind === 'companion' && styles.ours)}
      aria-label={`${l.who} at ${time(l.at)}`}
    >
      <div {...stylex.props(styles.gutter)}>
        {run ? (
          <span {...stylex.props(styles.stamp)}>{time(l.at).replace(/\s?[AP]M$/i, '')}</span>
        ) : (
          <Avatar name={l.who} src={l.avatar} size={36} />
        )}
      </div>
      <div {...stylex.props(styles.content)}>
        {!run && (
          <div {...stylex.props(styles.head)}>
            <span {...stylex.props(styles.name)}>{l.who}</span>
            {bot && <span {...stylex.props(styles.app)}>APP</span>}
            {l.link ? (
              <a href={l.link} target="_blank" rel="noreferrer" {...stylex.props(styles.time)}>
                {time(l.at)}
              </a>
            ) : (
              <span {...stylex.props(styles.time)}>{time(l.at)}</span>
            )}
            {l.state === 'edited' && <span {...stylex.props(styles.edited)}>edited</span>}
          </div>
        )}
        {l.state === 'deleted' ? (
          <span {...stylex.props(styles.gone)}>This message was deleted.</span>
        ) : (
          <div {...stylex.props(styles.text)}>
            {/* lines saved before they said their markup: Slack's own when read from Slack */}
            <Markdown text={l.text} slack={(l.markup ?? (l.app === 'slack' ? 'slack' : 'markdown')) === 'slack'} />
            {run && l.state === 'edited' && <span {...stylex.props(styles.edited)}>edited</span>}
          </div>
        )}
        {l.files.length > 0 && (
          <div {...stylex.props(styles.files)}>
            {l.files.map((f) => (
              <span key={f} {...stylex.props(styles.file)}>
                <Icon name="files" size={12} />
                {f}
              </span>
            ))}
          </div>
        )}
      </div>
    </article>
  );
}
