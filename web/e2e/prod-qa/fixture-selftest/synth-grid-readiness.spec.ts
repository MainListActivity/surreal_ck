import { expect, test, type Page } from "@playwright/test";
import {
  type GridCounts,
  isGridCountReady,
  readGridCounts,
  waitForGridCount,
} from "../helpers/synth-grid-readiness";

function counts(sourceRows: number, renderedRows: number, emptyShown = false): GridCounts {
  return { sourceRows, renderedRows, emptyShown, sourceStatus: "ready" };
}

test("计数状态模型：旧基数0、真实2、追加3；真实空表与读取失败分开", () => {
  const initial = counts(2, 0);
  const painted = counts(2, 2);
  const appended = counts(3, 3);
  // 旧断言根据 DOM 初值 0 错误期待 1；新判定拒绝未绘制的基数，
  // 并要求真实源与绘制都完成恰好一次增加。
  expect(appended.renderedRows).not.toBe(initial.renderedRows + 1);
  expect(isGridCountReady(initial)).toBe(false);
  expect(isGridCountReady(painted)).toBe(true);
  expect(isGridCountReady(appended, painted.sourceRows! + 1)).toBe(true);
  expect(isGridCountReady(counts(3, 2), 3)).toBe(false);
  expect(isGridCountReady(counts(4, 4), 3)).toBe(false);
  expect(isGridCountReady(counts(0, 0))).toBe(false);
  expect(isGridCountReady(counts(0, 0, true))).toBe(true);
  expect(isGridCountReady({ ...counts(0, 0, true), sourceRows: null, sourceStatus: "read-failed" })).toBe(false);
});

// A local stand-in for the pinned RevoGrid API and row-header template. No
// network, workspace, account, row contents or production service involved.
async function installGrid(page: Page, initialRows: number): Promise<void> {
  await page.setContent(`
    <section class="grid-shell">
      <revo-grid class="hydrated"></revo-grid>
      <button type="button" class="grid-footer">Append</button>
    </section>
  `);
  await page.evaluate((initial) => {
    const grid = document.querySelector("revo-grid") as HTMLElement & { getSource: () => Promise<unknown[]> };
    let sourceRows = initial;
    grid.getSource = async () => Array.from({ length: sourceRows }, () => ({}));
    const render = () => {
      grid.replaceChildren();
      document.querySelector(".grid-empty")?.remove();
      for (let i = 0; i < sourceRows; i++) {
        const row = document.createElement("span");
        row.className = "grid-row-head__num";
        row.textContent = String(i + 1);
        grid.append(row);
      }
      if (sourceRows === 0) {
        const empty = document.createElement("p");
        empty.className = "grid-empty";
        empty.setAttribute("role", "status");
        empty.textContent = "No records";
        grid.before(empty);
      }
    };
    grid.addEventListener("fixture-render", render);
    document.querySelector("button.grid-footer")!.addEventListener("click", () => { sourceRows++; });
    if (initial === 0) render();
  }, initialRows);
}

async function renderGrid(page: Page): Promise<void> {
  await page.locator("revo-grid").evaluate(el => el.dispatchEvent(new Event("fixture-render")));
}

test("隔离 DOM：复现原取基数错误，再验证同一等待函数只追加一次", async ({ page }) => {
  await installGrid(page, 2);
  const shell = page.locator(".grid-shell");
  const rowNumbers = page.locator(".grid-row-head__num");
  const originalBaseline = await rowNumbers.count();
  expect(originalBaseline).toBe(0);
  await renderGrid(page);
  await expect(rowNumbers).toHaveCount(2);
  await page.locator("button.grid-footer").click();
  await renderGrid(page);
  await expect(rowNumbers).toHaveCount(3);
  expect(await rowNumbers.count()).not.toBe(originalBaseline + 1);

  await installGrid(page, 2);
  const observedBefore: GridCounts[] = [];
  let renderBefore: Promise<void> | undefined;
  const deadline = performance.now() + 15_000;
  const baseline = await waitForGridCount(shell, deadline, observation => {
    observedBefore.push(observation);
    // Release the fixture's row-header rendering only after the monitor has
    // really observed the disagreement. No arbitrary timeout or retry.
    if (!renderBefore && observation.sourceRows === 2 && observation.renderedRows === 0) {
      renderBefore = renderGrid(page);
    }
  });
  await renderBefore;
  expect(observedBefore[0]).toEqual(counts(2, 0));
  expect(baseline).toBe(2);
  await page.locator("button.grid-footer").click();
  const observedAfter: GridCounts[] = [];
  let renderAfter: Promise<void> | undefined;
  const final = await waitForGridCount(shell, deadline, observation => {
    observedAfter.push(observation);
    if (!renderAfter && observation.sourceRows === 3 && observation.renderedRows === 2) {
      renderAfter = renderGrid(page);
    }
  }, baseline + 1);
  await renderAfter;
  expect(observedAfter[0]).toEqual(counts(3, 2));
  expect(final).toBe(3);
  await expect(rowNumbers).toHaveCount(baseline + 1);
});

test("隔离 DOM：真0须有源与真实空状态，单次追加为1", async ({ page }) => {
  await installGrid(page, 0);
  const shell = page.locator(".grid-shell");
  const deadline = performance.now() + 15_000;
  const baseline = await waitForGridCount(shell, deadline, () => {});
  expect(baseline).toBe(0);
  await page.locator("button.grid-footer").click();
  await renderGrid(page);
  expect(await waitForGridCount(shell, deadline, () => {}, baseline + 1)).toBe(1);
  await expect(page.locator(".grid-row-head__num")).toHaveCount(1);
});

test("隔离 DOM：无真实空状态、源未就绪或读取失败，都不认定为0", async ({ page }) => {
  await installGrid(page, 2);
  const shell = page.locator(".grid-shell");
  expect(await readGridCounts(shell)).toEqual(counts(2, 0));
  expect(isGridCountReady(await readGridCounts(shell))).toBe(false);
  const mismatched: GridCounts[] = [];
  await expect(waitForGridCount(shell, performance.now() + 1_000, observation => {
    mismatched.push(observation);
  })).rejects.toThrow(/网格真实源行数和已绘制行号应一致/u);
  expect(mismatched.length).toBeGreaterThan(0);
  expect(mismatched.every(observation => !isGridCountReady(observation))).toBe(true);
  await page.locator("revo-grid").evaluate(el => el.classList.remove("hydrated"));
  expect(await readGridCounts(shell)).toEqual({ sourceRows: null, renderedRows: 0, emptyShown: false, sourceStatus: "not-ready" });
  await installGrid(page, 0);
  await page.locator(".grid-empty").evaluate(el => el.remove());
  expect(isGridCountReady(await readGridCounts(shell))).toBe(false);
  await installGrid(page, 0);
  await page.locator("revo-grid").evaluate((el: HTMLElement & { getSource?: () => Promise<unknown> }) => {
    el.getSource = async () => { throw new Error("fixture source read failure"); };
  });
  const failure = await readGridCounts(shell);
  expect(failure).toEqual({ sourceRows: null, renderedRows: 0, emptyShown: true, sourceStatus: "read-failed" });
  expect(isGridCountReady(failure)).toBe(false);
  await expect(waitForGridCount(shell, performance.now() + 15_000, () => {})).rejects.toThrow("SYNTH_GRID_SOURCE_READ_FAILED");
  await page.locator("revo-grid").evaluate((el: HTMLElement & { getSource?: () => Promise<unknown> }) => {
    el.getSource = async () => undefined;
  });
  expect(await readGridCounts(shell)).toEqual(failure);
});
