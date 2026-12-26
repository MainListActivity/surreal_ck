import { afterAll, beforeAll, expect, test } from "bun:test";

const MARK = "SCK_SIDE_SUITE";

/**
 * 质量门里这些部分改由后端单测分片运行（同一套生产版引擎 + TiKV），见 tikv-shard.ts；
 * 数字是必须通过的用例数。其他流程和本机仍由原文件启动子进程运行。
 */
export const SHARDED_SIDE_SUITES: Record<string, number> = { test_kit_recovery: 9, template_parity: 3 };
export const IN_QUALITY_GATE = process.env.GITHUB_WORKFLOW === "Quality gate";

/**
 * 把一个集成测试文件里耗时长、与其他用例无关的部分交给子进程同时跑，用例和断言仍留在原文件。
 * 子进程重新执行同一文件，只跑 `side` 用例，并使用自己的命名空间；父进程只跑 `main` 用例，
 * 最后等子进程结束，要求它零失败且通过数与登记数一致——漏跑、提前退出都会失败。
 */
export function sideSuite(options: { file: string; namespace: string; enabled: boolean; timeoutMs: number }) {
  const { file, namespace, enabled, timeoutMs } = options;
  const inside = process.env[MARK] === namespace;
  const sharded = IN_QUALITY_GATE && namespace in SHARDED_SIDE_SUITES;
  let registered = 0;
  let child: ReturnType<typeof spawn> | undefined;
  let output: Promise<string> | undefined;

  function spawn() {
    return Bun.spawn(
      [process.execPath, "test", file, "--preload", "./test/setup-env.ts", "--timeout", String(timeoutMs)],
      { env: { ...process.env, [MARK]: namespace, SURREAL_NS: namespace }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
  }

  if (enabled && !inside && !sharded) {
    beforeAll(() => {
      child = spawn();
      output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then((parts) => parts.join("\n"));
    });
    afterAll(() => { child?.kill(); });
  }

  return {
    inside,
    main: test.skipIf(!enabled || inside),
    /** count：这一处登记的用例数，`each` 传表的行数。 */
    side(count = 1) {
      registered += count;
      return test.skipIf(!enabled || !inside);
    },
    /** 放在文件最后调用。 */
    join() {
      test.skipIf(!enabled || inside || !sharded)("交给单测分片运行的用例数与登记一致", () => {
        expect(registered).toBe(SHARDED_SIDE_SUITES[namespace]!);
      });
      test.skipIf(!enabled || inside || sharded)("同时运行的独立用例全部通过，且一个不少", async () => {
        const text = await output!;
        console.info(`---- ${namespace} ----\n${text}\n---- ${namespace} 结束 ----`);
        expect(await child!.exited).toBe(0);
        expect(Number(/^\s*(\d+) pass$/mu.exec(text)?.[1])).toBe(registered);
      }, 900_000);
    },
  };
}
