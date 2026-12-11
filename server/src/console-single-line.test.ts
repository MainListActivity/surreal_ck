import { describe, expect, it } from "bun:test";
import { installSingleLineConsole, serializeConsolePart, wrapConsoleMethod } from "./console-single-line";

describe("serializeConsolePart", () => {
  it("keeps strings as-is", () => {
    expect(serializeConsolePart("[reconcile]")).toBe("[reconcile]");
  });

  it("serializes objects to single-line JSON", () => {
    const out = serializeConsolePart({ workspaces: 5, drift: 0 });
    expect(out).toBe('{"workspaces":5,"drift":0}');
    expect(out).not.toContain("\n");
  });

  it("serializes errors with name, message and inlined stack", () => {
    const error = new Error("boom");
    const out = serializeConsolePart(error);
    expect(out).not.toContain("\n");
    const parsed = JSON.parse(out) as { name: string; message: string; stack?: string };
    expect(parsed.name).toBe("Error");
    expect(parsed.message).toBe("boom");
    expect(parsed.stack).toBeString();
    expect(parsed.stack).not.toContain("\n");
  });

  it("handles circular references", () => {
    const obj: Record<string, unknown> = { a: 1 };
    obj.self = obj;
    const out = serializeConsolePart(obj);
    expect(out).not.toContain("\n");
    expect(JSON.parse(out)).toEqual({ a: 1, self: "[Circular]" });
  });

  it("serializes bigint without throwing", () => {
    expect(serializeConsolePart({ n: 3n })).toBe('{"n":"3n"}');
    expect(serializeConsolePart(3n)).toBe("3n");
  });

  it("serializes null/undefined/primitives", () => {
    expect(serializeConsolePart(null)).toBe("null");
    expect(serializeConsolePart(undefined)).toBe("undefined");
    expect(serializeConsolePart(42)).toBe("42");
    expect(serializeConsolePart(true)).toBe("true");
  });

  it("keeps nested error causes", () => {
    const cause = new Error("inner");
    const error = new Error("outer", { cause });
    const parsed = JSON.parse(serializeConsolePart(error)) as { cause?: { message: string } };
    expect(parsed.cause?.message).toBe("inner");
  });
});

describe("wrapConsoleMethod", () => {
  it("joins tag and object into one single-line argument", () => {
    const received: unknown[][] = [];
    const wrapped = wrapConsoleMethod((...args: unknown[]) => received.push(args));
    wrapped("[reconcile]", { workspaces: 5, users: 12 });
    expect(received.length).toBe(1);
    expect(received[0].length).toBe(1);
    expect(received[0][0]).toBe('[reconcile] {"workspaces":5,"users":12}');
    expect(String(received[0][0])).not.toContain("\n");
  });

  it("keeps plain string calls unchanged in shape", () => {
    const received: unknown[][] = [];
    const wrapped = wrapConsoleMethod((...args: unknown[]) => received.push(args));
    wrapped("[server] listening");
    expect(received[0]).toEqual(["[server] listening"]);
  });

  it("truncates giant serialized parts with a marker", () => {
    const received: unknown[][] = [];
    const wrapped = wrapConsoleMethod((...args: unknown[]) => received.push(args));
    wrapped("[x]", { blob: "y".repeat(20_000) });
    const out = String(received[0][0]);
    expect(out).toContain("[truncated");
    expect(out.length).toBeLessThan(20_000);
  });
});

describe("installSingleLineConsole", () => {
  it("installs without throwing and stays callable", () => {
    const originals = {
      log: console.log, info: console.info, warn: console.warn,
      error: console.error, debug: console.debug,
    };
    try {
      expect(() => installSingleLineConsole()).not.toThrow();
      expect(() => console.info("[t]", { a: 1 })).not.toThrow();
    } finally {
      console.log = originals.log;
      console.info = originals.info;
      console.warn = originals.warn;
      console.error = originals.error;
      console.debug = originals.debug;
    }
  });
});
