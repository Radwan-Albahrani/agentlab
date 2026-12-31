import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useLocation } from 'react-router';
import { ApiError } from '@/shared/api/client';
import { errorText } from '@agentlab/core/text-rules';
import { useDocketUpload, type DocketAct } from '@/features/docket/api/docket';
import type {
  Board as DocketBoard,
  CommentView as DocketComment,
  Issue as DocketIssue,
  IssueCard as DocketCard,
  MentionRun as DocketMentionRun,
} from '@agentlab/core/docket';
import { historyLine, mentionsOf } from '@/features/docket/utils/docket';
import { isUploading } from '@/features/docket/utils/editing';
import { useFeedback } from '@/shared/hooks/feedback';
import { useShell } from '@/shared/hooks/shell';
import { foldRuns } from '@/shared/utils/fold';
import { ago, plural } from '@/shared/utils/format';
import type { Mentions } from '@/shared/utils/mentions';
import { randomUuid } from '@/shared/utils/uuid';
import {
  useWide,
  useNow,
  AgentMark,
  Button,
  FormatBar,
  Icon,
  PersonMark,
  PinnedComposer,
  RowMenu,
  say,
  SendButton,
  Thread,
  ThreadCard,
  ThreadComment,
  ThreadFold,
  ThreadFoot,
  ThreadGone,
  ThreadLine,
  ThreadReaction,
  ThreadReply,
  ThreadSlot,
  ThreadStatus,
  type RowAction,
} from '@agentlab/ui';
import { IssueSection } from '@/features/docket/components/IssuePage';
import { Editor, FORMAT_KEYS, type EditorHandle, type Upload } from '@/features/docket/components/Editor';
import { Markdown } from '@/shared/components/Markdown';

// An issue's history and comment threads, and the composer: on a phone one composer pinned at the foot takes new
// comments, replies and edits; a desktop writes them where they stand.

const ATTACH = { value: 'attach', label: 'Attach an image or a PDF', icon: 'photo' } as const;

/** A file put on the issue's board from one of its editors, and linked to the issue (on a board synced with Linear). */
export function useIssueUpload(d: DocketBoard, card: DocketCard): Upload {
  const up = useDocketUpload(d.board.key);
  return useCallback<Upload>((file, onProgress) => up(file, card.id, onProgress), [up, card.id]);
}

type Entry =
  | { at: number; kind: 'log'; key: string; icon: string; text: string }
  | {
      at: number;
      kind: 'thread';
      key: string;
      root: DocketComment;
      replies: DocketComment[];
      runs: DocketMentionRun[];
    };

/** The history and the comment threads in one timeline, oldest first (a thread at its first comment's time). A
 * companion asked in a thread shows there until its answer comes. */
function timeline(whole: DocketIssue, d: DocketBoard): Entry[] {
  const issue = (ref: string) =>
    d.issues.find((c) => c.id === ref || c.identifier === ref)?.identifier ?? 'another issue';
  const out: Entry[] = [];
  whole.history.forEach((e, i) => {
    const line = historyLine(e, issue, d.me.name);
    if (line) out.push({ at: e.at, kind: 'log', key: `log-${i}`, ...line });
  });
  const rootOf = new Map(whole.comments.map((c) => [c.id, c.parent || c.id]));
  for (const root of whole.comments.filter((c) => !c.parent))
    out.push({
      at: root.created,
      kind: 'thread',
      key: root.id,
      root,
      replies: whole.comments.filter((c) => c.parent === root.id).toSorted((a, b) => a.created - b.created),
      runs: whole.mentions.filter((r) => r.state !== 'answered' && rootOf.get(r.comment) === root.id),
    });
  return out.toSorted((a, b) => a.at - b.at);
}

/** A refused comment back in its field, before anything typed there since. */
const withFailed = (failed: string, typed = '') =>
  typed.trim() && typed !== failed ? `${failed}\n\n${typed}` : failed;

/** The field once `sent` went up after all. */
function withoutSent(sent: string, kept: string): string {
  if (kept === sent) return '';
  return kept.startsWith(`${sent}\n\n`) ? kept.slice(sent.length + 2) : kept;
}

