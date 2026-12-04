import { listUndeletedBoards, updateBoardRow } from '../persistence/repositories/boards';
import { appendOutbox } from '../persistence/repositories/support';
import type { CommandContext } from './command-context';
import type { Board } from './entities';
import { MAX_ORDER_KEY_DEPTH, orderKeyAfter } from './order-key';

// the caller supplies database sort order, including the id tie-breaker.
function planCompaction(boards: Board[]) {
  const changes: Board[] = [];
  const width = (boards.length * 2).toString(36).length;
  const ordered = boards.map((board, index) => {
    const orderKey = (index * 2 + 1).toString(36).padStart(width, '0');
    if (orderKey === board.orderKey) return board;
    const updated = { ...board, orderKey };
    changes.push(updated);
    return updated;
  });
  return { ordered, changes };
}

export async function writeBoardOrder({ tx, now, stamp }: CommandContext, changes: Board[]): Promise<void> {
  for (const board of changes) {
    const mutationStamp = stamp();
    await updateBoardRow(tx, { ...board, mutationStamp, updatedAt: now });
    await appendOutbox(tx, 'board', board.id, mutationStamp, now);
  }
}

export async function compactBoardOrder(context: CommandContext): Promise<string> {
  const { ordered, changes } = planCompaction(await listUndeletedBoards(context.tx));
  await writeBoardOrder(context, changes);
  // imports compact only after observing a persisted key that needs repair.
  return ordered[ordered.length - 1].orderKey;
}

// policy validation uses the proposed order before the command writes any changes.
export async function planBoardAppend(context: CommandContext) {
  const boards = await listUndeletedBoards(context.tx);
  const activeIndex = boards.findLastIndex(board => board.archivedAt === null);
  const tail = boards[activeIndex]?.orderKey ?? null;
  if (tail === null || tail.length < MAX_ORDER_KEY_DEPTH) {
    return { ordered: boards, changes: [], orderKey: orderKeyAfter(tail) };
  }
  const compacted = planCompaction(boards);
  return { ...compacted, orderKey: orderKeyAfter(compacted.ordered[activeIndex].orderKey) };
}
