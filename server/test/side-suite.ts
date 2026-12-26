import { afterAll, beforeAll, expect, test } from "bun:test";

const MARK = "SCK_SIDE_SUITE";

/**
 * 把一个集成测试文件里耗时长、与其他用例无关的部分交给子进程同时跑，用例和断言仍留在原文件。
 * 每个命名空间对应一个子进程：重新执行同一文件，只跑登记给自己的 `side` 用例。父进程只跑 `main` 用例，
 * 最后等各子进程结束，要求它们零失败且通过数与登记数一致——漏跑、提前退出都会失败。
 */
export function sideSuite<Name extends string>(options: {
  file: string; namespaces: readonly [Name, ...Name[]]; enabled: boolean; timeoutMs: number;
}) {
  const { file, namespaces, enabled, timeoutMs } = options;
  const inside = namespaces.find((namespace) => process.env[MARK] === namespace);
  const registered = new Map<Name, number>(namespaces.map((namespace) => [namespace, 0]));
  let children: Array<{ namespace: Name; process: ReturnType<typeof spawn>; output: Promise<string> }> = [];

  function spawn(namespace: Name) {
    return Bun.spawn(
      [process.execPath, "test", file, "--preload", "./test/setup-env.ts", "--timeout", String(timeoutMs)],
      { env: { ...process.env, [MARK]: namespace, SURREAL_NS: namespace }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
  }

  if (enabled && !inside) {
    beforeAll(() => {
      children = namespaces.map((namespace) => {
        const child = spawn(namespace);
        const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { namespace, process: child, output: output.then((parts) => parts.join("\n")) };
      });
    });
    afterAll(() => { for (const child of children) child.process.kill(); });
  }

  return {
    /** 当前子进程的命名空间；父进程里为空。 */
    inside,
    main: test.skipIf(!enabled || inside !== undefined),
    /** count：这一处登记的用例数，`each` 传表的行数。 */
    side(namespace: Name, count = 1) {
      registered.set(namespace, registered.get(namespace)! + count);
      return test.skipIf(!enabled || inside !== namespace);
    },
    /** 放在文件最后调用。 */
    join() {
      test.skipIf(!enabled || inside !== undefined)("同时运行的独立用例全部通过，且一个不少", async () => {
        const results = await Promise.all(children.map(async ({ namespace, process: child, output }) => {
          const text = await output;
          console.info(`---- ${namespace} ----\n${text}\n---- ${namespace} 结束 ----`);
          return [namespace, await child.exited, Number(/^\s*(\d+) pass$/mu.exec(text)?.[1])];
        }));
        expect(results).toEqual(namespaces.map((namespace) => [namespace, 0, registered.get(namespace)]));
      }, 900_000);
    },
  };
}
