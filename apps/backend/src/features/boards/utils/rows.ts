// A board as the service works with it, read from and written to its columns and child tables: the only place that
// knows how a board's pipeline and Linear settings are stored.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Writer } from '@/core/database.ts';
import { newId } from '@/core/utils/ids.ts';
import { boardPipeline, boards, labels, type LinearSettings, type PipelineSettings } from '@/features/boards/schema.ts';
import type { BoardColumns, BoardRow } from '@/features/boards/types.ts';
import { saveSettings, settingsOfBoards } from './linear.ts';

export const DEFAULT_PIPELINE: PipelineSettings = {
  on: true,
  start: 'auto',
  plans: 'risky',
  merge: 'ask',
  rounds: 3,
  wip: 3,
  repo: '',
  agent: '',
  autoPickup: false,
};

function boardOf(
  row: { board: BoardColumns; pipeline: typeof boardPipeline.$inferSelect | null },
  linear: LinearSettings,
): BoardRow {
  const p = row.pipeline;
  const pipeline = p
    ? {
        on: p.on,
        start: p.start,
        plans: p.plans,
        merge: p.merge,
        rounds: p.rounds,
        wip: p.wip,
        repo: p.repo,
        agent: p.agent,
        autoPickup: p.autoPickup,
      }
    : DEFAULT_PIPELINE;
  return { ...row.board, pipeline, linear };
}

export function boardsWhere(db: Writer, where?: SQL): BoardRow[] {
  const rows = db
    .select({ board: boards, pipeline: boardPipeline })
    .from(boards)
    .leftJoin(boardPipeline, eq(boardPipeline.board, boards.id))
    .where(where)
    .all();
  const linear = settingsOfBoards(
    db,
    rows.map((r) => r.board.id),
  );
  return rows.map((r) => boardOf(r, linear.get(r.board.id) as LinearSettings));
}

export function savePipeline(db: Writer, board: string, pipeline: PipelineSettings): void {
  const values = { ...pipeline, agent: pipeline.agent ?? '', autoPickup: pipeline.autoPickup ?? false };
  db.insert(boardPipeline)
    .values({ board, ...values })
    .onConflictDoUpdate({ target: boardPipeline.board, set: values })
    .run();
}

export function insertBoard(db: Writer, row: BoardRow): void {
  const { pipeline, linear, ...columns } = row;
  db.insert(boards).values(columns).run();
  savePipeline(db, row.id, pipeline);
  saveSettings(db, row.id, linear);
}

export const NEW_LABEL_COLOR = '#bec2c8'; // Linear's light grey, for a name an issue brings that its board lacked

// The board's labels of these names (any case), each made when the board lacks it.
export function labelIds(db: Writer, board: string, names: string[]): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const known = db
      .select({ id: labels.id })
      .from(labels)
      .where(and(eq(labels.board, board), sql`lower(${labels.name}) = lower(${name})`))
      .get();
    const id = known?.id ?? newId();
    if (!known) db.insert(labels).values({ id, board, name, color: NEW_LABEL_COLOR }).run();
    ids.push(id);
  }
  return ids;
}
