import { useState } from 'react';
import { useDocketBoard, useDocketBoards } from '../../api/docket';
import { useIssueAct } from '../../api/next';
import type { DocketBoard, DocketCard } from '../../api/types';
import { isClosedType, isRunning, orderStatuses, priorityRank, runLabel, stageTone, WAITS_LABEL } from '../../lib/docket';
import { plural } from '../../lib/format';
import {
  Button,
  ChipGroup,
  ChipMenu,
  EmptyState,
  Group,
  Icon,
  Inline,
  Mono,
  page,
  Row,
  Screen,
  SkeletonRows,
  Status,
  Tile,
  say,
  sayError,
} from '../ds';
import { useShell } from '../shell/context';

type Show = 'open' | 'mine' | 'running' | 'you';

const SHOWS: Record<Show, { label: string; keep: (c: DocketCard) => boolean }> = {
  open: { label: 'Open', keep: (c) => !c.closed },
  mine: { label: 'Mine', keep: (c) => !c.closed && c.mine },
  running: { label: 'Running', keep: (c) => isRunning(c) },
  you: { label: 'Needs you', keep: (c) => c.waitsOn === 'you' },
};

function IssueRow({ c, d }: { c: DocketCard; d: DocketBoard }) {
  const act = useIssueAct(d.board.key);
  const done = d.statuses.find((s) => s.type === 'completed');
  const moveTo = (to: string, word: string, back?: string) => {
    act('move-issue', { issue: c.id, status: to }, (x) => ({
      ...x,
      issues: x.issues.map((i) => (i.id === c.id ? { ...i, status: to, closed: to === done?.id } : i)),
    })).then(
      () =>
        say(
          word,
          back
            ? {
                undo: () => {
                  moveTo(back, 'Moved back');
                },
              }
            : {},
        ),
      (e: unknown) => sayError(e),
    );
  };
  const run = c.stage ? runLabel(c) : '';
  const waits = c.waitsOn ? WAITS_LABEL[c.waitsOn] : '';
  return (
    <Row
      icon={
        <Tile tone={c.closed ? 'ok' : c.waitsOn === 'you' ? 'warn' : isRunning(c) ? 'accent' : 'neutral'}>
          <Icon name={c.closed ? 'check' : c.waitsOn === 'you' ? 'person' : isRunning(c) ? 'bolt' : 'board'} />
        </Tile>
      }
      title={c.title}
      detail={
        <>
          <Mono>{c.identifier}</Mono>
          {/* where the run stands rides the detail line, so the title keeps the row's width */}
          {(waits || run) && (
            <>
              {' · '}
              <Status tone={stageTone(c)} live={isRunning(c) && c.waitsOn !== 'you'} toned={c.waitsOn === 'you'}>
                {waits || run}
              </Status>
            </>
          )}
          {[c.assigneeName, c.comments ? plural(c.comments, 'comment') : ''].filter(Boolean).map((x) => ` · ${x}`)}
        </>
      }
      chevron
      render={page(`/next/docket/${c.identifier}`)}
      swipe={
        done && !c.closed && d.board.role !== 'viewer'
          ? {
              leading: [
                {
                  label: 'Done',
                  icon: <Icon name="check" />,
                  tone: 'ok',
                  onAction: () => {
                    moveTo(done.id, `${c.identifier} done`, c.status);
                  },
                },
              ],
            }
          : undefined
      }
    />
  );
}

export default function Docket() {
  const boards = useDocketBoards();
  const { newIssue } = useShell();
  const list = boards.data?.boards ?? [];
  const [picked, setPicked] = useState('');
  // the first board you work on, not one you only watch
  const key = picked || (list.find((b) => b.role !== 'viewer') ?? list[0])?.key || '';
  const board = useDocketBoard(key);
  const [show, setShow] = useState<Show>('open');
  const d = board.data;
  const cards = (d?.issues ?? []).filter((c) => !c.archived);
  const shown = cards.filter(SHOWS[show].keep);
  const statuses = d ? orderStatuses(d.statuses).filter((s) => show !== 'open' || !isClosedType(s.type)) : [];
  const waiting = cards.filter(SHOWS.you.keep).length;

  return (
    <Screen
      title="Docket"
      status={
        d && (
          <>
            <span>{`${d.board.name} · ${plural(cards.filter((c) => !c.closed).length, 'open issue')}`}</span>
            {waiting > 0 && (
              <Status tone="warn" toned>
                {`${waiting} need you`}
              </Status>
            )}
          </>
        )
      }
    >
      {list.length > 0 && (
        <Inline gap="sm" wrap>
          {list.length > 1 && (
            <ChipMenu
              label="Board"
              icon="board"
              value={key}
              options={list.map((b) => ({ value: b.key, label: b.name }))}
              onChange={setPicked}
            />
          )}
          <ChipGroup
            aria-label="Show"
            value={[show]}
            onValueChange={(v) => {
              const next = v[0] as Show | undefined;
              if (next) setShow(next);
            }}
            options={(Object.keys(SHOWS) as Show[]).map((s) => ({
              value: s,
              label: SHOWS[s].label,
              count: cards.filter(SHOWS[s].keep).length,
            }))}
          />
        </Inline>
      )}
      {boards.isPending || (key && board.isPending) ? (
        <SkeletonRows count={6} />
      ) : list.length === 0 ? (
        <EmptyState
          icon={<Icon name="board" />}
          title="No boards yet"
          action={
            <Button
              variant="tinted"
              onClick={() => {
                newIssue();
              }}
            >
              New issue
            </Button>
          }
        >
          A board holds your issues; your agents pick up the Ready ones.
        </EmptyState>
      ) : !d ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't open this board">
          {board.error?.message}
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState
          icon={<Icon name={show === 'you' ? 'check' : 'board'} />}
          tone={show === 'you' ? 'ok' : 'idle'}
          title={show === 'you' ? 'Nothing needs you' : `No ${SHOWS[show].label.toLowerCase()} issues`}
        >
          {d.board.role === 'viewer' ? 'You can read this board, not add to it.' : 'New issues show up here as they are made.'}
        </EmptyState>
      ) : (
        statuses.map((s) => {
          const here = shown
            .filter((c) => c.status === s.id)
            .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.position - b.position);
          return (
            here.length > 0 && (
              <Group key={s.id} header={`${s.name} · ${here.length}`}>
                {here.map((c) => (
                  <IssueRow key={c.id} c={c} d={d} />
                ))}
              </Group>
            )
          );
        })
      )}
    </Screen>
  );
}
