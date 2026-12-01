import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useParams } from 'react-router';
import type { ConversationLine, Task } from '../../api/types';
import { chatApp, dayLabel, fraction } from '../../lib/companion';
import { plural } from '../../lib/format';
import { colors, font, radius, space, text } from '../../theme/tokens.stylex';
import { ActButton } from '../../ui/actions';
import { Button, LinkButton } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Meter } from '../../ui/status';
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
  summaryText: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.55, fontSize: text.md },
  faint: { color: colors.faint, fontSize: text.sm, fontWeight: 400 },
  box: { display: 'grid', borderRadius: radius.sm, borderWidth: 1, borderStyle: 'solid', borderColor: colors.line },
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
  list: { display: 'grid', paddingBlock: space.sm },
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
    paddingTop: 3,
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
  text: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.5, fontSize: text.md },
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
export function Conversation({ t, lines, me }: { t: Task; lines: ConversationLine[]; me: string }) {
  const { name = '' } = useParams();
  const [head] = lines;
  if (!head) return null;
  const app = chatApp(head.app);
  const saved = head.link !== '' || head.where !== ''; // read from the app; else from the companion's ledger (older)
  const where = saved ? head.where : `${me}'s records`;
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
      <Messages lines={lines} />
    </section>
  );
}

/** The colleague's thread (lines saved before there was a side are the thread's). */
export const theirs = (t: Task) => t.conversation.filter((l) => l.side !== 'private');

/** Your private thread with the companion about the case, kept in its database (two-thread cases only). */
export const privateTalk = (t: Task) => t.conversation.filter((l) => l.side === 'private');

/** Messages read like the chat app: one block per run of one person's messages, days apart, the newest SHOWN first
 * with the rest a tap away. */
export function Messages({ lines }: { lines: ConversationLine[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(-SHOWN);
  const hidden = lines.length - shown.length;
  return (
    <div {...stylex.props(styles.list)}>
      {hidden > 0 && (
        <div {...stylex.props(styles.more)}>
          <Button
            label={`Show ${plural(hidden, 'earlier message')}`}
            icon="history"
            small
            onClick={() => {
              setAll(true);
            }}
          />
        </div>
      )}
      {shown.map((l, i) => {
        const prev = shown[i - 1];
        const newDay = !prev || dayLabel(prev.at) !== dayLabel(l.at);
        const run = !newDay && prev.who === l.who && l.at - prev.at < RUN;
        return (
          <div key={l.ts}>
            {newDay && <div {...stylex.props(styles.day)}>{dayLabel(l.at)}</div>}
            <Message l={l} run={run} />
          </div>
        );
      })}
    </div>
  );
}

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
        {run ? <span {...stylex.props(styles.stamp)}>{time(l.at)}</span> : <Avatar name={l.who} src={l.avatar} size={36} />}
      </div>
      <div>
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
          </div>
        )}
        {l.state === 'deleted' ? (
          <span {...stylex.props(styles.gone)}>This message was deleted.</span>
        ) : (
          <div {...stylex.props(styles.text)}>
            <Markdown text={l.text} slack={l.app === 'slack'} />
            {l.state === 'edited' && <span {...stylex.props(styles.edited)}> (edited)</span>}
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