/** Comments go up at once and come back with Docket's copy; a refused one is put back in the composer. When the refusal
 * is an @mentioned agent that can't read the board, its toast gives the agent access in one tap and sends the comment
 * again; `later` then clears the composer. */
function useComments(act: DocketAct, card: DocketCard, d: DocketBoard) {
  const issueRef = card.identifier;
  const send = async (body: string, parent = '', later?: () => void): Promise<boolean> => {
    const c: DocketComment = {
      id: randomUuid(),
      parent,
      body: body.trim(),
      author: { kind: 'person', email: d.me.email },
      authorName: d.me.name,
      created: Date.now(),
      edited: 0,
      deleted: false,
      reactions: [],
      mentions: [],
      linear: false,
      resolved: 0,
      resolvedBy: '',
    };
    try {
      const reply = await act(
        'comment',
        { issue: card.id, body: c.body, id: c.id, ...(parent ? { parent } : {}) },
        {
          issue: { ref: issueRef, shown: (i) => ({ ...i, comments: [...i.comments, c] }) },
          quiet: true,
          rethrow: true,
        },
      );
      if (reply?.message.startsWith('Asked')) say(reply.message);
      return !!reply;
    } catch (e) {
      const offer = e instanceof ApiError ? e.offer : undefined;
      const why = errorText(e);
      say(
        why,
        offer
          ? {
              bad: true,
              action: {
                label: `Give ${offer.name} access`,
                run: async () => {
                  const granted = await act(
                    'set-grant',
                    { board: offer.board, agent: offer.agent, level: offer.level },
                    { quiet: true },
                  );
                  if (granted && (await send(body, parent, later))) later?.();
                },
              },
            }
          : { bad: true },
      );
      return false;
    }
  };
  const patch = (id: string, change: (c: DocketComment) => DocketComment) => ({
    ref: issueRef,
    shown: (i: DocketIssue) => ({ ...i, comments: i.comments.map((c) => (c.id === id ? change(c) : c)) }),
  });
  /** The comment's new words; false when Docket kept the old ones. */
  const edit = async (c: DocketComment, body: string): Promise<boolean> => {
    if (body === c.body) return true;
    return !!(await act(
      'edit-comment',
      { comment: c.id, body },
      { quiet: true, issue: patch(c.id, (x) => ({ ...x, body, edited: Date.now() })) },
    ));
  };
  return { send, patch, edit };
}
type Comments = ReturnType<typeof useComments>;

/** What the phone's composer is writing besides a new comment. */
type Aside = { kind: 'reply'; root: DocketComment } | { kind: 'edit'; comment: DocketComment } | null;

const asideKey = (a: Aside) => (!a ? '' : a.kind === 'reply' ? `reply:${a.root.id}` : `edit:${a.comment.id}`);

const authorName = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'person' && c.author.email === d.me.email ? 'You' : c.authorName;
const face = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'agent' ? (
    <AgentMark name={c.authorName} size="face" />
  ) : (
    <PersonMark
      name={c.author.kind === 'person' && c.author.email === d.me.email ? d.me.name : c.authorName}
      size="face"
    />
  );

