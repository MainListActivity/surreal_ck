import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestInfo } from "@playwright/test";

// 每项产出一个 JSON 结果文件 + 截图，供 workflow artifact 汇总。
export interface ItemResult {
  item: string;
  status: "pass" | "fail" | "skip";
  writeOperation: boolean;
  assertions: { name: string; ok: boolean; detail?: string }[];
  durationMs: number;
  timestamp: string;
}

export class ResultRecorder {
  private assertions: ItemResult["assertions"] = [];
  private start = Date.now();

  constructor(
    private item: string,
    private writeOperation: boolean,
  ) {}

  record(name: string, ok: boolean, detail?: string): void {
    this.assertions.push({ name, ok, detail });
  }

  async flush(testInfo: TestInfo, status: ItemResult["status"]): Promise<void> {
    const result: ItemResult = {
      item: this.item,
      status,
      writeOperation: this.writeOperation,
      assertions: this.assertions,
      durationMs: Date.now() - this.start,
      timestamp: new Date().toISOString(),
    };
    const dir = testInfo.outputDir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "qa-result.json"), JSON.stringify(result, null, 2));
    await testInfo.attach("qa-result.json", {
      body: JSON.stringify(result, null, 2),
      contentType: "application/json",
    });
  }
}
