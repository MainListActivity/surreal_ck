import { expect, type Locator } from "@playwright/test";

export interface GridCounts {
  sourceRows: number | null;
  renderedRows: number;
  emptyShown: boolean;
  sourceStatus: "ready" | "not-ready" | "read-failed";
}

// Count only, never return row contents, identifiers, URLs or exception text.
export async function readGridCounts(gridShell: Locator): Promise<GridCounts> {
  return gridShell.evaluate(async (shell): Promise<GridCounts> => {
    const grid = shell.querySelector("revo-grid") as
      (HTMLElement & { getSource?: () => Promise<unknown> }) | null;
    let sourceRows: number | null = null;
    let sourceStatus: GridCounts["sourceStatus"] = "not-ready";
    // RevoGrid 4.21.4 marks its Stencil element hydrated after initialization.
    // Before that its public method may still report "Not connected".
    if (grid?.classList.contains("hydrated") && typeof grid.getSource === "function") {
      try {
        const source = await grid.getSource();
        if (Array.isArray(source)) {
          sourceRows = source.length;
          sourceStatus = "ready";
        } else {
          sourceStatus = "read-failed";
        }
      } catch {
        sourceStatus = "read-failed";
      }
    }
    const empty = shell.querySelector(".grid-empty");
    const emptyShown = !!empty && empty.getClientRects().length > 0 &&
      getComputedStyle(empty).visibility !== "hidden";
    return {
      sourceRows,
      renderedRows: shell.querySelectorAll(".grid-row-head__num").length,
      emptyShown,
      sourceStatus,
    };
  });
}

// The dedicated small ungrouped monitor workbook must have all row numbers
// drawn. An empty DOM alone is not an empty workbook; require the real empty
// state and a successfully read empty source.
export function isGridCountReady(counts: GridCounts, expectedRows?: number): boolean {
  const { sourceRows, renderedRows, emptyShown, sourceStatus } = counts;
  return sourceStatus === "ready" && sourceRows !== null &&
    sourceRows === renderedRows &&
    emptyShown === (sourceRows === 0) &&
    (expectedRows === undefined || sourceRows === expectedRows);
}

export function remainingGridMs(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new Error("SYNTH_GRID_COUNT_DEADLINE_EXCEEDED");
  return remaining;
}

export async function waitForGridCount(
  gridShell: Locator,
  deadline: number,
  report: (counts: GridCounts) => void,
  expectedRows?: number,
): Promise<number> {
  let readyRows: number | null = null;
  await expect.poll(async () => {
    const counts = await readGridCounts(gridShell);
    report(counts);
    if (counts.sourceStatus === "read-failed") {
      throw new Error("SYNTH_GRID_SOURCE_READ_FAILED");
    }
    if (!isGridCountReady(counts, expectedRows)) return false;
    readyRows = counts.sourceRows;
    return true;
  }, {
    timeout: remainingGridMs(deadline),
    message: expectedRows === undefined
      ? "网格真实源行数和已绘制行号应一致（真空须有空状态）"
      : `追加后真实源行数和已绘制行号都应为 ${expectedRows}`,
  }).toBe(true);
  if (readyRows === null) throw new Error("SYNTH_GRID_COUNT_NOT_READY");
  return readyRows;
}