export function Activity({
  card,
  d,
  whole,
  act,
  subscribed,
  onSubscribe,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  act: DocketAct;
  subscribed: boolean;
  onSubscribe?: () => unknown;
}) {
  const comments = useComments(act, card, d);
  const upload = useIssueUpload(d, card);
  const now = useNow(60_000);
  const wide = useWide();
  const entries = useMemo(() => (whole ? timeline(whole, d) : []), [whole, d]);
  // comments are the focus: stretches of activity fold to their first and last until tapped open
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => foldRuns(entries, (e) => e.kind === 'log', unfolded), [entries, unfolded]);
  // what is typed, by what it is typed for: '' the new comment, which waits while a reply or an edit is written
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [aside, setAside] = useState<Aside>(null);
  const editor = useRef<EditorHandle>(null);
  const { pageFoot } = useShell();
  const [me] = useState(() => ({})); // this screen's claim on the foot
  useLayoutEffect(() => {
    if (wide) return;
    pageFoot(me, true);
    return () => {
      pageFoot(me, false);
    };
  }, [wide, pageFoot, me]);
  const key = asideKey(aside);
  const value = drafts[key] ?? (aside?.kind === 'edit' ? aside.comment.body : '');
  const write = (to: string, next: string) => {
    setDrafts((was) => ({ ...was, [to]: next }));
  };
  const forget = (to: string) => {
    setDrafts(({ [to]: _gone, ...rest }) => rest);
  };
  // the composer turns to `next` within the tap, and keeps or (`open`) raises the keyboard
  const turn = (next: Aside, open: boolean) => {
    const typing = !!document.activeElement?.closest('[data-pinned-composer]');
    flushSync(() => {
      setAside(next);
    });
    if (open || typing) editor.current?.focus();
  };
  const send = async () => {
    const [body, at, to] = [value, aside, key];
    if (!body.trim() || isUploading(body)) return;
    forget(to);
    if (at) turn(null, false);
    const sent =
      at?.kind === 'edit'
        ? await comments.edit(at.comment, body)
        : await comments.send(body, at?.root.id ?? '', () => {
            // sent after all: take it back out, and keep what was typed after it
            setDrafts((was) => {
              const after = withoutSent(body, was[to] ?? '');
              return Object.fromEntries(Object.entries({ ...was, [to]: after }).filter(([key]) => key !== to || after));
            });
            setAside((was) => (asideKey(was) === to ? null : was));
          });
    if (!sent) {
      setDrafts((was) => ({ ...was, [to]: withFailed(body, was[to]) }));
      setAside(at);
    }
  };
  const canSend = !!value.trim() && !isUploading(value);
  const marked = aside?.kind === 'reply' ? aside.root.id : aside ? aside.comment.parent || aside.comment.id : '';
  const phone = wide
    ? undefined
    : {
        reply: (root: DocketComment) => {
          turn({ kind: 'reply', root }, true);
        },
        edit: (comment: DocketComment) => {
          forget(`edit:${comment.id}`);
          turn({ kind: 'edit', comment }, true);
        },
      };
  const what = aside?.kind === 'edit' ? 'Edit the comment' : aside ? 'Reply' : 'Comment';
  return (
    <IssueSection
      title="Activity"
      action={
        onSubscribe && (
          <Button variant="plain" size="sm" onClick={() => void onSubscribe()}>
            {subscribed ? 'Unsubscribe' : 'Subscribe'}
          </Button>
        )
      }
    >
      {entries.length > 0 && (
        <Thread label="History and comments" cards>
          {shown.map((e) =>
            'fold' in e ? (
              <ThreadFold
                key={`fold-${e.key}`}
                label={`Show ${plural(e.hidden.length, 'activity item')}`}
                onOpen={() => {
                  setUnfolded((was) => new Set(was).add(e.key));
                }}
              />
            ) : e.kind === 'log' ? (
              <ThreadLine key={e.key} icon={e.icon} text={e.text} time={ago(e.at, now)} />
            ) : (
              <CommentThread
                key={e.key}
                d={d}
                card={card}
                entry={e}
                act={act}
                comments={comments}
                now={now}
                marked={marked === e.root.id}
                phone={phone}
              />
            ),
          )}
        </Thread>
      )}
      {wide ? (
        <Editor
          d={d}
          value={drafts[''] ?? ''}
          onChange={(v) => {
            write('', v);
          }}
          upload={upload}
          label="Comment"
          placeholder="Leave a comment…"
          hint="@ to mention someone"
          onSubmit={send}
          actions={
            <Button variant="filled" size="sm" disabled={!canSend} onClick={() => void send()}>
              Comment
            </Button>
          }
        />
      ) : (
        // a phone's composer waits on the foot of the page and rides the keyboard, its keys under it while written in
        <PinnedComposer
          label="Comment on the issue"
          note={
            aside
              ? {
                  text:
                    aside.kind === 'edit'
                      ? 'Editing your comment'
                      : `Replying to ${authorName(d, aside.root) === 'You' ? 'yourself' : aside.root.authorName}`,
                  onClose: () => {
                    if (aside.kind === 'edit') forget(key);
                    turn(null, false);
                  },
                }
              : undefined
          }
          reveal={
            aside ? (aside.kind === 'reply' ? `thread-${aside.root.id}` : `comment-${aside.comment.id}`) : undefined
          }
          trailing={<SendButton label={aside?.kind === 'edit' ? 'Save' : what} disabled={!canSend} onClick={send} />}
          tools={
            <FormatBar
              keys={[...FORMAT_KEYS, ATTACH]}
              onPress={(k) => {
                if (k === 'attach') editor.current?.attach();
                else editor.current?.format(k);
              }}
            />
          }
        >
          {/* one editor per thing written: an upload ends in the text it began in */}
          <Editor
            key={key}
            d={d}
            value={value}
            onChange={(v) => {
              write(key, v);
            }}
            upload={upload}
            label={what}
            placeholder={aside ? 'Reply…' : 'Leave a comment…'}
            size="line"
            plain
            handle={editor}
            onSubmit={send}
          />
        </PinnedComposer>
      )}
    </IssueSection>
  );
}

