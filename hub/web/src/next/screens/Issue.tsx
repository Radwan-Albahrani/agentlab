import { useState } from 'react';
import { useParams } from 'react-router';
import { useDocketBoard, useDocketIssue } from '../../api/docket';
import { useIssueAct } from '../../api/next';
import { useNav } from '../../api/queries';
import type { DocketCard, DocketPriority } from '../../api/types';
import {
  historyLine,
  isRunning,
  orderStatuses,
  PRIORITIES,
  PRIORITY_LABEL,
  runLabel,
  stageTone,
  STEPS,
  stepOf,
} from '../../lib/docket';
import { ago, span } from '../../lib/format';
import { useNow } from '../../lib/useNow';
import {
  AgentMark,
  ChipMenu,
  DecisionCard,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  link,
  LiveCard,
  Mono,
  PersonMark,
  Row,
  Screen,
  SkeletonRows,
  Stack,
  Status,
  Text,
  say,
  sayError,
} from '../ds';

const ASK_TITLE = {
  plan: 'Approve the plan?',
  merge: 'Merge the pull request?',
  start: 'Start the work?',
  stop: 'Stop the run?',
  question: 'It asks you',
};

/** What the issue's run asks its agent's owner: decided here, as every decision is. */
function Ask({ c, board }: { c: DocketCard & { ask: NonNullable<DocketCard['ask']> }; board: string }) {
  const act = useIssueAct(board);
  const [state, setState] = useState<'waiting' | 'sending' | 'changing' | 'submitting' | 'failed' | 'other'>('waiting');
  const [error, setError] = useState('');
  const decide = (yes: boolean, text = '') => {
    setState(text ? 'submitting' : 'sending');
    act('decide', { issue: c.id, yes, text }).then(
      (r) => {
        setState('other');
        say(
          r.message || (yes ? 'Done' : 'Declined'),
          c.ask.kind === 'merge' && yes ? { undo: () => act('undo', { issue: c.id }) } : {},
        );
      },
      (e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setState('failed');
      },
    );
  };
  if (state === 'other') return null;
  const agent = c.assignee?.kind === 'agent' ? c.assignee.agent : c.assigneeName;
  return (
    <DecisionCard
      mark={<AgentMark name={agent} />}
      who={`${agent} · ${c.identifier}`}
      when={ago(c.ask.at / 1000)}
      title={ASK_TITLE[c.ask.kind]}
      out={c.ask.text}
      yes={c.ask.kind === 'merge' ? 'Merge' : c.ask.kind === 'question' ? 'Answer' : 'Approve'}
      no="Decline"
      canChange={c.ask.kind === 'plan' || c.ask.kind === 'question'}
      state={state}
      error={error}
      onSend={() => {
        decide(true);
      }}
      onDecline={() => {
        decide(false);
      }}
      onChange={() => {
        setState('changing');
      }}
      onCancelChange={() => {
        setState('waiting');
      }}
      onSubmitChange={(text) => {
        decide(c.ask.kind === 'question', text);
      }}
      onRetry={() => {
        setState('waiting');
      }}
    />
  );
}

