import { describe, expect, test } from "bun:test";
import { prepareBusinessExportSession } from "./business-export-session";
import { saveArchive } from "./save-business-archive";

const now = 1_900_000_000_000;
const token = (seconds: number, db = "ws_fixture") => "local." + btoa(JSON.stringify({
  sub: "fixture", iss: "https://fixture.example.test", ac: "admin", db, exp: now / 1000 + seconds,
})).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "") + ".fixture";

function fixture(seconds: number) {
  let currentToken = token(seconds);
  let target = { slug: "fixture", dbName: "ws_fixture" };
  let renews = 0, sends = 0, aborts = 0, closes = 0;
  let resolve: (value: string | null) => void = () => {};
  const controller = new AbortController();
  const prepare = prepareBusinessExportSession({
    ...target, signal: controller.signal, now: () => now,
    getToken: () => currentToken, current: () => target,
    renew: () => { renews++; return new Promise(r => { resolve = r; }); },
  });
  const send = () => prepare(async () => { sends++; return new Response(new Uint8Array([1, 2, 3])); });
  const picker = { showSaveFilePicker: async () => ({ createWritable: async () => new WritableStream<Uint8Array>({
    abort() { aborts++; }, close() { closes++; },
  }) }) };
  return { send, picker, signal: controller.signal, abort: () => controller.abort(),
    renews: () => renews, sends: () => sends, aborts: () => aborts, closes: () => closes,
    answer(value: string | null) { if (value) currentToken = value; resolve(value); },
    switch() { target = { dbName: "ws_other", slug: "other" }; currentToken = token(3600, "ws_other"); },
  };
}

describe("business export session", () => {
  test("exactly twenty minutes sends once without renewal", async () => {
    const f = fixture(1200);
    await f.send();
    expect([f.renews(), f.sends()]).toEqual([0, 1]);
  });
  test("less than twenty minutes waits for and uses the new same-workspace session once", async () => {
    const f = fixture(1199), pending = f.send();
    expect([f.renews(), f.sends()]).toEqual([1, 0]);
    f.answer(token(3500));
    await pending;
    expect([f.renews(), f.sends()]).toEqual([1, 1]);
  });
  test("renewal failure never starts the export", async () => {
    const f = fixture(1199), pending = f.send();
    f.answer(null);
    await expect(pending).rejects.toThrow();
    expect(f.sends()).toBe(0);
  });
  test("switch during renewal cannot send the old export or commit a file", async () => {
    const f = fixture(1199);
    const pending = saveArchive(f.send, f.signal, "fixture.tar", () => {}, f.picker as never);
    await Bun.sleep(0);
    expect(f.renews()).toBe(1);
    f.switch(); f.answer(token(3600, "ws_other"));
    await expect(pending).rejects.toThrow();
    expect([f.sends(), f.aborts(), f.closes()]).toEqual([0, 1, 0]);
  });
  test("unmount during renewal cannot send or commit a file", async () => {
    const f = fixture(1199);
    const pending = saveArchive(f.send, f.signal, "fixture.tar", () => {}, f.picker as never);
    await Bun.sleep(0);
    f.abort(); f.answer(token(3600));
    await expect(pending).rejects.toThrow();
    expect([f.sends(), f.aborts(), f.closes()]).toEqual([0, 1, 0]);
  });
  test("cancelled save picker never renews or downloads", async () => {
    const f = fixture(1199);
    expect(await saveArchive(f.send, f.signal, "fixture.tar", () => {}, {
      showSaveFilePicker: async () => { throw new DOMException("cancelled", "AbortError"); },
    } as never)).toBe("cancelled");
    expect([f.renews(), f.sends()]).toEqual([0, 0]);
  });
});