function CommentThread({
  d,
  card,
  entry,
  act,
  comments,
  now,
  marked,
  phone,
}: {
  d: DocketBoard;
  card: DocketCard;
  entry: Extract<Entry, { kind: 'thread' }>;
  act: DocketAct;
  comments: Comments;
  now: number;
  marked: boolean;
  phone: { reply: (root: DocketComment) => void; edit: (c: DocketComment) => void } | undefined;
}) {
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState('');
  const upload = useIssueUpload(d, card);
  const { root } = entry;
  const resolved = root.resolved > 0;
  // a resolved thread folds to one line, as in Linear; a tap opens it, as does a link to one of its comments
  const { hash } = useLocation();
  const linked = [root, ...entry.replies].some((c) => hash === `#comment-${c.id}`);
  const [opened, setOpened] = useState(linked);
  useEffect(() => {
    if (opened && linked) document.querySelector(`[id="${hash.slice(1)}"]`)?.scrollIntoView({ block: 'center' });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, as the link opens
  }, []);
  const send = async () => {
    const body = draft;
    if (!body.trim() || isUploading(body)) return;
    setDraft('');
    const sent = await comments.send(body, root.id, () => {
      setDraft((kept) => withoutSent(body, kept));
      setReplying(false);
    });
    if (!sent) setDraft((typed) => withFailed(body, typed));
    else setReplying(false);
  };
  const resolve = async (on: boolean) => {
    setOpened(false);
    await act(
      'resolve-thread',
      { comment: root.id, resolved: on },
      {
        quiet: true,
        issue: comments.patch(root.id, (x) => ({
          ...x,
          resolved: on ? Date.now() : 0,
          resolvedBy: on ? d.me.name : '',
        })),
      },
    );
  };
  const name = authorName(d, root);
  const anchor = `thread-${root.id}`;
  if (resolved && !opened) {
    const said = root.deleted ? 'This comment was deleted.' : (root.body.split('\n').find((l) => l.trim()) ?? '');
    const replies = entry.replies.length ? ` · ${plural(entry.replies.length, 'reply', 'replies')}` : '';
    return (
      <ThreadCard anchor={anchor}>
        <ThreadStatus
          gutter={<Icon name="check" size={14} />}
          label={`Resolved thread by ${name}`}
          action={
            <Button
              variant="plain"
              size="sm"
              aria-label="Show the thread"
              onClick={() => {
                setOpened(true);
              }}
            >
              Show
            </Button>
          }
        >
          {`${name} · Resolved${replies} · ${said}`}
        </ThreadStatus>
      </ThreadCard>
    );
  }
  const reply = () => {
    if (phone) phone.reply(root);
    else setReplying(true);
  };
  const shared = { d, card, act, comments, now, mentions: mentionsOf(d), onEditOnPhone: phone?.edit };
  const resolving: RowAction = resolved
    ? { label: 'Unresolve thread', icon: 'check', onSelect: () => void resolve(false) }
    : { label: 'Resolve thread', icon: 'check', onSelect: () => void resolve(true) };
  return (
    <ThreadCard anchor={anchor} marked={marked}>
      <OneComment c={root} {...shared} onReply={reply} resolving={resolving} />
      {entry.replies.map((r) => (
        <OneComment key={r.id} c={r} {...shared} onReply={reply} />
      ))}
      {entry.runs.map((r) => (
        <RunRow key={r.id} d={d} run={r} />
      ))}
      {resolved && (
        <ThreadStatus
          gutter={<Icon name="check" size={14} />}
          label="Resolved"
          wrap
          action={
            <>
              <Button
                variant="plain"
                size="sm"
                onClick={() => {
                  setOpened(false);
                }}
              >
                Fold
              </Button>
              <Button variant="plain" size="sm" onClick={() => void resolve(false)}>
                Unresolve
              </Button>
            </>
          }
        >
          {`Resolved${root.resolvedBy ? ` by ${root.resolvedBy === d.me.name ? 'you' : root.resolvedBy}` : ''}`}
        </ThreadStatus>
      )}
      {replying && !phone ? (
        <ThreadSlot>
          <Editor
            d={d}
            value={draft}
            onChange={setDraft}
            upload={upload}
            label="Reply"
            placeholder="Reply…"
            focusOnMount
            onSubmit={send}
            onCancel={() => {
              setReplying(false);
            }}
            actions={
              <>
                <Button
                  variant="plain"
                  size="sm"
                  onClick={() => {
                    setReplying(false);
                  }}
                >
                  Cancel
                </Button>
                <Button
                  variant="tinted"
                  size="sm"
                  disabled={!draft.trim() || isUploading(draft)}
                  onClick={() => void send()}
                >
                  Reply
                </Button>
              </>
            }
          />
        </ThreadSlot>
      ) : (
        <ThreadReply face={<PersonMark name={d.me.name} size="face" />} onPress={reply} />
      )}
    </ThreadCard>
  );
}

