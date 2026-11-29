import { afterEach, describe, expect, test } from "bun:test";
import {
  mountTurnstile,
  TURNSTILE_EXPIRED,
  TURNSTILE_LOAD_FAILED,
  TURNSTILE_UNAVAILABLE,
} from "./turnstile-widget";

type Options = {
  callback: (token: string) => void;
  "expired-callback": () => void;
  "timeout-callback": () => void;
  "error-callback": () => void;
};

function fakeApi() {
  const widgets: Options[] = [];
  const calls: string[] = [];
  return {
    widgets,
    calls,
    api: {
      render(_element: unknown, options: Options) {
        widgets.push(options);
        calls.push(`render:${widgets.length}`);
        return String(widgets.length);
      },
      reset(id: string) { calls.push(`reset:${id}`); },
      remove(id: string) { calls.push(`remove:${id}`); },
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const globals = globalThis as unknown as { window?: unknown; document?: unknown };

function harness() {
  const state = { token: "", error: "" };
  const update = (value: string) => { state.token = value; };
  const failure = (value: string) => { state.error = value; };
  return { state, update, failure };
}

afterEach(() => {
  delete globals.window;
  delete globals.document;
});

describe("mountTurnstile 生命周期（JJI-014）", () => {
  test("success callback 交出 token 并清除错误；reset 先清空 token 再让 Cloudflare 重签", async () => {
    const fake = fakeApi();
    globals.window = { turnstile: fake.api };
    const h = harness();
    const handle = mountTurnstile({} as HTMLElement, "site", "claims_write", h.update, h.failure);
    await flush();
    h.state.error = "旧错误";
    fake.widgets[0]!.callback("tok-1");
    expect(h.state).toEqual({ token: "tok-1", error: "" });
    handle.reset();
    expect(h.state.token).toBe("");
    expect(fake.calls).toEqual(["render:1", "reset:1"]);
  });

  test("expired / timeout / error 均 fail-closed 清空 token，并给出中文提示；retry 清错并重签", async () => {
    const fake = fakeApi();
    globals.window = { turnstile: fake.api };
    const h = harness();
    const handle = mountTurnstile({} as HTMLElement, "site", "claims_write", h.update, h.failure);
    await flush();
    for (const [event, message] of [
      ["expired-callback", TURNSTILE_EXPIRED],
      ["timeout-callback", TURNSTILE_EXPIRED],
      ["error-callback", TURNSTILE_UNAVAILABLE],
    ] as const) {
      fake.widgets[0]!.callback("tok");
      fake.widgets[0]![event]();
      expect(h.state).toEqual({ token: "", error: message });
    }
    handle.retry();
    expect(h.state).toEqual({ token: "", error: "" });
    expect(fake.calls.at(-1)).toBe("reset:1");
    fake.widgets[0]!.callback("tok-2");
    expect(h.state.token).toBe("tok-2");
  });

  test("脚本加载失败 fail-closed 并提示重试；retry 重新加载后可渲染并取得 token", async () => {
    const scripts: Array<{ onload?: () => void; onerror?: () => void; remove(): void }> = [];
    const browser: { turnstile?: unknown } = {};
    globals.window = browser;
    globals.document = {
      createElement: () => {
        const script = { remove() {} } as (typeof scripts)[number];
        scripts.push(script);
        return script;
      },
      head: { append() {} },
    };
    const h = harness();
    const handle = mountTurnstile({} as HTMLElement, "site", "claims_write", h.update, h.failure);
    scripts[0]!.onerror!();
    await flush();
    expect(h.state).toEqual({ token: "", error: TURNSTILE_LOAD_FAILED });

    const fake = fakeApi();
    handle.retry();
    expect(h.state.error).toBe("");
    browser.turnstile = fake.api;
    scripts[1]!.onload!();
    await flush();
    expect(fake.calls).toEqual(["render:1"]);
    fake.widgets[0]!.callback("tok");
    expect(h.state.token).toBe("tok");
  });

  test("remove 后旧 widget 的回调与 reset 不再改写 token（open 与 write 两阶段隔离）", async () => {
    const fake = fakeApi();
    globals.window = { turnstile: fake.api };
    const open = harness();
    const write = harness();
    const openHandle = mountTurnstile({} as HTMLElement, "site", "claims", open.update, open.failure);
    await flush();
    openHandle.remove();
    const writeHandle = mountTurnstile({} as HTMLElement, "site", "claims_write", write.update, write.failure);
    await flush();
    fake.widgets[1]!.callback("write-tok");
    openHandle.reset();
    openHandle.retry();
    fake.widgets[0]!.callback("stale");
    fake.widgets[0]!["expired-callback"]();
    expect(write.state.token).toBe("write-tok");
    expect(open.state.token).toBe("");
    expect(fake.calls).toEqual(["render:1", "remove:1", "render:2"]);
    writeHandle.remove();
  });

  test("加载完成前 remove 不渲染 widget", async () => {
    const fake = fakeApi();
    globals.window = { turnstile: fake.api };
    const h = harness();
    mountTurnstile({} as HTMLElement, "site", "claims", h.update, h.failure).remove();
    await flush();
    expect(fake.calls).toEqual([]);
  });
});
