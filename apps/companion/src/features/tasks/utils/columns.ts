import type { CardRow } from '@agentlab/platform/companion';

// A card's columns to write on its task's row (all but the row's id).
export function cardColumns(card: CardRow): Omit<CardRow, 'id'> {
  const { id: _id, ...columns } = card;
  return columns;
}