/** A companion (or an agent) asked by an @mention: thinking while it runs, then why it could not answer. */
function RunRow({ d, run }: { d: DocketBoard; run: DocketMentionRun }) {
  const live = run.state === 'queued' || run.state === 'started';
  const name =
    (run.companion ? d.companions.find((c) => c.agent === run.agent && c.handle === run.companion)?.name : '') ||
    run.companion ||
    run.agent;
  return (
    <ThreadStatus gutter={<AgentMark name={name} size="face" />} label={name} wrap={!live}>
      {live
        ? `${name} is ${run.state === 'queued' ? 'about to answer' : 'thinking'}…`
        : `${name} could not answer${run.reason ? `: ${run.reason}` : '.'}`}
    </ThreadStatus>
  );
}

/** The viewer's reaction `emoji` added, or taken back when it was there. */
function toggled(list: DocketComment['reactions'], emoji: string, me: string): DocketComment['reactions'] {
  const at = list.find((r) => r.emoji === emoji);
  if (!at) return [...list, { emoji, people: [me], mine: true }];
  const people = at.mine ? at.people.filter((_, i) => i !== at.people.indexOf(me)) : [...at.people, me];
  return people.length
    ? list.map((r) => (r.emoji === emoji ? { ...r, people, mine: !at.mine } : r))
    : list.filter((r) => r.emoji !== emoji);
}

