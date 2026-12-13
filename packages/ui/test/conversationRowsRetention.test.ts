import { describe, expect, it } from "vitest";
import { preserveLoadedOlderRows } from "@/v4/conversationRowsRetention.js";
import { shouldAutoFillOlderContent } from "@/v4/timelineScrollAnchor.js";

const row = (rowId: number) => ({ rowId }) as never;
const snapshot = (
  windowRowIds: number[],
  options: { firstRowId?: number | null; totalCount?: number; logEpoch?: string } = {},
) =>
  ({
    logEpoch: options.logEpoch ?? "epoch-1",
    seq: 10,
    rows: {
      window: windowRowIds.map(row),
      firstRowId: options.firstRowId === undefined ? 1 : options.firstRowId,
      totalCount: options.totalCount ?? 120,
    },
  }) as never;
const rowIds = (snapshotValue: never): number[] =>
  (snapshotValue as unknown as { rows: { window: { rowId: number }[] } }).rows.window.map(
    (entry) => entry.rowId,
  );

describe("preserveLoadedOlderRows", () => {
  it("prepends same-branch rows that are older than the snapshot tail", () => {
    const previous = snapshot([1, 2, 3, 61, 62]);
    const next = snapshot([61, 62, 63, 64], { totalCount: 120 });
    expect(rowIds(preserveLoadedOlderRows(previous, next))).toEqual([1, 2, 3, 61, 62, 63, 64]);
  });

  it("keeps the snapshot untouched when it already starts at or before the loaded rows", () => {
    const previous = snapshot([61, 62]);
    const next = snapshot([61, 62, 63]);
    expect(preserveLoadedOlderRows(previous, next)).toBe(next);
  });

  it("drops retained rows across logEpoch changes", () => {
    const previous = snapshot([1, 2, 3, 61]);
    const next = snapshot([61, 62], { logEpoch: "epoch-2" });
    expect(preserveLoadedOlderRows(previous, next)).toBe(next);
  });

  it("drops retained rows when the branch start changed", () => {
    const previous = snapshot([1, 2, 3, 61], { firstRowId: 1 });
    const next = snapshot([61, 62], { firstRowId: 2 });
    expect(preserveLoadedOlderRows(previous, next)).toBe(next);
  });

  it("drops retained rows when totalCount shrank (row.removed truncation)", () => {
    const previous = snapshot([1, 2, 3, 61], { totalCount: 120 });
    const next = snapshot([61, 62], { totalCount: 100 });
    expect(preserveLoadedOlderRows(previous, next)).toBe(next);
  });

  it("shares retained rows through the provided pool function", () => {
    const previous = snapshot([1, 2, 61]);
    const next = snapshot([61, 62]);
    const shared = preserveLoadedOlderRows(previous, next, (rows) => {
      expect(rows.map((entry) => (entry as unknown as { rowId: number }).rowId)).toEqual([1, 2]);
      return [...rows];
    });
    expect(rowIds(shared)).toEqual([1, 2, 61, 62]);
  });
});

describe("shouldAutoFillOlderContent", () => {
  const base = {
    canLoadOlder: true,
    loadingOlder: false,
    scrollHeight: 800,
    clientHeight: 800,
    usedPages: 0,
    maxPages: 8,
  };

  it("fills when the viewport has no scroll range and more history exists", () => {
    expect(shouldAutoFillOlderContent(base)).toBe(true);
    expect(shouldAutoFillOlderContent({ ...base, scrollHeight: 824 })).toBe(true);
  });

  it("stops as soon as the content becomes scrollable", () => {
    expect(shouldAutoFillOlderContent({ ...base, scrollHeight: 825 })).toBe(false);
  });

  it("respects in-flight, exhausted and capped states", () => {
    expect(shouldAutoFillOlderContent({ ...base, loadingOlder: true })).toBe(false);
    expect(shouldAutoFillOlderContent({ ...base, canLoadOlder: false })).toBe(false);
    expect(shouldAutoFillOlderContent({ ...base, usedPages: 8 })).toBe(false);
  });
});
