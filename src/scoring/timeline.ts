import type { StageId } from '../stages.js';

/** A backlog item with its full stage history, as loaded from the DB. */
export interface ItemHistory {
  itemId: string;
  memberId: string;
  faction: string | null;
  removedAt: Date | null;
  /** stage_events for this item, any order. */
  events: readonly { toStage: StageId; modelCount: number; seenAt: Date }[];
}

export interface ItemSnapshot {
  stage: StageId;
  modelCount: number;
}

/**
 * The item's stage and count at time `at`, or null if it was not in the
 * backlog then (not seen yet, or removed by then).
 */
export function itemAt(item: ItemHistory, at: Date): ItemSnapshot | null {
  if (item.removedAt && item.removedAt <= at) return null;
  let best: ItemHistory['events'][number] | undefined;
  for (const e of item.events) {
    if (e.seenAt <= at && (!best || e.seenAt >= best.seenAt)) best = e;
  }
  return best ? { stage: best.toStage, modelCount: best.modelCount } : null;
}

/**
 * The item's starting point for a window that opens at `from`: its state at
 * `from`, or, if it was added later, its state when first seen (so models
 * added already painted earn nothing).
 */
export function baselineAt(item: ItemHistory, from: Date, to: Date): ItemSnapshot | null {
  const at = itemAt(item, from);
  if (at) return at;
  let first: ItemHistory['events'][number] | undefined;
  for (const e of item.events) {
    if (e.seenAt > from && e.seenAt <= to && (!first || e.seenAt < first.seenAt)) first = e;
  }
  return first ? { stage: first.toStage, modelCount: first.modelCount } : null;
}

/** Group items by member. */
export function byMember(items: readonly ItemHistory[]): Map<string, ItemHistory[]> {
  const m = new Map<string, ItemHistory[]>();
  for (const i of items) {
    const list = m.get(i.memberId) ?? [];
    list.push(i);
    m.set(i.memberId, list);
  }
  return m;
}