function OneComment({
  d,
  card,
  c,
  act,
  comments,
  now,
  mentions,
  onReply,
  onEditOnPhone,
  resolving,
}: {
  d: DocketBoard;
  card: DocketCard;
  c: DocketComment;
  act: DocketAct;
  comments: Comments;
  now: number;
  mentions: Mentions;
  onReply: () => void;
  onEditOnPhone: ((c: DocketComment) => void) | undefined;
  /** A thread's first comment resolves it. */
  resolving?: RowAction;
}) {
  const { confirm } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(c.body);
  const upload = useIssueUpload(d, card);
  const a = c.author;
  const mine = a.kind === 'person' && a.email === d.me.email;
  const name = authorName(d, c);
  const react = (emoji: string) =>
    act(
      'react',
      { comment: c.id, emoji },
      {
        quiet: true,
        issue: comments.patch(c.id, (x) => ({ ...x, reactions: toggled(x.reactions, emoji, d.me.name) })),
      },
    );
  const save = async () => {
    if (!value.trim() || (await comments.edit(c, value))) setEditing(false);
  };
  const remove = async () => {
    const asked = c.linear ? 'Delete your comment? It is deleted in Linear too.' : 'Delete your comment?';
    if (!(await confirm(asked, { action: 'Delete', danger: true }))) return;
    await act('delete-comment', { comment: c.id }, { issue: comments.patch(c.id, (x) => ({ ...x, deleted: true })) });
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(c.body);
      say('Copied the comment');
    } catch {
      say('The browser kept the clipboard closed', { bad: true });
    }
  };
  // an answer from one of the viewer's own agents or companions goes to Linear only when its owner shares it
  const shareable = a.kind === 'agent' && d.me.agents.includes(a.agent) && !c.linear && !!card.linear.key;
  const actions: RowAction[] = [
    ...(c.deleted && !resolving ? [] : [{ label: 'Reply', icon: 'chat', onSelect: onReply }]),
    ...(c.deleted ? [] : [{ label: 'Copy text', icon: 'copy', onSelect: () => void copy() }]),
    ...(resolving ? [resolving] : []),
    ...(shareable && !c.deleted
      ? [{ label: 'Share to Linear', icon: 'send', onSelect: () => void act('share-comment', { comment: c.id }) }]
      : []),
    ...(mine && !c.deleted
      ? [
          {
            label: 'Edit',
            icon: 'edit',
            onSelect: () => {
              if (onEditOnPhone) onEditOnPhone(c);
              else {
                setValue(c.body);
                setEditing(true);
              }
            },
          },
          { label: 'Delete', icon: 'trash', danger: true, onSelect: () => void remove() },
        ]
      : []),
  ];
  const notes = c.deleted
    ? []
    : [
        ...(card.linear.key && !c.linear && a.kind !== 'linear' ? ['Only in Docket'] : []),
        ...(c.edited > 0 ? ['Edited'] : []),
      ];
  return (
    <ThreadComment
      anchor={`comment-${c.id}`}
      label={`Comment by ${name}`}
      face={face(d, c)}
      name={name}
      tag={a.kind === 'agent' && a.companion ? 'Companion' : a.kind === 'linear' ? 'Linear' : undefined}
      time={ago(c.created, now)}
      menu={
        actions.length
          ? {
              label: `More for the comment by ${name}`,
              notes,
              reactions: c.deleted ? [] : d.reactions,
              onReact: (emoji) => void react(emoji),
              actions,
            }
          : undefined
      }
    >
      {c.deleted ? (
        <ThreadGone>This comment was deleted.</ThreadGone>
      ) : editing && !onEditOnPhone ? (
        <Editor
          d={d}
          value={value}
          onChange={setValue}
          upload={upload}
          label="Edit the comment"
          focusOnMount
          onSubmit={save}
          onCancel={() => {
            setEditing(false);
          }}
          actions={
            <>
              <Button
                variant="plain"
                size="sm"
                onClick={() => {
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
              <Button variant="tinted" size="sm" onClick={() => void save()}>
                Save
              </Button>
            </>
          }
        />
      ) : (
        <Markdown text={c.body} board={d.board.id} mentions={mentions} compact />
      )}
      {!c.deleted && c.reactions.length > 0 && (
        <ThreadFoot>
          {c.reactions.map((r) => (
            <ThreadReaction
              key={r.emoji}
              emoji={r.emoji}
              people={r.people}
              mine={r.mine}
              onPress={() => void react(r.emoji)}
            />
          ))}
          <RowMenu
            label="Add a reaction"
            icon="smile"
            actions={d.reactions.map((emoji) => ({ label: emoji, onSelect: () => void react(emoji) }))}
          />
        </ThreadFoot>
      )}
    </ThreadComment>
  );
}
