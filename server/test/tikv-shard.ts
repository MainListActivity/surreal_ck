import { expect, test } from "bun:test";
import { IN_QUALITY_GATE, SHARDED_SIDE_SUITES } from "./side-suite";

/**
 * 在后端单测分片里启动独立的 PD + TiKV + 生产版引擎，运行某个集成测试文件的 side 用例。
 * 只在质量门执行；要求子进程零失败，且通过数与登记数一致。
 */
export function tikvShardSuite(namespace: string, file: string, env: Record<string, string>) {
  test.skipIf(!IN_QUALITY_GATE)(`TiKV 用例全部通过，且一个不少：${file}`, async () => {
    const child = Bun.spawn(
      ["../scripts/ci/tikv-shard.sh", "bun", "test", file, "--preload", "./test/setup-env.ts", "--timeout", "150000"],
      { env: { ...process.env, ...env, SCK_SIDE_SUITE: namespace, SURREAL_NS: namespace }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const text = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join("\n");
    console.info(text);
    expect(await child.exited).toBe(0);
    expect(Number(/^\s*(\d+) pass$/mu.exec(text)?.[1])).toBe(SHARDED_SIDE_SUITES[namespace]!);
  }, 720_000);
}