export default function Issue() {
  const { ref = '' } = useParams();
  const whole = useDocketIssue(ref);
  const card = whole.data?.issue;
  const board = useDocketBoard(card?.board ?? '');
  const act = useIssueAct(board.data?.board.key ?? '');
  const hues = useNav().data?.colors;
  const now = useNow();
  const back = { label: 'Docket', to: '/next/docket' };
  if (whole.isError)
    return (
      <Screen title={ref.toUpperCase()} back={back}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't open this issue">
          {whole.error.message}
        </EmptyState>
      </Screen>
    );
  if (!card || !whole.data)
    return (
      <Screen title={ref.toUpperCase()} back={back}>
        <SkeletonRows count={6} />
      </Screen>
    );
  const d = board.data;
  // the board, when the viewer may change its issues
  const editable = d && d.board.role !== 'viewer' ? d : null;
  const canEdit = editable !== null;
  const status = d?.statuses.find((s) => s.id === card.status);
  const refOf = (ref: string) => d?.issues.find((c) => c.id === ref || c.identifier === ref)?.identifier ?? 'another issue';
  const edit = (values: Partial<DocketCard>, word: string) => {
    act('edit-issue', { issue: card.id, ...values }).then(
      () => say(word),
      (e: unknown) => sayError(e),
    );
  };
  const move = (to: string) => {
    const was = card.status;
    act('move-issue', { issue: card.id, status: to }).then(
      () =>
        say(`Moved to ${d?.statuses.find((s) => s.id === to)?.name ?? 'status'}`, {
          undo: () => act('move-issue', { issue: card.id, status: was }),
        }),
      (e: unknown) => sayError(e),
    );
  };
  const agent = card.assignee?.kind === 'agent' ? card.assignee.agent : '';
  const paragraphs = card.body.split(/\n{2,}/).filter((p) => p.trim());
  const comments = whole.data.comments.filter((x) => !x.deleted);

  return (
    <Screen
      title={card.title}
      back={back}
      status={
        <>
          <Mono>{card.identifier}</Mono>
          {status && <Status tone={card.closed ? 'ok' : 'idle'}>{status.name}</Status>}
          {card.stage && (
            <Status tone={stageTone(card)} live={isRunning(card)}>
              {runLabel(card)}
            </Status>
          )}
        </>
      }
    >
      {card.ask && card.waitsOn === 'you' && <Ask c={{ ...card, ask: card.ask }} board={d?.board.key ?? ''} />}
      {card.stage && isRunning(card) && (
        <LiveCard
          mark={<AgentMark name={agent || 'agent'} hues={hues} />}
          title={agent ? `${agent} is on it` : 'Running'}
          step={card.note || runLabel(card)}
          waiting={card.waitsOn === 'you'}
          elapsed={span(Math.max(0, now - card.entered / 1000))
            .split(' ')
            .slice(0, 2)
            .join(' ')}
          steps={STEPS}
          at={Math.min(stepOf(card), STEPS.length - 1)}
          to={`/next/docket/${card.identifier}`}
        />
      )}
      {paragraphs.length > 0 && (
        <Stack gap="tight" label="Description">
          {paragraphs.map((p, i) => (
            <Text key={i}>{p}</Text>
          ))}
        </Stack>
      )}
      <Group header="Details">
        <Row
          icon={<GlyphTile icon="board" />}
          title="Status"
          trailing={
            editable ? (
              <ChipMenu
                label="Status"
                value={card.status}
                options={orderStatuses(editable.statuses).map((s) => ({ value: s.id, label: s.name }))}
                onChange={move}
              />
            ) : undefined
          }
          value={canEdit ? undefined : status?.name}
        />
        <Row
          icon={<GlyphTile icon="alert" />}
          title="Priority"
          trailing={
            canEdit ? (
              <ChipMenu
                label="Priority"
                value={String(card.priority)}
                options={PRIORITIES.map((p) => ({ value: String(p), label: PRIORITY_LABEL[p] }))}
                onChange={(v) => {
                  edit({ priority: Number(v) as DocketPriority }, 'Priority changed');
                }}
              />
            ) : undefined
          }
          value={canEdit ? undefined : PRIORITY_LABEL[card.priority]}
        />
        <Row icon={<GlyphTile icon="person" />} title="Assignee" value={card.assigneeName || 'No one'} />
        {card.labels.length > 0 && <Row icon={<GlyphTile icon="hash" />} title="Labels" value={card.labels.join(', ')} />}
        {card.pr && (
          <Row
            icon={<GlyphTile icon="share" />}
            title={`Pull request #${card.pr.number}`}
            detail={card.pr.repo}
            chevron
            render={link(card.pr.url)}
          />
        )}
      </Group>
      {comments.length > 0 && (
        <Group header={`Comments · ${comments.length}`}>
          {comments.map((x) => (
            <Row
              key={x.id}
              icon={<PersonMark name={x.authorName} />}
              title={x.body}
              detail={`${x.authorName} · ${ago(x.created / 1000)}`}
              wrap
            />
          ))}
        </Group>
      )}
      {whole.data.history.length > 0 && (
        <Group header="History">
          {whole.data.history
            .flatMap((h) => {
              const line = historyLine(h, refOf, d?.me.name ?? '');
              return line ? [{ ...line, at: h.at }] : [];
            })
            .slice(-5)
            .reverse()
            .map((h, i) => (
              <Row key={i} icon={<GlyphTile icon={h.icon} />} title={h.text} detail={ago(h.at / 1000)} wrap />
            ))}
        </Group>
      )}
    </Screen>
  );
}
