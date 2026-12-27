// What the agent's owner does with a run: Start, Resume, Stop, an answer to what it asks and Undo of a merge. Each is a
// request to the agent; nothing here writes what the agent reports. On their own agents' board their agents may stop,
// resume and answer too, within what `may` and `ownersHold` leave them.
import { RESUME_WORDS, stuckQueued, UNDO_MS, type Ask, type Resumable } from '@agentlab/core/docket-model';
import { oneLine } from '@agentlab/core/text-rules';
import { inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { isRunning, resumeOf } from '@/core/utils/docket-runs.ts';
import {
  BoardsAccessService,
  BoardsService,
  ownAgentsBoard,
  whoKey,
  type AgentWho,
  type BoardRow,
  type PersonWho,
  type Who,
} from '@/features/boards/index.ts';
import { identifier, issues as issueTable, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { RunsApprovalService } from './approval.service.ts';
import { RunsBlockersService } from './blockers.service.ts';
import { RunsCardService } from './card.service.ts';
import { RunsCurrentService } from './current.service.ts';
import { RunForbidden, RunRefused, type CardFailure } from './errors.ts';
import { RunsRequestsService } from './requests.service.ts';
import { unapprovedBy } from './utils/approval.ts';
import { ownersHold } from './utils/holds.ts';
import { causeOf } from './utils/requests.ts';
import type { RunRow } from './utils/rows.ts';
import type { Tier } from '@agentlab/core/models';
import { RunsViewService } from './view.service.ts';

export interface ResumeRow {
  issue: string;
  board: string;
  title: string;
  stage: 'failed' | 'stopped';
  kind: Exclude<Resumable, ''>;
  agent: string;
  at: number;
}

type Told = Effect.Effect<string, CardFailure | RunForbidden>;

export class RunsAskService extends Context.Service<
  RunsAskService,
  {
    // the agent owner's Start: now, whatever the board's start setting says
    readonly start: (who: PersonWho, issue: IssueRow, board: BoardRow) => Told;
    // Resume: the run goes on in its own row, back to the chat and plan it left; an agent's also tries a stuck queued one
    readonly resume: (who: Who, issue: IssueRow, board: BoardRow) => Told;
    // the agent owner leaves a failed or stopped run as it is: Needs you stops listing it, and Resume goes
    readonly dismissResume: (who: PersonWho, issue: IssueRow) => Effect.Effect<string, RunRefused | RunForbidden>;
    // the issues of these agents whose run can be resumed, for their owner's Needs you
    readonly resumesOf: (agents: string[]) => Effect.Effect<ResumeRow[]>;
    readonly stop: (who: Who, issue: IssueRow) => Told;
    // an answer to what the issue waits on: a start, or its run's ask (an agent: a question or a quiet chat only)
    readonly decide: (
      who: Who,
      issue: IssueRow,
      board: BoardRow,
      yes: boolean,
      text: string,
      strongest?: boolean,
      build?: Tier,
    ) => Told;
    readonly undo: (who: PersonWho, issue: IssueRow) => Effect.Effect<string, RunRefused | RunForbidden>;
    // the merge-ok job: the Undo window passed, so the yes goes to the agent
    readonly mergeOkRan: (runId: string, by: string) => Effect.Effect<void>;
  }
>()('agentlab/runs/RunsAskService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const current = yield* RunsCurrentService;
    const blockers = yield* RunsBlockersService;
    const approval = yield* RunsApprovalService;
    const card = yield* RunsCardService;
    const requests = yield* RunsRequestsService;

    const mustOwn = (who: PersonWho, agent: string) =>
      Effect.gen(function* mustOwn() {
        const owner = yield* access.ownerOf(agent);
        if (owner !== who.email) {
          return yield* new RunForbidden({ message: `Only ${owner ?? 'its owner'} decides for ${agent}.` });
        }
      });

    // Who may act on a run of `agent`: its owner, or one of their agents when the issue is on their agents' board.
    const may = (who: Who, agent: string, issue: IssueRow) =>
      Effect.gen(function* may() {
        if (who.kind === 'person') return yield* mustOwn(who, agent);
        const board = yield* access.boardOf(issue);
        if (!ownAgentsBoard(who, board) || (yield* access.ownerOf(agent)) !== who.owner) {
          return yield* new RunForbidden({ message: 'Its owner does that, in the hub.' });
        }
      });

    // An agent goes on with a run only where nothing waits on its owner: no Start is theirs, the text is as they OK'd it
    // and there is room.
    const mayGoOn = (who: AgentWho, issue: IssueRow, board: BoardRow, run: RunRow) =>
      Effect.gen(function* mayGoOn() {
        const refuse = (message: string) => new RunRefused({ message });
        const hold = ownersHold(issue, run);
        if (hold) return yield* refuse(hold);
        if (board.pipeline.start === 'ask') return yield* refuse('This board starts runs on your owner’s Start.');
        if (unapprovedBy(issue, who.owner)) {
          return yield* refuse('Its text is not what your owner OK’d: they resume it.');
        }
        // a stuck queued run holds its slot already
        if (!stuckQueued(run, now()) && (yield* card.full(run.agent, board))) {
          return yield* refuse('Its agent runs as many at once as this board allows: try when one ends.');
        }
      });

    // the answers an agent gives: a run's question (never for another's words) and a quiet chat, never its own run's
    const agentAnswers = (who: AgentWho, run: RunRow, kind: Ask) =>
      Effect.gen(function* agentAnswers() {
        const refuse = (message: string) => new RunRefused({ message });
        if (kind === 'merge') return yield* refuse('A merge is your owner’s to OK.');
        if (kind === 'plan') return yield* refuse('A plan is your owner’s to approve.');
        const hold = ownersHold({ start: null }, run);
        if (hold) return yield* refuse(hold);
        if (kind !== 'question' && kind !== 'stalled') return yield* refuse('Your owner answers that.');
        if (who.run === run.id) return yield* refuse('A run does not answer itself: your owner does.');
        if (kind === 'question' && who.companion) {
          return yield* refuse('A companion does not answer a run’s question: your own chats or your owner do.');
        }
      });

    // the agent's owner's answer on its way to the agent: a request, shown over the ask until a report shows it taken
    const sendDecide = (run: RunRow, ask: Ask, yes: boolean, by: string, text = '', strongest = false, build?: Tier) =>
      Effect.gen(function* sendDecide() {
        const stored = views.reported(run.id);
        const request = views.ask({
          run: run.id,
          kind: 'decide',
          cause: causeOf(by),
          by,
          payload: { ask, yes, askText: stored?.ask?.text ?? '', ...(text ? { text } : {}) },
        });
        yield* Effect.orDie(
          jobs.dispatch({
            call: 'decide',
            request: request.id,
            agent: run.agent,
            issue: run.issue,
            input: {
              runId: run.id,
              ask,
              yes,
              by,
              ...(text ? { text } : {}),
              ...(strongest ? { strongest } : {}),
              ...(build ? { build } : {}),
            },
          }),
        );
      });

    const pipelineOn = (board: BoardRow) =>
      board.pipeline.on ? Effect.void : Effect.fail(new RunRefused({ message: 'The pipeline is off on this board.' }));

    return {
      start: (who, issue, board) =>
        Effect.gen(function* start() {
          if (issue.assignee?.kind !== 'agent')
            return yield* new RunRefused({ message: 'Assign it to an agent first.' });
          yield* mustOwn(who, issue.assignee.agent);
          yield* pipelineOn(board);
          const run = yield* current.runOf(issue);
          const by = `person:${who.email}`;
          if (run && stuckQueued(run, now())) {
            yield* card.restartQueued(issue, board, run, by);
            return 'Tried again: its agent looks at it now.';
          }
          yield* card.startRun(issue, board, by);
          yield* approval.approve(issue, who.email);
          return 'Started: it plans first.';
        }),
      resume: (who, issue, board) =>
        Effect.gen(function* resume() {
          const run = yield* current.runOf(issue);
          const to = resumeOf(run);
          const stuck = who.kind === 'agent' && run !== undefined && stuckQueued(run, now());
          if (!run || (!to && !stuck)) {
            const instead = who.kind === 'agent' ? 'use start_work' : 'Start it';
            return yield* new RunRefused({ message: `Nothing to resume here: ${instead} instead.` });
          }
          yield* may(who, run.agent, issue);
          yield* pipelineOn(board);
          if (who.kind === 'agent') yield* mayGoOn(who, issue, board, run);
          if (stuck || !to) {
            yield* card.restartQueued(issue, board, run, whoKey(who));
            return 'Tried again: its agent looks at it now.';
          }
          yield* card.startRun(issue, board, whoKey(who), run);
          if (who.kind === 'person') yield* approval.approve(issue, who.email);
          return `Resumed: ${RESUME_WORDS[to]}, in the chat that holds its plan.`;
        }),
      dismissResume: (who, issue) =>
        Effect.gen(function* dismissResume() {
          const run = yield* current.runOf(issue);
          if (!run || !resumeOf(run)) return yield* new RunRefused({ message: 'Nothing to dismiss here.' });
          yield* mustOwn(who, run.agent);
          views.save(run.id, { dismissed: true });
          yield* issues.log(issue.id, 'decided', `person:${who.email}`, '', '', 'resume: dismissed');
          return 'Dismissed: it stays as it is.';
        }),
      resumesOf: (agents) =>
        Effect.gen(function* resumesOf() {
          const out: ResumeRow[] = [];
          const over = views.ofAgents(agents, ['failed', 'stopped']);
          const rows = yield* issues.where(
            inArray(
              issueTable.id,
              over.map((r) => r.issue),
            ),
          );
          const issueOf = new Map(rows.map((i) => [i.id, i]));
          const latest = yield* current.runsOf(rows);
          for (const run of over) {
            const kind = resumeOf(run);
            const issue = issueOf.get(run.issue);
            if (!kind || !issue || latest.get(issue.id)?.id !== run.id || issue.archived) continue;
            if (yield* blockers.closed(issue)) continue;
            const board = yield* boards.byId(issue.board);
            if (!board) continue;
            const about = { issue: identifier(board, issue), board: board.key, title: issue.title };
            out.push({ ...about, stage: run.stage as 'failed' | 'stopped', kind, agent: run.agent, at: run.updated });
          }
          return out;
        }),
      stop: (who, issue) =>
        Effect.gen(function* stop() {
          const run = yield* current.runOf(issue);
          if (!isRunning(run)) return yield* new RunRefused({ message: 'It is not running.' });
          yield* may(who, run.agent, issue);
          const hold = who.kind === 'agent' ? ownersHold(issue, run) : '';
          if (hold) return yield* new RunRefused({ message: hold });
          const why = who.kind === 'agent' ? 'stopped by its agent' : 'stopped by its owner';
          yield* card.stopRun(issue, whoKey(who), why);
          return 'Stopping its T3 chat. Its worktree is kept.';
        }),
      decide: (who, issue, board, yes, text, strongest, build) =>
        Effect.gen(function* decide() {
          const words = oneLine(text);
          const by = whoKey(who);
          if (who.kind === 'agent' && issue.start?.state === 'ask') {
            return yield* new RunRefused({ message: ownersHold(issue, undefined) });
          }
          if (who.kind === 'person' && issue.start?.state === 'ask' && issue.assignee?.kind === 'agent') {
            yield* mustOwn(who, issue.assignee.agent);
            yield* issues.log(issue.id, 'decided', by, '', '', `start: ${yes ? 'yes' : 'no'}`);
            if (yes) {
              yield* card.startRun(issue, board, by);
              yield* approval.approve(issue, who.email);
              return 'Started: it plans first.';
            }
            yield* issues.save(issue.id, { start: null });
            const backlog = yield* boards.roleStatus(board.id, 'backlog');
            const at = now();
            views.moveIssue(issue.id, { status: backlog.id, entered: at, updated: at });
            yield* issues.log(issue.id, 'moved', by, '', backlog.name, 'not started', { cause: 'run' });
            yield* issues.pushLinear(board, issue); // else Linear keeps Ready
            return `Moved to ${backlog.name}.`;
          }
          const run = yield* current.runOf(issue);
          if (!isRunning(run) || !run.ask) return yield* new RunRefused({ message: 'Nothing waits on you here.' });
          yield* may(who, run.agent, issue);
          const kind = run.ask.kind;
          if (who.kind === 'agent') yield* agentAnswers(who, run, kind);
          yield* issues.log(
            issue.id,
            'decided',
            by,
            '',
            '',
            `${kind}: ${yes ? 'yes' : 'no'}${words ? `: ${words}` : ''}`,
          );
          if (kind === 'merge') {
            if (!yes) {
              yield* sendDecide(run, 'merge', false, by);
              return 'Left open: merge it on GitHub when you want; Docket follows.';
            }
            views.save(run.id, { mergeAt: now() + UNDO_MS, updated: now() });
            yield* Effect.orDie(jobs.mergeOk(run.id, by, UNDO_MS));
            return `Merging in ${UNDO_MS / 1000} s.`;
          }
          if (kind === 'question') {
            if (!words) return yield* new RunRefused({ message: 'Write your answer first.' });
            yield* sendDecide(run, 'question', true, by, words);
            return 'Sent to the agent.';
          }
          if (kind === 'stop') {
            const asked = yield* requests.waitingStop(run.id);
            if (asked) {
              views.move(asked.id, { type: 'refused', why: yes ? 'its owner OK’d it' : 'its owner kept it' });
            }
            if (yes) yield* card.stopRun(issue, by, 'stopped on its owner’s word', 'unassigned');
            return yes ? 'Stopping its T3 chat.' : 'It finishes this run.';
          }
          // its chat went quiet: yes nudges it (the agent sends a "continue"), no stops the run here at once, freeing its slot
          if (kind === 'stalled') {
            if (yes) {
              yield* sendDecide(run, 'stalled', true, by);
              return 'Nudged: it carries on.';
            }
            yield* card.stopRun(issue, by, 'stopped: its chat went quiet');
            return 'Stopping its T3 chat. Its worktree is kept.';
          }
          const strong = kind === 'plan' && words !== '' && strongest === true;
          const approved = kind === 'plan' && yes && words === '';
          yield* sendDecide(run, kind, yes, by, words, strong, approved ? build : undefined);
          if (kind === 'plan') {
            return words ? 'Sent: it plans again.' : yes ? 'Approved: it starts the work.' : 'Declined: the run stops.';
          }
          return yes ? 'Yes, sent.' : 'No, sent.';
        }),
      undo: (who, issue) =>
        Effect.gen(function* undo() {
          const run = yield* current.runOf(issue);
          if (!isRunning(run) || !run.mergeAt) return yield* new RunRefused({ message: 'Nothing to undo.' });
          yield* mustOwn(who, run.agent);
          if (run.mergeAt <= now() || !(yield* Effect.orDie(jobs.undoMerge(run.id)))) {
            return yield* new RunRefused({ message: 'Too late to undo: it is merging.' });
          }
          views.save(run.id, { mergeAt: 0, updated: now() });
          yield* issues.log(issue.id, 'decided', `person:${who.email}`, '', '', 'merge: undone');
          return 'Undone: nothing was merged.';
        }),
      mergeOkRan: (runId, by) =>
        Effect.gen(function* mergeOkRan() {
          const run = views.run(runId);
          if (run?.stage !== 'merge_ok' || !run.mergeAt) return; // undone, stopped, or merged meanwhile
          views.save(run.id, { mergeAt: 0, updated: now() });
          yield* sendDecide(run, 'merge', true, by);
        }),
    } satisfies RunsAskService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsViewService.layer,
        RunsCurrentService.layer,
        RunsBlockersService.layer,
        RunsApprovalService.layer,
        RunsCardService.layer,
        RunsRequestsService.layer,
      ),
    ),
  );
}
