import * as stylex from '@stylexjs/stylex';
import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { useChangeIt, useCompanion, useDecide, useUndo } from '../../api/queries';
import type { Decision } from '../../api/types';
import { ago } from '../../lib/format';
import { askedBy } from '../../lib/inbox';
import { Machine } from '../../lib/machine';
import { useNow } from '../../lib/useNow';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { useFeedback } from '../../lib/feedback';
import { Icon } from '../../ui/Icon';
import { SubmitField } from '../../ui/inputs';
import { Appear, Blink } from '../../ui/motion';
import { Avatar, Count } from '../../ui/status';
import { KeyValues } from '../../ui/text';
import { useChatApp } from './chatApp';
import { Markdown } from '../../ui/Markdown';

const styles = stylex.create({
  section: { display: 'grid', gap: space.md, minWidth: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.md, flexWrap: 'wrap', fontWeight: 600 },
  hint: { fontWeight: 400, fontSize: text.xs, color: colors.muted },
  empty: { display: 'flex', alignItems: 'center', gap: space.sm, fontSize: text.md, color: colors.muted },
  done: { color: colors.ok, display: 'inline-flex' },
  list: { display: 'grid', gap: space.md },
  card: {
    display: 'grid',
    gap: space.md,
    paddingBlock: space.xl,
    paddingInline: { default: space.xxl, [media.phone]: space.xl },
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.accentLine,
    backgroundColor: colors.panel,
    minWidth: 0,
  },
  // the same decision, one to a screen: the sheet or dialog is its frame
  bare: { padding: 0, borderWidth: 0, borderRadius: 0, backgroundColor: 'transparent' },
  settled: { borderColor: colors.line },
  top: { display: 'flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap', fontSize: text.xs, color: colors.muted },
  kind: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    paddingBlock: space.xxxs,
    paddingInline: space.sm,
    borderRadius: radius.sm,
    fontWeight: 600,
    color: colors.warn,
    backgroundColor: colors.warnSoft,
  },
  title: { margin: 0, fontSize: text.body, fontWeight: 600, overflowWrap: 'anywhere' },
  why: { margin: 0, fontSize: text.md, color: colors.muted },
  who: { display: 'inline-flex', alignItems: 'center', gap: space.sm },
  label: { fontSize: text.xs, fontWeight: 600, color: colors.muted },
  body: {
    margin: 0,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderRadius: radius.md,
    backgroundColor: colors.sunk,
    fontSize: text.md,
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  // long ones show their first lines until opened
  clamp: { display: '-webkit-box', WebkitLineClamp: 6, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
  actions: { display: 'flex', gap: space.sm, flexWrap: 'wrap', alignItems: 'center' },
  // on a phone the answers fill the row, big enough for a thumb
  answer: { flexGrow: { default: 0, [media.phone]: 1 }, display: 'flex' },
  status: { display: 'flex', alignItems: 'center', gap: space.sm, fontSize: text.md, overflowWrap: 'anywhere' },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  quiet: { color: colors.muted },
});

const KIND: Record<Decision['kind'], [string, string]> = {
  approval: ['Change', 'alert'],
  reply: ['Reply', 'send'],
  post: ['Post', 'send'],
  edit: ['Edit', 'edit'],
  login: ['Login', 'key'],
  request: ['Request', 'chat'],
  draft: ['Product update', 'send'],
};

/** Why it waits for you, by kind: what the companion never does on its own. */
const WHY: Record<Decision['kind'], string> = {
  approval: 'It changes nothing for someone else without your OK.',
  reply: 'Nothing goes to other people without your OK.',
  post: 'Nothing is posted in your name without your OK.',
  edit: 'Your messages are edited only with your OK.',
  login: 'A login is private: only you decide who gets one.',
  request: 'Someone asked it for something; you decide whether it takes it on.',
  draft: 'A product update goes out under your name.',
};

// the kinds whose body is the very text that would go out
const GOES_OUT = new Set<Decision['kind']>(['reply', 'post', 'edit', 'draft']);

/** How long the hub holds an approval before the companion acts on it (hub/store/companions.py HOLD_S). */
export const UNDO_MS = 6000;

// One card's answer from this browser: ready to answer; sending it to the hub; held there a few seconds (a yes, which
// can be undone: back to ready); handed to the companion, which acts like its chat card's button; then done, stale
// (decided in the chat app first) or failed (try again).
type Phase = 'ready' | 'sending' | 'held' | 'handed' | 'done' | 'stale' | 'failed';
export const CARD = new Machine<Phase>('approval card', {
  ready: ['sending'],
  sending: ['held', 'handed', 'failed'],
  held: ['handed', 'ready', 'failed'],
  handed: ['done', 'stale', 'failed', 'ready'], // ready: an undo that landed as the hold ran out
  done: [],
  stale: [],
  failed: ['sending'],
});

/** Where a card stands when the page sees the companion's own record of it (another tab, or after a reload). */
const fromServer = (s: Decision['state']): Phase =>
  s === 'waiting' ? 'ready' : s === 'deciding' ? 'handed' : s === 'approved' || s === 'declined' ? 'done' : s;

type Event = { type: 'move'; to: Phase } | { type: 'server'; state: Decision['state'] };

const PICKUP_MS = 60_000; // a companion that hasn't taken the answer by then is stuck or down: say so, offer a retry

function reduce(phase: Phase, e: Event): Phase {
  if (e.type === 'move') return CARD.to(phase, e.to);
  const seen = fromServer(e.state);
  // still waiting while ours is on its way (sending), held in the hub, or not yet taken (handed): not caught up yet
  if (seen === phase || (seen === 'ready' && (phase === 'sending' || phase === 'held' || phase === 'handed'))) return phase;
  if (CARD.can(phase, seen)) return CARD.to(phase, seen);
  return seen; // decided elsewhere (another tab, the chat app): the companion's record wins over this tab's view
}

/** What waits on the owner, under one heading with the hub's count for this companion: the decisions answered here
 * instead of in the chat app (the chat card updates too), then `children`, what is answered in the chat app. */
export function Approvals({
  name,
  display,
  decisions,
  count,
  children,
}: {
  name: string;
  display: string;
  decisions: Decision[];
  count: number;
  children?: ReactNode;
}) {
  const app = useChatApp();
  const faces = useCompanion(name).data?.faces; // the page's own query: who asked, by their picture
  const open = decisions.filter((d) => d.state === 'waiting' || d.state === 'deciding');
  const settled = decisions.filter((d) => d.state !== 'waiting' && d.state !== 'deciding').toReversed();
  return (
    <section {...stylex.props(styles.section)} aria-label="Needs you">
      {count > 0 ? (
        <div {...stylex.props(styles.head)}>
          <Count n={count} />
          {count === 1 ? 'One thing needs you' : `${count} things need you`}
          <span {...stylex.props(styles.hint)}>
            Decide here or in {app.name}; either updates the other. Questions are answered in {app.name}.
          </span>
        </div>
      ) : (
        <div {...stylex.props(styles.empty)}>
          <span {...stylex.props(styles.done)}>
            <Icon name="check" size={14} />
          </span>
          Nothing needs you.
        </div>
      )}
      <div {...stylex.props(styles.list)}>
        {open.map((d, i) => (
          <Appear key={d.id} i={i}>
            <DecisionCard name={name} display={display} d={d} face={faces?.people[d.who]} />
          </Appear>
        ))}
        {children}
      </div>
      {settled.length > 0 && (
        <div {...stylex.props(styles.list)}>
          <div {...stylex.props(styles.hint)}>Decided lately</div>
          {settled.slice(0, 3).map((d) => (
            <DecisionCard key={d.id} name={name} display={display} d={d} face={faces?.people[d.who]} />
          ))}
        </div>
      )}
    </section>
  );
}

/** One decision: who asked, what, and Approve / Decline. `alone`: one to a screen (the inbox's sheet, titled by it),
 * with where it goes, why you're asked, the whole text and Change it…; `onDone` closes it once answered. `face`: who
 * asked, their picture in the chat app. */
export function DecisionCard({
  name,
  display,
  d,
  alone,
  face,
}: {
  name: string;
  display: string;
  d: Decision;
  alone?: { onDone: () => void };
  face?: string;
}) {
  const now = useNow(15_000);
  const app = useChatApp();
  const decide = useDecide(name);
  const undo = useUndo(name);
  const changeIt = useChangeIt(name);
  const { toast, confirm, undoable } = useFeedback();
  const [phase, dispatch] = useReducer(reduce, d.state, fromServer);
  const [full, setFull] = useState(false);
  const [changing, setChanging] = useState(false);
  const [said, setSaid] = useState<boolean | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    dispatch({ type: 'server', state: d.state });
  }, [d.state]);
  useEffect(() => {
    if (phase !== 'held') return;
    const timer = setTimeout(() => {
      dispatch({ type: 'move', to: 'handed' });
    }, UNDO_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [phase]);
  useEffect(() => {
    if (phase !== 'handed' || d.state !== 'waiting') return;
    const timer = setTimeout(() => {
      setProblem(`${display} hasn't picked it up. Check it's running, then try again.`);
      dispatch({ type: 'move', to: 'failed' });
    }, PICKUP_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [phase, d.state, display]);
  const answer = async (approve: boolean) => {
    if (
      approve &&
      d.kind === 'login' &&
      !(await confirm(`Send ${d.who || 'them'} their login in a private DM?`, { action: 'Send' }))
    )
      return;
    setSaid(approve);
    setProblem('');
    dispatch({ type: 'move', to: 'sending' });
    const until = Date.now() + UNDO_MS; // counted from before the request, so it never outlasts the hub's hold
    try {
      await decide(d.id, approve, () => {
        dispatch({ type: 'move', to: approve ? 'held' : 'handed' });
        if (approve)
          undoable(`Approved: ${d.title}`, until, async () => {
            const words = await undo(d.id);
            dispatch({ type: 'move', to: 'ready' });
            return words;
          });
        alone?.onDone();
      });
    } catch (e) {
      dispatch({ type: 'move', to: 'failed' });
      setProblem((e as Error).message);
      toast((e as Error).message, true);
    }
  };
  const sendChange = async (line: string) => {
    try {
      toast(await changeIt(d.id, line));
      alone?.onDone();
    } catch (e) {
      toast((e as Error).message, true);
      throw e; // keeps what was written
    }
  };
  const [kindLabel, kindIcon] = KIND[d.kind];
  const long = d.body.length > 360 || d.body.split('\n').length > 6;
  const open = phase === 'ready' || phase === 'sending' || phase === 'failed';
  const asked = d.who ? (d.kind === 'request' ? `from ${d.who}` : `for ${d.who}`) : '';
  return (
    <article
      {...stylex.props(styles.card, !open && phase !== 'handed' && phase !== 'held' && styles.settled, !!alone && styles.bare)}
      aria-label={d.title}
    >
      <div {...stylex.props(styles.top)}>
        <span {...stylex.props(styles.kind)}>
          <Icon name={kindIcon} size={12} />
          {kindLabel}
        </span>
        {!alone && asked && (
          <>
            <Avatar name={d.who} src={face} size={18} />
            <span>{asked}</span>
          </>
        )}
        {!alone && d.at > 0 && <span>· {ago(d.at, now)}</span>}
      </div>
      {!alone && <h3 {...stylex.props(styles.title)}>{d.title}</h3>}
      {alone && (
        <>
          <p {...stylex.props(styles.why)}>{WHY[d.kind]}</p>
          <KeyValues
            items={[
              [
                'Who',
                d.who ? (
                  <span {...stylex.props(styles.who)}>
                    <Avatar name={d.who} src={face} size={22} />
                    {askedBy(d)}
                  </span>
                ) : (
                  display
                ),
              ],
              ['Where', `${display} on ${app.name}`],
              ['Waiting', d.at > 0 ? ago(d.at, now) : '—'],
            ]}
          />
        </>
      )}
      {d.body && (
        <>
          {alone && GOES_OUT.has(d.kind) && <span {...stylex.props(styles.label)}>Exactly as it goes out</span>}
          <div {...stylex.props(styles.body, long && !full && !alone && styles.clamp)}>
            <Markdown text={d.body} />
          </div>
          {long && !alone && (
            <span>
              <Button
                label={full ? 'Show less' : 'Show all'}
                variant="quiet"
                small
                onClick={() => {
                  setFull((f) => !f);
                }}
              />
            </span>
          )}
        </>
      )}
      {open && changing ? (
        <SubmitField placeholder={`What should ${display} change?`} button="Send" onSubmit={sendChange} />
      ) : open ? (
        <div {...stylex.props(styles.actions)}>
          <span {...stylex.props(styles.answer)}>
            <Button
              label={d.yes || 'Approve'}
              icon="check"
              variant="primary"
              busy={phase === 'sending' && said === true}
              disabled={phase === 'sending'}
              onClick={() => answer(true)}
            />
          </span>
          <span {...stylex.props(styles.answer)}>
            <Button
              label={d.no || 'Decline'}
              icon="x"
              busy={phase === 'sending' && said === false}
              disabled={phase === 'sending'}
              onClick={() => answer(false)}
            />
          </span>
          {alone && d.change && (
            <span {...stylex.props(styles.answer)}>
              <Button
                label="Change it…"
                icon="edit"
                variant="quiet"
                disabled={phase === 'sending'}
                onClick={() => {
                  setChanging(true);
                }}
              />
            </span>
          )}
          {(phase === 'failed' || (phase === 'ready' && d.result)) && (
            <span {...stylex.props(styles.status, styles.bad)} role="alert">
              {problem || d.result || `Not sent. It still waits here and in ${app.name}.`}
            </span>
          )}
        </div>
      ) : (
        <Outcome phase={phase} d={d} display={display} app={app.name} />
      )}
    </article>
  );
}

function Outcome({ phase, d, display, app }: { phase: Phase; d: Decision; display: string; app: string }) {
  if (phase === 'held')
    return (
      <output {...stylex.props(styles.status, styles.quiet)}>
        <Blink />
        Approved: {display} goes ahead in a few seconds unless you undo it.
      </output>
    );
  if (phase === 'handed')
    return (
      <output {...stylex.props(styles.status, styles.quiet)}>
        <Blink />
        {display} is on it…
      </output>
    );
  if (phase === 'done')
    return (
      <output {...stylex.props(styles.status, styles.ok)}>
        <Icon name="check" size={14} />
        {d.result || 'Done.'}
      </output>
    );
  return (
    <output {...stylex.props(styles.status, styles.quiet)}>
      <Icon name="history" size={14} />
      {d.result || `Already decided in ${app}.`}
    </output>
  );
}
