// snapshot 尾窗与本地已补拉历史行的合并规则（纯函数）。
//
// 强制 snapshot 只携带尾窗（snapshotTailWindowRows），不包含 rows/range 补拉出来的早期行。
// 重订阅 / recovery / runtime 裁决 snapshot 若直接整体替换，会把用户已经翻出来的历史整段清掉，
// 视口随之变短并回弹。这里只把「同一 logEpoch、同一分支且早于新窗口首行」的旧行重新前插：
// - 行仍来自 rows/range 的权威结果，不伪造协议事实；
// - logEpoch 变化（runtime 重启）或 firstRowId 变化（分支被改写）不保留；
// - totalCount 变小说明发生过 row.removed 截断，断开期间可能没收到 delta，不保留。
import type { ConversationRow, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";

export function preserveLoadedOlderRows(
  previous: ConversationSnapshot | null,
  next: ConversationSnapshot,
  shareRows: (rows: readonly ConversationRow[]) => ConversationRow[] = (rows) => [...rows],
): ConversationSnapshot {
  if (!previous || previous.rows.window.length === 0) return next;
  if (previous.logEpoch !== next.logEpoch) return next;
  if (previous.rows.firstRowId !== next.rows.firstRowId) return next;
  if (next.rows.totalCount < previous.rows.totalCount) return next;
  const firstNextRowId = next.rows.window[0]?.rowId;
  if (firstNextRowId === undefined) return next;
  const older = previous.rows.window.filter((row) => row.rowId < firstNextRowId);
  if (older.length === 0) return next;
  if (next.rows.firstRowId !== null && older[0]!.rowId < next.rows.firstRowId) return next;
  return {
    ...next,
    rows: { ...next.rows, window: [...shareRows(older), ...next.rows.window] },
  };
}
