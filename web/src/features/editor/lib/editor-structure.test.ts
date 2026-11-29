import { describe, expect, test } from "bun:test";
import { createEditorMutationQueue, createSheetLabelRegistry } from "./editor-structure";

describe("编辑器结构变更队列（JJI-009）", () => {
  test("改名与结构变更串行执行：后一个操作等前一个落库后才启动", async () => {
    const queue = createEditorMutationQueue();
    const events: string[] = [];
    let releaseRename: (() => void) | null = null;
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });

    const rename = queue.run(async () => {
      events.push("rename:start");
      await renameGate;
      events.push("rename:end");
      return "renamed";
    });
    const structure = queue.run(async () => {
      events.push("structure:start");
      events.push("structure:end");
      return "structure";
    });

    await Promise.resolve();
    expect(events).toEqual(["rename:start"]);

    releaseRename?.();
    expect(await rename).toBe("renamed");
    expect(await structure).toBe("structure");
    expect(events).toEqual(["rename:start", "rename:end", "structure:start", "structure:end"]);
  });

  test("排队中的操作计入 pending，全部结束后归零", async () => {
    const queue = createEditorMutationQueue();
    const seen: number[] = [];
    queue.subscribe((state) => seen.push(state.pending));

    await Promise.all([
      queue.run(async () => "a"),
      queue.run(async () => "b"),
    ]);

    expect(queue.state.pending).toBe(0);
    expect(queue.state.running).toBe(false);
    expect(Math.max(...seen)).toBeGreaterThanOrEqual(1);
  });

  test("任务失败不卡住队列，错误原样抛给调用方", async () => {
    const queue = createEditorMutationQueue();
    const failed = queue.run(async () => {
      throw new Error("改名未保存");
    });
    expect(failed).rejects.toThrow("改名未保存");

    const next = await queue.run(async () => "ok");
    expect(next).toBe("ok");
    expect(queue.state.pending).toBe(0);
  });
});

describe("智能表命名登记表（JJI-009）", () => {
  test("待提交名称立即可见，提交后成为权威名称", () => {
    const registry = createSheetLabelRegistry();
    registry.begin("sheet:1", "新名字");
    expect(registry.labelFor("sheet:1", "Sheet 1")).toBe("新名字");
    registry.commit("sheet:1", "新名字");
    expect(registry.labelFor("sheet:1", "Sheet 1")).toBe("新名字");
    expect(registry.errorFor("sheet:1")).toBeNull();
  });

  test("旧快照覆盖 store 后仍按已提交名称显示，不回退为 Sheet 1", () => {
    const registry = createSheetLabelRegistry();
    registry.commit("sheet:1", "应收台账");

    // 数据表运行时的旧快照把 store 里的 label 覆盖回打开时的旧名。
    const staleSnapshotLabel = "Sheet 1";
    expect(registry.labelFor("sheet:1", staleSnapshotLabel)).toBe("应收台账");
  });

  test("提交失败时保留已提交名称并记录原因，不静默吞掉", () => {
    const registry = createSheetLabelRegistry();
    registry.commit("sheet:1", "应收台账");
    registry.begin("sheet:1", "另一个名字");
    registry.fail("sheet:1", "改名未保存：写入被拒绝");

    expect(registry.labelFor("sheet:1", "Sheet 1")).toBe("应收台账");
    expect(registry.errorFor("sheet:1")).toBe("改名未保存：写入被拒绝");
  });

  test("登记表变化会通知订阅者", () => {
    const registry = createSheetLabelRegistry();
    let notified = 0;
    const stop = registry.subscribe(() => {
      notified += 1;
    });
    registry.begin("sheet:1", "新名字");
    registry.commit("sheet:1", "新名字");
    stop();
    registry.fail("sheet:1", "boom");
    expect(notified).toBe(2);
  });

  test("未登记的表回落到 store 里的名称", () => {
    const registry = createSheetLabelRegistry();
    expect(registry.labelFor("sheet:9", "Sheet 3")).toBe("Sheet 3");
    expect(registry.entry("sheet:9")).toBeNull();
  });
});
