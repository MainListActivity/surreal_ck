import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

/**
 * dot 要求的组件挂载实证：「延迟 API + 延迟 provider」下转写启动提示真的可见。
 * 链路与生产一致：点击 → POST transcription 在途 → 提示已现；POST 完成但 provider
 * 未接通 → 提示仍在；provider 帧到达 → 提示消失。
 */

const roomId = "11111111-2222-4333-8444-555555555555";
// 模拟凭据仅在测试进程内生成并复用，不持久化或记录。
const fixtureMediaToken = randomBytes(32).toString("base64url");
const fixtureTranscriptTicket = randomBytes(32).toString("base64url");

function mockSfuApi(page: import("@playwright/test").Page, delays: { transcriptionMs?: () => number }) {
  const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
  // 转写状态随 POST 翻真：轮询读到 transcribing=true 才不会误拆启动态（与真实服务端一致）。
  let transcribing = false;
  return page.route("**/api/meeting/sfu/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\/meeting\/sfu/u, "");
    const method = route.request().method();
    if (path === "/availability") return route.fulfill(json({ enabled: true, maxSeats: 8, transcription: true }));
    if (path === "/rooms" && method === "POST") return route.fulfill(json({ id: roomId }, 201));
    if (path.endsWith("/recording") && method === "GET") return route.fulfill(json({ recording: false, interrupted: false, stopped: false, transcribing: false, consentRequired: false }));
    if (path.endsWith("/credentials") && method === "POST") {
      return route.fulfill(json({ url: "ws://fixture.invalid/rtc", token: fixtureMediaToken, role: "host", leaseExpiresAt: Date.now() + 120_000 }));
    }
    if (path.endsWith("/participants") && method === "GET") return route.fulfill(json([]));
    if (path.endsWith("/transcript") && method === "GET") return route.fulfill(json({ transcribing, latest: 0, segments: [], live: [] }));
    if (path.endsWith("/transcription") && method === "POST") {
      const wait = delays.transcriptionMs?.() ?? 0;
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      transcribing = true;
      return route.fulfill(json({ recording: false, interrupted: false, stopped: false, transcribing: true, consentRequired: false }));
    }
    if (path.endsWith("/transcription/ticket") && method === "POST") return route.fulfill(json({ ticket: fixtureTranscriptTicket }));
    return route.fulfill(json({}));
  });
}

test("延迟 API：POST 在途期间启动提示已可见，按钮忙碌", async ({ page }) => {
  page.on("dialog", (dialog) => void dialog.accept());
  let transcriptionDelay = 0;
  await mockSfuApi(page, { transcriptionMs: () => transcriptionDelay });
  await page.goto("/e2e/private-meeting-harness.html");
  // 建房入场（create + enter 链，凭据/录制状态均由 page.route 供给）
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByText(/已连接|connected/iu)).toBeVisible({ timeout: 10000 });
  const toggle = page.getByRole("button", { name: "开启实时转写" });
  await expect(toggle).toBeVisible();
  transcriptionDelay = 3000;
  await toggle.click();
  // POST 在途 3 秒内：提示必须已经渲染可见——这正是回归前被吞掉的状态
  await expect(page.locator(".transcript-starting")).toBeVisible({ timeout: 1000 });
  await expect(toggle).toBeDisabled();
  // POST 完成后（transcribing=true 但 provider 未接通）：提示仍须在
  await expect(page.locator(".transcript-starting")).toBeVisible({ timeout: 6000 });
  await expect(page.getByText("AI 实时转写中", { exact: false })).toBeVisible();
});

test("延迟 provider：socket 接通后 provider 帧未到时提示仍在，到达即撤", async ({ page }) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await mockSfuApi(page, { transcriptionMs: () => 0 });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByRole("button", { name: "开启实时转写" })).toBeVisible({ timeout: 10000 });
  await page.getByRole("button", { name: "开启实时转写" }).click();
  // 等转写 socket 建立（ticket POST 完成、假 WebSocket 已 open）
  await page.waitForFunction(() => (window as never as { __transcriptSockets?: unknown[] }).__transcriptSockets?.length, undefined, { timeout: 10000 });
  // socket 已连但 provider 未接通：提示必须在且持续存在（等 1.5s 确认不是闪现）
  await expect(page.locator(".transcript-starting")).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.locator(".transcript-starting")).toBeVisible();
  // provider 帧到达：提示消失
  await page.evaluate(() => {
    const sockets = (window as never as { __transcriptSockets: { deliver: (f: unknown) => void }[] }).__transcriptSockets;
    sockets.at(-1)!.deliver({ t: "provider" });
  });
  await expect(page.locator(".transcript-starting")).toHaveCount(0, { timeout: 3000 });
});

for (const { reason, message, retry } of [
  { reason: "monthly-limit", message: "本月可用转录额度已用完", retry: false },
  { reason: "trial-ended", message: "工作区试用已到期", retry: false },
  { reason: "occupied", message: "剩余转录额度被其他连接暂时预留", retry: true },
  { reason: "service-error", message: "暂时无法确认转录额度", retry: true },
  { reason: "not-entitled", message: "当前工作区没有可用的转录权益", retry: false },
  { reason: "quota", message: "未能取得转写额度", retry: false },
]) {
  test("转录关闭类别 " + reason + " 的真实界面和下一步", async ({ page }, testInfo) => {
    page.on("dialog", dialog => void dialog.accept());
    await mockSfuApi(page, {});
    let starts = 0;
    let stops = 0;
    page.on("request", request => {
      if (!request.url().endsWith("/transcription")) return;
      if (request.method() === "POST") starts++;
      if (request.method() === "DELETE") stops++;
    });
    await page.goto("/e2e/private-meeting-harness.html");
    await page.getByRole("button", { name: "创建私有大会" }).click();
    await page.getByRole("button", { name: "开启实时转写" }).click();
    const count = () => page.evaluate(() => (window as never as { __transcriptSockets: unknown[] }).__transcriptSockets?.length ?? 0);
    await expect.poll(count).toBe(1);
    await page.evaluate(reason => {
      const sockets = (window as never as { __transcriptSockets: { onclose: ((event: { code: number; reason: string }) => void) | null }[] }).__transcriptSockets;
      sockets[0]!.onclose?.({ code: 4409, reason: "meeting-transcript-" + reason });
    }, reason);
    const notice = page.locator(".transcript-error").filter({ hasText: message });
    await expect(notice).toContainText("会议可继续");
    await expect(page.getByText(/已连接|connected/iu)).toBeVisible();
    await expect(page.locator(".transcript-starting")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重试转录" })).toHaveCount(retry ? 1 : 0);
    if (process.env.CAPTURE_TRIAL_EVIDENCE === "1") await page.locator(".transcript").screenshot({ path: testInfo.outputPath("transcript-" + reason + ".png") });
    expect(await count()).toBe(1);
    if (retry) {
      await page.getByRole("button", { name: "重试转录" }).click();
      await expect.poll(count).toBe(2);
      await expect(notice).toHaveCount(0);
      await expect(page.locator(".transcript-starting")).toBeVisible();
    }
    expect(starts).toBe(1);
    expect(stops).toBe(0);
  });
}

test("断线重连复显：ticket 重试窗内提示重新出现，provider 再接通方撤", async ({ page }) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await mockSfuApi(page, { transcriptionMs: () => 0 });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByRole("button", { name: "开启实时转写" })).toBeVisible({ timeout: 10000 });
  await page.getByRole("button", { name: "开启实时转写" }).click();
  await page.waitForFunction(() => (window as never as { __transcriptSockets?: unknown[] }).__transcriptSockets?.length, undefined, { timeout: 10000 });
  await page.evaluate(() => {
    const sockets = (window as never as { __transcriptSockets: { deliver: (f: unknown) => void }[] }).__transcriptSockets;
    sockets.at(-1)!.deliver({ t: "provider" });
  });
  await expect(page.locator(".transcript-starting")).toHaveCount(0, { timeout: 3000 });
  // socket 断开（非终态 close）→ 重连窗内提示复现
  await page.evaluate(() => {
    const sockets = (window as never as { __transcriptSockets: { onclose: ((e: { code: number }) => void) | null }[] }).__transcriptSockets;
    sockets.at(-1)!.onclose?.({ code: 1006 });
  });
  await expect(page.locator(".transcript-starting")).toBeVisible({ timeout: 5000 });
});

test("全量重连复现：转写段在重连后继续落库（P1 回归）", async ({ page }) => {
  page.on("dialog", (dialog) => void dialog.accept());
  // 服务端定稿段由测试逐段投放；转写轮询命中次数用于判断轮询器死活。
  const fed: { seq: number; speaker: string; text: string; at: number }[] = [];
  let transcriptHits = 0;
  let transcribing = false;
  const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/meeting/sfu/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\/meeting\/sfu/u, "");
    const method = route.request().method();
    if (path === "/availability") return route.fulfill(json({ enabled: true, maxSeats: 8, transcription: true }));
    if (path === "/rooms" && method === "POST") return route.fulfill(json({ id: roomId }, 201));
    if (path.endsWith("/recording") && method === "GET") return route.fulfill(json({ recording: false, interrupted: false, stopped: false, transcribing: false, consentRequired: false }));
    if (path.endsWith("/credentials") && method === "POST") {
      return route.fulfill(json({ url: "ws://fixture.invalid/rtc", token: fixtureMediaToken, role: "host", leaseExpiresAt: Date.now() + 120_000 }));
    }
    if (path.endsWith("/participants") && method === "GET") return route.fulfill(json([]));
    if (path.endsWith("/transcript") && method === "GET") {
      transcriptHits++;
      const after = Number(url.searchParams.get("after") ?? 0);
      return route.fulfill(json({ transcribing, latest: fed.at(-1)?.seq ?? 0, segments: fed.filter((s) => s.seq > after), live: [] }));
    }
    if (path.endsWith("/transcription") && method === "POST") {
      transcribing = true;
      return route.fulfill(json({ recording: false, interrupted: false, stopped: false, transcribing: true, consentRequired: false }));
    }
    if (path.endsWith("/transcription/ticket") && method === "POST") return route.fulfill(json({ ticket: fixtureTranscriptTicket }));
    return route.fulfill(json({}));
  });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByRole("button", { name: "开启实时转写" })).toBeVisible({ timeout: 10000 });
  await page.getByRole("button", { name: "开启实时转写" }).click();
  await page.waitForFunction(() => (window as never as { __transcriptSockets?: unknown[] }).__transcriptSockets?.length, undefined, { timeout: 10000 });
  await page.evaluate(() => {
    const sockets = (window as never as { __transcriptSockets: { deliver: (f: unknown) => void }[] }).__transcriptSockets;
    sockets.at(-1)!.deliver({ t: "provider" });
  });
  // 段 1 落库：基线——重连前管线是通的
  fed.push({ seq: 1, speaker: "host-subject", text: "重连前的发言", at: Date.now() });
  await page.waitForFunction(
    () => (window as never as { __noteSaves?: { seq: number }[] }).__noteSaves?.some((s) => s.seq === 1),
    undefined, { timeout: 10000 },
  );
  // 触发全量重连事件序列：Reconnecting（轮询器被判停）→ 3 秒重连窗 → Reconnected
  await page.evaluate(() => (window as never as { __roomEmit: (e: string) => void }).__roomEmit("Reconnecting"));
  await page.waitForTimeout(3000);
  await page.evaluate(() => (window as never as { __roomEmit: (e: string) => void }).__roomEmit("Reconnected"));
  // 重连后的新段必须继续到达落库队列——修复前轮询器已永久判停，此断言必失败
  fed.push({ seq: 2, speaker: "host-subject", text: "重连后的发言", at: Date.now() });
  await page.waitForFunction(
    () => (window as never as { __noteSaves?: { seq: number }[] }).__noteSaves?.some((s) => s.seq === 2),
    undefined, { timeout: 10000 },
  );
  expect(transcriptHits).toBeGreaterThan(0);
});

test("120 秒会中租约在剩余 40 秒时续期，离开后不再续期", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  let grants = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/credentials")) grants++;
  });
  await mockSfuApi(page, {});
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByText(/已连接|connected/iu)).toBeVisible();
  await page.clock.runFor(79_999);
  expect(grants).toBe(1);
  await page.clock.runFor(1);
  await expect.poll(() => grants).toBe(2);
  await page.getByRole("button", { name: "离开", exact: true }).click();
  await page.clock.runFor(120_000);
  expect(grants).toBe(2);
});

test("普通听众一次订阅显示实时和定稿文字，断流后从已应用序号补读", async ({ page }) => {
  await mockSfuApi(page, {});
  await page.route("**/credentials", (route) => route.fulfill({
    json: { url: "ws://fixture.invalid/rtc", token: fixtureMediaToken, role: "listener", leaseExpiresAt: Date.now() + 120_000 },
  }));
  const cursors: string[] = [];
  await page.route("**/transcript?after=*", async (route) => {
    expect(route.request().headers().accept).toBe("text/event-stream");
    cursors.push(new URL(route.request().url()).searchParams.get("after") ?? "");
    const seq = cursors.length;
    const line = { at: Date.now(), speaker: "speaker", text: "partial" };
    const frame = { transcribing: true, latest: seq, segments: [{ ...line, seq, text: "final-" + seq }], live: [line] };
    await route.fulfill({ contentType: "text/event-stream", body: "data: " + JSON.stringify(frame) + "\n\n" });
  });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByText("partial", { exact: true })).toBeVisible({ timeout: 3000 });
  await expect(page.getByText("final-1", { exact: true })).toHaveCount(1);
  await expect(page.getByText("final-2", { exact: true })).toBeVisible({ timeout: 4000 });
  expect(cursors.slice(0, 2)).toEqual(["0", "1"]);
});

test("服务端持续静默 30 秒，15 秒内按定稿游标重连，恢复后补齐且不重放", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await mockSfuApi(page, {});
  await page.route("**/credentials", (route) => route.fulfill({
    json: { url: "ws://fixture.invalid/rtc", token: fixtureMediaToken, role: "listener", leaseExpiresAt: Date.now() + 120_000 },
  }));
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    const timeline: string[] = [];
    Object.assign(window, { transcriptTimeline: timeline });
    let start = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!url.pathname.endsWith("/transcript")) return send(input, init);
      const after = Number(url.searchParams.get("after"));
      start ||= Date.now();
      const elapsed = Date.now() - start;
      timeline.push("subscribe-" + elapsed + "-" + after);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const emit = (latest: number) => {
            const segments = [1, 2, 3].filter((seq) => seq > after && seq <= latest)
              .map((seq) => ({ seq, speaker: "speaker", text: "line-" + seq, at: Date.now() }));
            const data = JSON.stringify({ transcribing: true, latest, segments, live: [] });
            controller.enqueue(new TextEncoder().encode("data: " + data + "\n\n"));
          };
          if (elapsed === 0) emit(1);
          let heartbeat: number | undefined;
          const resume = window.setTimeout(() => {
            emit(3);
            heartbeat = window.setInterval(() => emit(3), 5_250);
          }, Math.max(0, 30_000 - elapsed));
          init?.signal?.addEventListener("abort", () => {
            timeline.push("abort-" + (Date.now() - start));
            clearTimeout(resume);
            clearInterval(heartbeat);
            controller.error(new DOMException("aborted", "AbortError"));
          }, { once: true });
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
  });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: "创建私有大会" }).click();
  await expect(page.getByText(/已连接|connected/iu)).toBeVisible();
  await page.clock.runFor(1_000);
  await expect(page.getByText("line-1")).toBeVisible();
  const marks = () => page.evaluate(() => (window as Window & { transcriptTimeline?: string[] }).transcriptTimeline ?? []);
  await page.clock.runFor(15_000);
  expect(await marks()).toEqual(["subscribe-0-0", "abort-12000", "subscribe-13000-1"]);
  await page.clock.runFor(14_999);
  await expect(page.locator("ol[aria-live=polite] li p")).toHaveText(["line-1"]);
  await page.clock.runFor(1);
  await expect(page.locator("ol[aria-live=polite] li p")).toHaveText(["line-1", "line-2", "line-3"]);
  const resumed = await marks();
  expect(resumed.at(-1)).toMatch(/^subscribe-2\d{4}-1$/);
  await page.clock.runFor(60_000);
  expect(await marks()).toEqual(resumed);
  await expect(page.locator("ol[aria-live=polite] li p")).toHaveText(["line-1", "line-2", "line-3"]);
});

test("English meeting lobby has no untranslated UI", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "en", url: baseURL! }]);
  await mockSfuApi(page, {});
  await page.goto("/e2e/private-meeting-harness.html");
  await expect(page.getByRole("button", { name: "Create private meeting" })).toBeVisible();
  expect(await page.getByTestId("private-meeting").innerText()).not.toMatch(/\p{Script=Han}/u);
});


const stopCopy = {
  zh: { create: "创建私有大会", stop: "停止发言", confirmed: "已停止对方发言。",
    pending: "已禁止对方再次发言，但暂时无法确认声音已停止，请重试；如仍能听到，可将对方移出会议。" },
  en: { create: "Create private meeting", stop: "Stop speaking", confirmed: "Their speech has been stopped.",
    pending: "They have been blocked from speaking again, but we cannot yet confirm that their audio has stopped. Please try again. If you can still hear them, you can remove them from the meeting." },
};

for (const locale of ["zh", "en"] as const) {
  test(`Private publication stop: ${locale} unconfirmed keeps exact participant retry after list refresh`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    await mockSfuApi(page, {});
    const copy = stopCopy[locale];
    const person = { id: "fixture-speaker", memberSubject: "fixture-speaker", name: "Fixture speaker", role: "speaker", revoked: false };
    let publicationStop: "pending" | "confirmed" | undefined;
    const calls: string[] = [];
    await page.route("**/api/meeting/sfu/rooms/**/participants", route => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({ json: [{ ...person, ...(publicationStop ? { role: "listener", publicationStop } : {}) }] });
    });
    await page.route("**/api/meeting/sfu/rooms/**/participants/*/stop-publishing", route => {
      expect(route.request().method()).toBe("POST");
      const pathname = new URL(route.request().url()).pathname;
      expect(pathname.endsWith("/participants/fixture-speaker/stop-publishing")).toBe(true);
      calls.push(pathname);
      if (calls.length === 1) {
        publicationStop = "pending";
        return route.fulfill({ status: 503, json: { error: { code: "meeting-sfu-publication-stop-unconfirmed", message: stopCopy.zh.pending } } });
      }
      publicationStop = "confirmed";
      return route.fulfill({ status: 204, body: "" });
    });
    await page.goto("/e2e/private-meeting-harness.html");
    await page.getByRole("button", { name: copy.create, exact: true }).click();
    const stop = page.getByRole("button", { name: copy.stop, exact: true });
    await stop.click();
    await expect(page.getByText(copy.pending, { exact: true })).toBeVisible();
    await expect(page.getByText(copy.confirmed, { exact: true })).toHaveCount(0);
    await expect(stop).toBeEnabled();
    expect(calls).toHaveLength(1);
    await stop.click();
    await expect(page.getByText(copy.confirmed, { exact: true })).toBeVisible();
    await expect(page.getByText(copy.pending, { exact: true })).toHaveCount(0);
    await expect(stop).toHaveCount(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(calls[1]);
  });
}

test("Private publication stop: write failure does not claim durable restriction; confirmed fallback can report result despite HTTP 503", async ({ page }) => {
  await mockSfuApi(page, {});
  const person = { id: "fixture-speaker", memberSubject: "fixture-speaker", name: "Fixture speaker", role: "speaker", revoked: false };
  let state: "unpersisted" | "confirmed" | undefined;
  let calls = 0;
  await page.route("**/api/meeting/sfu/rooms/**/participants", route => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: [{ ...person, ...(state ? { role: "listener", publicationStop: state } : {}) }] });
  });
  await page.route("**/api/meeting/sfu/rooms/**/participants/*/stop-publishing", route => {
    calls++;
    if (calls === 1) {
      state = "unpersisted";
      return route.fulfill({ status: 503, json: { error: { code: "meeting-sfu-unavailable", message: "私有会议服务暂不可用，请稍后重试" } } });
    }
    state = "confirmed";
    return route.fulfill({ status: 503, json: { error: { code: "meeting-sfu-publication-stop-confirmed", message: stopCopy.zh.confirmed } } });
  });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: stopCopy.zh.create, exact: true }).click();
  const stop = page.getByRole("button", { name: stopCopy.zh.stop, exact: true });
  await stop.click();
  await expect(page.getByRole("alert")).toHaveText("私有会议服务暂不可用，请稍后重试");
  await expect(page.getByText(stopCopy.zh.pending, { exact: true })).toHaveCount(0);
  await expect(page.getByText(stopCopy.zh.confirmed, { exact: true })).toHaveCount(0);
  await expect(stop).toBeEnabled();
  await stop.click();
  await expect(page.getByText(stopCopy.zh.confirmed, { exact: true })).toBeVisible();
  await expect(stop).toHaveCount(0);
  expect(calls).toBe(2);
});

test("Private publication stop: existing host lease refresh reads confirmed status, no retry request", async ({ page }) => {
  await page.clock.install({ time: new Date() });
  await mockSfuApi(page, {});
  const person = { id: "fixture-speaker", memberSubject: "fixture-speaker", name: "Fixture speaker", role: "speaker", revoked: false };
  let publicationStop: "pending" | "confirmed" | undefined;
  let stopCalls = 0;
  await page.route("**/api/meeting/sfu/rooms/**/participants", route => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: [{ ...person, ...(publicationStop ? { role: "listener", publicationStop } : {}) }] });
  });
  await page.route("**/api/meeting/sfu/rooms/**/participants/*/stop-publishing", route => {
    stopCalls++;
    publicationStop = "pending";
    return route.fulfill({ status: 503, json: { error: { code: "meeting-sfu-publication-stop-unconfirmed", message: stopCopy.zh.pending } } });
  });
  await page.goto("/e2e/private-meeting-harness.html");
  await page.getByRole("button", { name: stopCopy.zh.create, exact: true }).click();
  const stop = page.getByRole("button", { name: stopCopy.zh.stop, exact: true });
  await stop.click();
  await expect(page.getByText(stopCopy.zh.pending, { exact: true })).toBeVisible();
  publicationStop = "confirmed";
  // Existing lease renewal already refreshes the host's attendee list; no new
  // fetch interval or stop action is needed. The synthetic server now confirms.
  await page.clock.fastForward(81_000);
  await expect(page.getByText(stopCopy.zh.confirmed, { exact: true })).toBeVisible();
  await expect(page.getByText(stopCopy.zh.pending, { exact: true })).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  expect(stopCalls).toBe(1);
});

for (const locale of ["zh", "en"] as const) {
  test(`Roster start: ${locale} retry after an unconfirmed start`, async ({ page }) => {
    let starts = 0;
    const meeting = { id: "roster_meeting:fixture", title: "Fixture meeting", scheduled_at: new Date().toISOString(),
      sheet_id: "sheet:fixture", display_field: "name", status: "open", admission: "direct", concurrency: "replace" };
    await page.route(/\/api\/workspaces\/fixture\/roster-meetings(?:\/[^?]*)?(?:\?.*)?$/u, async route => {
      const path = new URL(route.request().url()).pathname;
      const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
      if (path.endsWith("/roster-meetings")) return json({ meetings: [meeting] });
      if (path.endsWith("/start")) {
        starts++;
        return starts === 1 ? json({ error: { code: "meeting-settlement-unavailable", message: "会议开始凭证暂未确认，请稍后重试" } }, 503)
          : json({ id: roomId }, 201);
      }
      if (path.endsWith("/moderation")) return json({ error: { code: "meeting-roster-room-unavailable" } }, 409);
      if (path.endsWith("/stream-token")) return json({ error: { code: "service-unavailable" } }, 503);
      if (path.endsWith("/live-state")) return json({ status: "open", room_id: null, passes: [], waiting: [], moderation: null, polls: [], statements: [] });
      if (path.endsWith("/statements")) return json({ statements: [] });
      if (path.endsWith("/polls")) return json({ polls: [] });
      if (path.endsWith("/archive-config")) return json({ defaults: {} });
      return json({});
    });
    await page.goto(`/e2e/private-meeting-harness.html?mode=roster-admin&locale=${locale}`);
    await page.getByRole("button", { name: /Fixture meeting/u }).click();
    const start = page.getByRole("button", { name: locale === "zh" ? "启动媒体房间" : "Start media room", exact: true });
    await start.click();
    const message = locale === "zh" ? "会议开始凭证暂未确认，请稍后重试" : "The meeting start could not be confirmed. Try again shortly.";
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(start).toBeEnabled();
    expect(starts).toBe(1);
    await start.click();
    await expect(page.locator("#app")).toHaveAttribute("data-joined-room", roomId);
    expect(starts).toBe(2);
    await expect(page.getByText(message, { exact: true })).toHaveCount(0);
  });

  test(`Roster voting: ${locale} expiry message without a new ballot`, async ({ page }) => {
    let expired = false;
    let posts = 0;
    const meetingId = "roster_meeting:fixture";
    const poll = { id: "roster_meeting_poll:fixture", version: "1", title: "Fixture poll", deadline: new Date(Date.now() + 3600_000).toISOString(),
      options: [{ key: "yes", label: "Yes" }], allowChange: false };
    await page.route("**/api/meeting/roster/**", async route => {
      if (route.request().method() === "POST" && new URL(route.request().url()).pathname.endsWith("/vote")) {
        posts++;
        expect(expired).toBe(true);
        return route.fulfill({ status: 409, json: { error: { code: "workspace-read-only", message: "托管订阅已失效，工作区目前只读，仍可查看和导出数据。" } } });
      }
      return route.fulfill({ json: { meetingId, polls: [poll] } });
    });
    await page.goto(`/e2e/private-meeting-harness.html?mode=roster-polls&locale=${locale}`);
    await page.getByRole("button", { name: locale === "zh" ? "填写表决" : "Cast vote", exact: true }).click();
    await page.getByLabel(locale === "zh" ? "选择选项" : "Choose an option").selectOption("yes");
    expired = true;
    await page.getByRole("button", { name: locale === "zh" ? "确认提交" : "Confirm submission", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText(locale === "zh" ? "托管订阅已失效，工作区目前只读，仍可查看和导出数据。"
      : "The hosted subscription has expired. This workspace is now read-only. You can still view and export data.");
    expect(posts).toBe(1);
    await expect(page.getByText(locale === "zh" ? "表决已记入：" : "Vote recorded:", { exact: false })).toHaveCount(0);
  });
}

test("纸质代录：原位登记缺失主档，保存失败后可重试并自动重新核对", async ({ page }) => {
  let reads = 0;
  await page.route("**/api/fixture/paper", async route => {
    const body = route.request().postDataJSON() as { action: string };
    expect(body.action).toBe("read");
    reads++;
    const exists = await page.evaluate(() => Boolean((window as Window & {__paperCase?:unknown}).__paperCase));
    return exists
      ? route.fulfill({json:{zone:"Asia/Shanghai", fixed:false, today:"2026-12-25"}})
      : route.fulfill({status:409,json:{error:{code:"paper-case-required"}}});
  });
  await page.goto("/e2e/private-meeting-harness.html?mode=paper-intake&locale=zh");
  await expect(page.getByText("请先登记案件信息。")).toBeVisible();
  await page.getByRole("button", {name:"登记案件主档"}).click();
  await page.getByRole("button", {name:"建立主档"}).click();
  await page.getByLabel("案件名称").fill("合成案件");
  await page.evaluate(() => { (window as Window & {__paperCaseSaveFails?:boolean}).__paperCaseSaveFails = true; });
  await page.getByRole("button",{name:"保存主档"}).click();
  await expect(page.getByText("案件主档保存失败，请刷新后重试")).toBeVisible();
  await expect(page.getByLabel("案件名称")).toHaveValue("合成案件");
  expect(reads).toBe(1);
  await page.evaluate(() => { (window as Window & {__paperCaseSaveFails?:boolean}).__paperCaseSaveFails = false; });
  await page.getByRole("button",{name:"保存主档"}).click();
  await expect(page.getByLabel("收到日期")).toBeVisible();
  await expect(page.getByRole("button",{name:"建立主档"})).toHaveCount(0);
  expect(reads).toBe(2);
});

test("纸质代录：提交前主档状态变化，返回登记不丢填写内容且重新核对", async ({ page }) => {
  let reads = 0;
  let begins = 0;
  await page.route("**/api/fixture/paper", async route => {
    const body = route.request().postDataJSON() as { action: string, source?:string, received?:string, items?:unknown[], statement?:string };
    if (body.action === "begin") {
      begins++;
      expect(body.received).toBe("2026-12-24");
      expect(body.source).toBe("合成邮寄");
      expect(body.items).toEqual([{title:"合成债权",nature:"ordinary",principal:123}]);
      expect(body.statement).toBe("合成说明");
      return route.fulfill({status:409,json:{error:{code:"paper-case-required"}}});
    }
    reads++;
    return route.fulfill({json:{zone:"Asia/Shanghai",fixed:false,today:"2026-12-25"}});
  });
  await page.goto("/e2e/private-meeting-harness.html?mode=paper-intake&locale=zh");
  await page.getByLabel("收到日期").fill("2026-12-24");
  await page.getByLabel(/材料来源/).fill("合成邮寄");
  await page.getByLabel("债权名称").fill("合成债权");
  await page.getByLabel("本金",{exact:true}).fill("123");
  await page.getByLabel("申报说明").fill("合成说明");
  await page.getByRole("checkbox",{name:/我已核对名册/}).check();
  await page.getByRole("button",{name:"保存并上传材料"}).click();
  await page.getByRole("button",{name:"登记案件主档"}).click();
  await page.getByRole("button",{name:"建立主档"}).click();
  await page.getByLabel("案件名称").fill("合成案件");
  await page.getByRole("button",{name:"保存主档"}).click();
  await expect(page.getByLabel("收到日期")).toHaveValue("2026-12-24");
  await expect(page.getByLabel(/材料来源/)).toHaveValue("合成邮寄");
  await expect(page.getByLabel("债权名称")).toHaveValue("合成债权");
  await expect(page.getByLabel("本金",{exact:true})).toHaveValue("123");
  await expect(page.getByLabel("申报说明")).toHaveValue("合成说明");
  await expect(page.getByRole("checkbox",{name:/我已核对名册/})).not.toBeChecked();
  await expect(page.getByRole("button",{name:"保存并上传材料"})).toBeDisabled();
  expect(reads).toBe(2);
  expect(begins).toBe(1);
});

for (const locale of ["zh","en"] as const) {
  test(`Roster scheduled status: ${locale}, early admission remains unchanged`, async ({ page }) => {
    const scheduledAt = "2090-01-10T01:00:00.000Z";
    const base = { sheet_id:"sheet:fixture",display_field:"name",status:"open",admission:"direct",concurrency:"replace",scheduled_at:scheduledAt };
    await page.route(/\/api\/workspaces\/fixture\/roster-meetings(?:\/[^?]*)?(?:\?.*)?$/u, async route => {
      const path = new URL(route.request().url()).pathname;
      if(path.endsWith("/roster-meetings")) return route.fulfill({json:{meetings:[
        {...base,id:"roster_meeting:future",title:"Future fixture"},
        {...base,id:"roster_meeting:early",title:"Early room fixture",room_id:"fixture-room"},
        {...base,id:"roster_meeting:closed",title:"Closed fixture",status:"closed"},
        {...base,id:"roster_meeting:pending",title:"Sealing fixture",settlement_pending:true},
      ]}});
      if (path.endsWith("/moderation")) return route.fulfill({status:409,json:{error:{code:"meeting-roster-room-unavailable"}}});
      if (path.endsWith("/stream-token")) return route.fulfill({status:503,json:{error:{code:"service-unavailable"}}});
      if (path.endsWith("/live-state")) return route.fulfill({json:{status:"open",room_id:null,passes:[],waiting:[],moderation:null,polls:[],statements:[]}});
      if (path.endsWith("/archive-config")) return route.fulfill({json:{defaults:{}}});
      return route.fulfill({json:{passes:[],rows:[],waiting:[],polls:[],statements:[],more:false}});
    });
    await page.goto(`/e2e/private-meeting-harness.html?mode=roster-admin&locale=${locale}`);
    const future = page.getByRole("button",{name:/Future fixture/u});
    await expect(future).toContainText(locale==="zh" ? "未开始" : "Not started");
    await expect(future).toContainText(/UTC[+-]\d{2}:\d{2}/);
    await expect(future.locator("time")).toHaveAttribute("datetime",scheduledAt);
    await expect(page.getByRole("button",{name:/Early room fixture/u})).toContainText(locale==="zh" ? "已建立媒体房间" : "Media room created");
    await expect(page.getByRole("button",{name:/Closed fixture/u})).toContainText(locale==="zh" ? "已结束" : "Ended");
    await expect(page.getByRole("button",{name:/Sealing fixture/u})).toContainText(locale==="zh" ? "正在封存" : "Sealing");
    await future.click();
    await expect(page.getByText(locale==="zh" ? /有效凭证可提前进入核验/ : /Valid passes may be verified early/u)).toBeVisible();
    await expect(page.getByRole("button",{name:locale==="zh" ? "启动媒体房间" : "Start media room"})).toBeEnabled();
  });
}

test("未来会议的公开凭证页仅在已有开放凭证状态时提示提前核验", async ({ page, baseURL }) => {
  let open = true;
  let verifyPosts = 0;
  const scheduledAt = "2090-01-10T01:00:00.000Z";
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== baseURL) return route.abort();
    if (url.pathname.endsWith("/pass-status")) return route.fulfill({json:{status:open?"open":"closed",title:"Fixture",scheduledAt}});
    if (url.pathname.endsWith("/verify")) { verifyPosts++; return route.fulfill({status:400,json:{}}); }
    return route.continue();
  });
  await page.goto("/e2e/private-meeting-harness.html?mode=roster-public-schedule&locale=zh");
  await expect(page.getByText(/可提前进入核验/u)).toBeVisible();
  await expect(page.locator("header time")).toHaveAttribute("datetime",scheduledAt);
  await expect(page.getByLabel(/访问码/u)).toBeVisible();
  open = false;
  await page.reload();
  await expect(page.getByRole("alert").filter({hasText:/会议已结束/u})).toBeVisible();
  await expect(page.getByText(/可提前进入核验/u)).toHaveCount(0);
  await expect(page.getByLabel(/访问码/u)).toHaveCount(0);
  expect(verifyPosts).toBe(0);
});

test("纸质代录只有确认回执后通知案件进度刷新", async ({ page }) => {
  let submitted = 0;
  await page.route("**/api/fixture/paper", async route => {
    const body = route.request().postDataJSON() as { action: string };
    if (body.action === "read") return route.fulfill({ json: {
      zone: "Asia/Shanghai", fixed: true, today: "2026-12-25",
      draft: { id: "fixture", received: "2026-12-24", source: "合成邮寄", review: false,
        items: [{ title: "合成债权", nature: "ordinary", principal: 123 }],
        files: [{ id: "fixture-file", name: "synthetic.pdf", size: 100 }] },
    } });
    expect(body.action).toBe("submit");
    submitted++;
    return route.fulfill({ json: { receipt: "fixture-receipt" } });
  });
  await page.goto("/e2e/private-meeting-harness.html?mode=paper-intake&locale=zh");
  await expect(page.getByText("synthetic.pdf (100 B)")).toBeVisible();
  await expect(page.locator("#app")).not.toHaveAttribute("data-paper-submitted", "1");
  await page.getByRole("button", { name: "完成代录" }).click();
  await expect(page.getByText(/已完成管理人代录，回执编号 fixture-receipt/)).toBeVisible();
  await expect(page.locator("#app")).toHaveAttribute("data-paper-submitted", "1");
  expect(submitted).toBe(1);
});

test("名册仅两项主体类型，中英文显示历史个人且不改原值，普通表保留原文", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message.slice(0, 400)));
  page.on("response", response => {
    if (response.status() >= 400 && response.request().resourceType() === "script") {
      errors.push(`script ${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  try {
    await page.goto("/e2e/private-meeting-harness.html?mode=professional-labels&locale=zh");
    await expect(page.getByRole("group", { name: "主体类型", exact: true })).toBeVisible();
    for (const label of ["企业", "个人"]) {
      await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("group", { name: "主体类型", exact: true }).getByRole("button")).toHaveCount(2);
    await expect(page.getByText("2 个选项", { exact: true })).toBeVisible();
    await expect(page.getByText("3 个选项", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "自然人", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "个人", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => window.__professionalLabelValues?.subject_type)).toBe("individual");
    await page.getByRole("button", { name: "个人", exact: true }).click();
    expect(await page.evaluate(() => window.__professionalLabelValues?.subject_type)).toBe("individual");
    await expect(page.getByRole("button", { name: "企业", exact: true })).toHaveAttribute("aria-pressed", "false");
    for (const value of ["enterprise", "person", "individual"]) {
      await expect(page.getByRole("button", { name: value, exact: true })).toHaveCount(0);
    }
    await page.goto("/e2e/private-meeting-harness.html?mode=professional-labels&locale=en");
    for (const label of ["Organization", "Person"]) {
      await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("group", { name: "主体类型", exact: true }).getByRole("button")).toHaveCount(2);
    await expect(page.getByText("2 options", { exact: true })).toBeVisible();
    await expect(page.getByText("3 options", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Individual", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Person", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => window.__professionalLabelValues?.subject_type)).toBe("individual");
    await page.getByRole("button", { name: "Person", exact: true }).click();
    expect(await page.evaluate(() => window.__professionalLabelValues?.subject_type)).toBe("individual");
    await page.goto("/e2e/private-meeting-harness.html?mode=professional-labels&locale=zh&table=ordinary");
    await expect(page.getByText("3 个选项", { exact: true })).toBeVisible();
    for (const value of ["enterprise", "person", "individual"]) {
      await expect(page.getByRole("button", { name: value, exact: true })).toBeVisible();
    }
    await page.goto("/e2e/private-meeting-harness.html?mode=professional-labels&locale=en&table=ordinary");
    await expect(page.getByText("3 options", { exact: true })).toBeVisible();
    for (const value of ["enterprise", "person", "individual"]) {
      await expect(page.getByRole("button", { name: value, exact: true })).toBeVisible();
    }
  } catch (error) {
    const contents = await page.locator("#app").innerText().catch(() => "(app missing)");
    console.error("professional-labels fixture:", { errors, contents: contents.slice(0, 600) });
    throw error;
  }
});

test("名册列设置仅显示本地化的两个录入值，保存其他属性不改历史枚举；普通设置仍可编辑", async ({ page }) => {
  for (const locale of ["zh", "en"] as const) {
    const copy = locale === "zh"
      ? { options: "选项列表", fieldName: "字段名", save: "保存字段", values: "企业\n个人", count: "2 个选项", legacy: "名册的录入选项由业务规则固定。历史主体类型保留原值，筛选时仍可单独匹配。" }
      : { options: "Options", fieldName: "Field name", save: "Save field", values: "Organization\nPerson", count: "2 options", legacy: "The roster defines these input options. Existing legacy values are preserved and can be filtered separately." };
    await page.goto(`/e2e/private-meeting-harness.html?mode=professional-field-settings&locale=${locale}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const options = dialog.getByRole("textbox", { name: copy.options, exact: true });
    await expect(options).toHaveValue(copy.values);
    await expect(options).not.toBeEditable();
    await expect(dialog.getByText(copy.count, { exact: true })).toBeVisible();
    await expect(dialog.getByText(copy.legacy, { exact: true })).toBeVisible();
    await dialog.getByRole("textbox", { name: copy.fieldName, exact: true }).fill("Fixture label");
    await dialog.getByRole("button", { name: copy.save, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__professionalSavedColumns?.[0])).toMatchObject({
      key: "subject_type", label: "Fixture label", options: ["enterprise", "person", "individual"],
    });

    await page.goto(`/e2e/private-meeting-harness.html?mode=professional-field-settings&locale=${locale}&table=ordinary`);
    await expect(dialog).toBeVisible();
    const ordinary = dialog.getByRole("textbox", { name: copy.options, exact: true });
    await expect(ordinary).toHaveValue("enterprise\nperson\nindividual");
    await expect(ordinary).toBeEditable();
    await ordinary.fill("enterprise\nperson\nindividual\nnew");
    await dialog.getByRole("button", { name: copy.save, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__professionalSavedColumns?.[0]?.options))
      .toEqual(["enterprise", "person", "individual", "new"]);
  }
});

test("名册筛选保持新旧个人精确匹配，中英文不把历史值隐藏或算作新录入选项", async ({ page }) => {
  for (const locale of ["zh", "en"] as const) {
    const copy = locale === "zh"
      ? { filterValue: "筛选值", apply: "应用", enterprise: "企业", person: "个人", legacy: "个人（历史值）" }
      : { filterValue: "Filter value", apply: "Apply", enterprise: "Organization", person: "Person", legacy: "Person (legacy value)" };
    await page.goto(`/e2e/private-meeting-harness.html?mode=professional-filter&locale=${locale}`);
    const trigger = page.getByRole("button", { name: copy.filterValue });
    await expect(trigger).toContainText(copy.person);
    await trigger.click();
    for (const label of [copy.enterprise, copy.person]) await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: copy.legacy, exact: true })).toHaveCount(0);
    await expect(page.getByRole("option")).toHaveCount(3); // 两个实际值，加清空项

    await page.goto(`/e2e/private-meeting-harness.html?mode=professional-filter&locale=${locale}&legacy=1`);
    await expect(trigger).toContainText(copy.person);
    await trigger.click();
    for (const label of [copy.enterprise, copy.person, copy.legacy]) await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(4); // 三个业务值，以及清空项
    await page.getByRole("option", { name: copy.legacy, exact: true }).click();
    await page.getByRole("button", { name: copy.apply, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__professionalAppliedFilters?.[0]?.value)).toBe("individual");
    // 最后一条旧值消失时不显示该选项，也不悄悄把已保存的筛选改成 person。
    await page.evaluate(() => window.__professionalSetLegacyPresence?.(false));
    await expect(page.getByText(locale === "zh"
      ? "没有可匹配的历史个人值，原筛选条件不变。可单独清除。"
      : "No matching legacy person values. The original filter is unchanged; you can clear it.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: copy.apply, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__professionalAppliedFilters?.[0]?.value)).toBe("individual");
    await trigger.click();
    await expect(page.getByRole("option", { name: copy.legacy, exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: copy.person, exact: true }).click();
    await page.getByRole("button", { name: copy.apply, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__professionalAppliedFilters?.[0]?.value)).toBe("person");
    await page.goto(`/e2e/private-meeting-harness.html?mode=professional-filter&locale=${locale}&table=ordinary`);
    await trigger.click();
    for (const label of ["enterprise", "person", "individual"]) await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
  }
});

test("中英文名册真实 XLSX 回导及英文混合大小写 CSV 均自动匹配官方字段", async ({ page }) => {
  await page.goto("/e2e/private-meeting-harness.html?mode=roster-english-import&locale=en");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download roster template", exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("creditor-roster.xlsx");
  const path = await download.path();
  expect(path).not.toBeNull();
  const mapping = page.locator(".mapping-table select");
  const expected = ["subject_type", "name", "identity_code", "contact_name", "contact_channel"];
  const assertAutomaticMapping = async () => {
    await expect(mapping).toHaveCount(expected.length);
    for (const [i, field] of expected.entries()) await expect(mapping.nth(i)).toHaveValue(field);
  };
  await page.locator('input[type="file"]').first().setInputFiles({
    name: download.suggestedFilename(),
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: await readFile(path!),
  });
  await assertAutomaticMapping();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "synthetic-english-roster.csv", mimeType: "text/csv",
    buffer: Buffer.from(" cREDITOR   TYPE , NAME, UNIQUE    ID, Contact   Person,contact details\r\nOrganization,Synthetic Company,SYN-001,Example Contact,example@example.invalid"),
  });
  await assertAutomaticMapping();
  await page.goto("/e2e/private-meeting-harness.html?mode=roster-english-import&locale=zh");
  const chineseLink = page.getByRole("link", { name: "下载名册模板", exact: true });
  await expect(chineseLink).toHaveAttribute("href", "/claims-reconciliation/creditor-roster.xlsx");
  const chineseDownloadPromise = page.waitForEvent("download");
  await chineseLink.click();
  const chineseDownload = await chineseDownloadPromise;
  expect(chineseDownload.suggestedFilename()).toBe("creditor-roster.xlsx");
  const chinesePath = await chineseDownload.path();
  expect(chinesePath).not.toBeNull();
  await page.locator('input[type="file"]').first().setInputFiles({
    name: chineseDownload.suggestedFilename(),
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: await readFile(chinesePath!),
  });
  await assertAutomaticMapping();
  await expect(page.getByText("当前表头与官方字段完全一致。", { exact: false })).toBeVisible();
});

test("纸质代录逐件确认，失败只重试所选文件", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const files: { id: string; name: string; size: number }[] = [];
  const calls: string[] = [];
  await page.route("**/api/fixture/paper", route => route.fulfill({ json: {
    zone: "Asia/Shanghai", fixed: true, today: "2026-12-25",
    draft: { id: "fixture", received: "2026-12-24", source: "合成邮寄", review: false, items: [], files },
  } }));
  await page.route("**/api/fixture/paper/*/fixture/attachments", async route => {
    const name = /filename="(.*?)"/u.exec(route.request().postData() ?? "")?.[1] ?? "";
    calls.push(name);
    if (calls.length === 2) return route.abort("connectionreset");
    files.push({ id: name, name, size: 1 });
    await route.fulfill({ json: { attachment: { id: name } } });
  });
  await page.goto("/e2e/private-meeting-harness.html?mode=paper-intake&locale=zh");
  await page.locator('input[type="file"]').setInputFiles(["a.txt", "b.txt", "c.txt"].map(name =>
    ({ name, mimeType: "text/plain", buffer: Buffer.from("x") })));
  await expect(page.getByText("c.txt · 已确认")).toBeVisible();
  await expect(page.getByText("b.txt · 未确认")).toBeVisible();
  const finish = page.getByRole("button", { name: "完成代录" });
  await expect(finish).toBeDisabled();
  await page.getByRole("button", { name: "重试此文件" }).click();
  await expect(page.getByText("b.txt · 已确认")).toBeVisible();
  await expect(finish).toBeEnabled();
  expect(calls).toEqual(["a.txt", "b.txt", "c.txt", "b.txt"]);
});

for (const locale of ["zh", "en"]) {
  test("paper supplement " + locale, async ({page}) => {
    await page.setViewportSize({width:360,height:800});
    const history = { submission:"claim_submission:fixture", at:"2026-12-20T00:12:00Z", received:"2026-12-19",
      staged:[] as {id:string;name:string}[], items:[] as Record<string,unknown>[], decision:1, stage:"decision_published" };
    const snapshot = {zone:"Asia/Shanghai",today:"2026-12-29",fixed:true,history,submittedId:history.submission};
    await page.route("**/api/fixture/paper", route => route.fulfill({json:snapshot}));
    await page.route("**/api/workspaces/example/claims-portal/paper**", async route => {
      if(route.request().url().includes("/attachments?addition=1")){
        const attachment = {id:"claim_attachment:fixture",name:"received.txt"};
        history.staged.push(attachment);
        return route.fulfill({json:{attachment}});
      }
      const body = route.request().postDataJSON();
      if(body.action==="history") return route.fulfill({json:snapshot});
      if(body.action==="add"){
        history.items.unshift({...body, id:"claim_paper_addition:"+body.version,at:history.at,by:"Manager",
          files:history.staged.map(file=>file.name)});
        history.staged=[];
      }
      if(body.action==="dispose") history.items[0]!.review={...body,at:history.at,by:"Reviewer"};
      return route.fulfill({json:{}});
    });
    await page.goto("/e2e/private-meeting-harness.html?mode=paper-intake&locale="+locale);
    const panel=page.getByRole("region",{name:/纸质补件与更正|Paper supplements and corrections/});
    const save=panel.getByRole("button",{name:/保存补件|Save supplement/});
    await panel.locator("input[type=date]").fill("2026-12-22");
    await expect(save).toBeDisabled();
    await panel.locator("textarea").first().fill("Explanation only");
    await save.click();
    await expect(panel.getByText("Explanation only")).toBeVisible();
    await page.setViewportSize({width:390,height:800});
    await panel.locator("input[type=file]").setInputFiles({name:"received.txt",mimeType:"text/plain",buffer:Buffer.from("test")});
    await expect(panel.getByRole("checkbox")).toBeChecked();
    await panel.locator("input[type=date]").fill("2026-12-23");
    await save.click();
    await expect(panel.locator("article")).toHaveCount(2);
    await panel.locator("article").first().getByRole("button").click();
    await panel.locator("article textarea").fill("Checked independently");
    await panel.getByRole("button",{name:/确认复核处理|Confirm review/}).click();
    await expect(panel.getByText(/Checked independently/)).toBeVisible();
    expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  });
}

for (const locale of ["zh", "en"] as const) {
  for (const solo of [true, false]) {
    test("paper verification " + locale + (solo ? " exception" : " independent"), async ({ page }) => {
      await page.setViewportSize({ width: solo ? 360 : 390, height: 800 });
      const outcome = solo ? "exception" : "verified";
      const reason = solo ? "Only administrator" : "";
      let removed = false;
      let saved = false;
      await page.route("**/api/workspaces/example/claims-portal/paper", async route => {
        const body = route.request().postDataJSON() as { action: string };
        if (body.action === "verify") {
          expect(body).toMatchObject({ outcome, confirm: true, reason, id: "claim_submission:example" });
          saved = true;
          return route.fulfill({ json: { saved } });
        }
        const check = saved ? { outcome, reason, reviewer: solo ? "operator-id" : "reviewer-id", at: "2026-12-25T12:00:00Z" }
          : { outcome: "pending", canVerify: !solo, canExcept: solo };
        return route.fulfill({ json: { today: "2026-12-26", zone: "Asia/Shanghai", history: {
          enteredBy: "operator-id", members: removed ? [] : [
            { subject: "operator-id", label: "林录入" }, { subject: "reviewer-id", label: "review@example.test" },
          ],
          check, submission: "claim_submission:example", received: "2026-12-23", at: "2026-12-24T12:00:00Z",
          stage: "submitted", items: [], staged: [], decision: 0,
        } } });
      });
      await page.goto("/e2e/private-meeting-harness.html?mode=paper-verification&locale=" + locale);
      const group = page.getByRole("group", { name: /代录内容独立复核|Independent review of paper filing/ });
      const submit = group.getByRole("button");
      await expect(submit).toBeDisabled();
      await group.getByRole("checkbox").check();
      if (solo) {
        await expect(submit).toBeDisabled();
        await group.getByRole("textbox").fill(reason);
      }
      await submit.click();
      const status = solo ? /未经第二人复核|Not reviewed by a second person/ : /已由第二人复核|Reviewed by a second person/;
      await expect(group.locator("strong")).toHaveText(status);
      await page.reload();
      await expect(group.locator("strong")).toHaveText(status);
      await expect(submit).toHaveCount(0);
      if (solo) await expect(group).toContainText(reason);
      await expect(page.getByText(/录入人 · 林录入|Entered by · 林录入/)).toBeVisible();
      await expect(group).toContainText(solo ? /例外确认人 · 林录入|Exception confirmed by · 林录入/
        : /复核人 · review@example.test|Reviewed by · review@example.test/);
      removed = true;
      await page.reload();
      await expect(group).toContainText(locale === "zh" ? "已移出的成员" : "Removed member");
      await expect(group).toContainText(solo ? "operator-id" : "reviewer-id");
      await expect(group).not.toContainText(/林录入|review@example/);
      expect(await group.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    });
  }
}

for (const locale of ["zh","en"]) {
  test("paper assignments " + locale, async ({page})=>{
    await page.setViewportSize({width:locale==="zh"?360:390,height:800});
    let active=false;
    const person={id:"user:member",name:"Member",email:"member@example.test"};
    const task={id:"claim_paper_task:one",member:person.id,roster:"creditor_roster:one",
      name:"Synthetic creditor",identity_code:"ONE",assigned:"2026-01-01T04:00:00Z"};
    const url="/e2e/private-meeting-harness.html?mode=paper-tasks&locale="+locale;
    await page.route("**/api/workspaces/example/claims-portal/paper",async route=>{
      const body=route.request().postDataJSON() as {action:string};
      if(body.action==="tasks") return route.fulfill({json:{people:[person],tasks:active?[task]:[]}});
      if(body.action==="assign") {
        expect(body).toMatchObject({member:person.id,rosters:[task.roster,"creditor_roster:two"]});
        active=true;
      } else if(body.action==="withdraw") {
        expect(body).toMatchObject({task:task.id});
        active=false;
      } else {
        expect(body).toMatchObject({action:"read",task:task.id,rosterId:task.roster});
        return route.fulfill({json:{zone:"Asia/Shanghai",fixed:true}});
      }
      return route.fulfill({json:{ok:true}});
    });
    await page.goto(url+"&manage");
    const submit=page.getByRole("button",{name:/委托所选|Assign selected/});
    await page.getByRole("combobox").selectOption(person.id);
    await expect(submit).toBeDisabled();
    await page.getByRole("checkbox").check();
    await submit.click();
    const withdraw=page.getByRole("button",{name:/收回委托|Withdraw assignment/});
    await expect(withdraw).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.goto(url);
    await expect(withdraw).toHaveCount(0);
    await page.getByRole("button",{name:/代录纸质申报|Record paper filing/}).click();
    await expect(page.locator('input[type="date"]').first()).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.goto(url+"&manage");
    await withdraw.click();
    await expect(withdraw).toHaveCount(0);
    await page.goto(url);
    await expect(page.getByText(/暂无待办委托|No open assignments/)).toBeVisible();
  });
}

const allowCopy = {
  zh: { allow: "允许发言", allowed: "已允许对方发言。", notice: "主持人已允许你发言，请自己打开麦克风。", join: "加入大会", id: "大会编号", mic: "开启麦克风", mute: "关闭麦克风" },
  en: { allow: "Allow speaking", allowed: "They can speak again.", notice: "The host has allowed you to speak. Turn on your microphone when you're ready.", join: "Join meeting", id: "Meeting ID", mic: "Unmute microphone", mute: "Mute microphone" },
};

for (const locale of ["zh", "en"] as const) {
  test(`Private publication allow: ${locale} changes the same host row only after durable confirmation`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    await page.clock.install({ time: new Date() });
    await mockSfuApi(page, {});
    const labels = allowCopy[locale];
    const person = { id: "fixture-speaker", memberSubject: "fixture-speaker", name: "Fixture speaker", role: "listener", revoked: false };
    let stop: "pending" | "unpersisted" | "confirmed" | undefined = "pending";
    let epoch = 1;
    let host = true;
    let allows = 0;
    let serverNow = Date.now();
    const advance = async () => { serverNow += 81_000; await page.clock.fastForward(81_000); };
    const calls: unknown[] = [];
    await page.route("**/api/meeting/sfu/rooms/**/credentials", route => route.fulfill({ json: {
      url: "ws://fixture.invalid/rtc", token: fixtureMediaToken, role: host ? "host" : "listener", leaseExpiresAt: serverNow + 120_000,
    } }));
    await page.route("**/api/meeting/sfu/rooms/**/participants", route => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({ json: [{ ...person, role: stop ? "listener" : "speaker", ...(stop ? { publicationStop: stop } : {}), publicationEpoch: epoch }] });
    });
    await page.route("**/api/meeting/sfu/rooms/**/participants/*/allow-publishing", route => {
      expect(new URL(route.request().url()).pathname.endsWith("/participants/fixture-speaker/allow-publishing")).toBe(true);
      calls.push(route.request().postDataJSON());
      allows++;
      stop = undefined;
      epoch = 2;
      return route.fulfill({ status: 204, body: "" });
    });
    await page.goto("/e2e/private-meeting-harness.html");
    await page.getByRole("button", { name: stopCopy[locale].create, exact: true }).click();
    const allow = page.getByRole("button", { name: labels.allow, exact: true });
    const stopButton = page.getByRole("button", { name: stopCopy[locale].stop, exact: true });
    await expect(stopButton).toBeVisible();
    await expect(allow).toHaveCount(0);
    stop = "unpersisted";
    await advance();
    await expect(stopButton).toBeVisible();
    await expect(allow).toHaveCount(0);
    stop = "confirmed";
    await advance();
    await expect(allow).toBeEnabled();
    await expect(stopButton).toHaveCount(0);
    await allow.click();
    await expect(page.getByText(labels.allowed, { exact: true })).toBeVisible();
    await expect(allow).toHaveCount(0);
    await expect(stopButton).toBeEnabled();
    expect(calls).toEqual([{ expectedEpoch: 1 }]);
    await advance();
    await expect(stopButton).toBeEnabled();
    expect(allows).toBe(1);
    // A different server-authoritative role on a fresh credentials read cannot
    // retain another user's host controls. No ordinary-room host-transfer API is simulated.
    host = false;
    await advance();
    await expect(stopButton).toHaveCount(0);
    await expect(allow).toHaveCount(0);
    expect(allows).toBe(1);
  });
  test(`Private publication allow: ${locale} notice alone never opens microphone; explicit click uses a fresh Room`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    await mockSfuApi(page, {});
    const labels = allowCopy[locale];
    let allowed = false;
    let credentialReads = 0;
    let holdNext = false;
    const staleGate: { release?: () => void } = {};
    await page.route("**/api/meeting/sfu/rooms/**/credentials", async route => {
      credentialReads++;
      const observed = allowed;
      if (holdNext) {
        holdNext = false;
        await new Promise<void>((release) => { staleGate.release = release; });
      }
      return route.fulfill({ json: {
        url: "ws://fixture.invalid/rtc", token: fixtureMediaToken, role: observed ? "speaker" : "listener",
        ...(observed ? { publicationEpoch: 2 } : {}), leaseExpiresAt: Date.now() + 120_000,
      } });
    });
    await page.goto("/e2e/private-meeting-harness.html");
    const join = async () => {
      await page.getByLabel(labels.id, { exact: true }).fill(roomId);
      await page.getByRole("button", { name: labels.join, exact: true }).click();
    };
    await join();
    const mic = page.getByRole("button", { name: labels.mic, exact: true });
    await expect(mic).toHaveCount(0);
    await expect(page.getByRole("button", { name: labels.allow, exact: true })).toHaveCount(0);
    const witness = () => page.evaluate(() => {
      const w = window as unknown as { __roomConnected?: number; __deviceCalls?: { kind: string; enabled: boolean }[] };
      return { rooms: w.__roomConnected ?? 0, calls: w.__deviceCalls ?? [] };
    });
    await expect.poll(witness).toEqual({ rooms: 1, calls: [] });
    // A notification with no server authorization is only a nudge.
    const nudge = (epoch: string) => page.evaluate((e) => {
      const w = window as unknown as { __roomInstances: { localParticipant: unknown; __handlers: Map<string, ((...args: unknown[]) => void)[]> }[] };
      const current = w.__roomInstances.at(-1)!;
      for (const h of current.__handlers.get("ParticipantAttributesChanged") ?? []) h({ "ck.publicationAllowed": e }, current.localParticipant);
    }, epoch);
    const before = credentialReads;
    await nudge("1");
    await expect.poll(() => credentialReads).toBe(before + 1);
    await expect(mic).toHaveCount(0);
    allowed = true;
    await nudge("2");
    await expect(page.getByText(labels.notice, { exact: true })).toBeVisible();
    await expect(mic).toBeEnabled();
    expect(await witness()).toEqual({ rooms: 1, calls: [] });
    await mic.click();
    await expect(page.getByRole("button", { name: labels.mute, exact: true })).toBeVisible();
    expect(await witness()).toEqual({ rooms: 2, calls: [{ kind: "mic", enabled: true }] });
    // A rolling restart initially interrupts only signaling. The recovered
    // origin has no live lease, even while the existing media keeps flowing.
    const signal = (event: string) => page.evaluate((name) => {
      (window as unknown as { __roomEmit: (event: string) => void }).__roomEmit(name);
    }, event);
    const priorReads = credentialReads;
    await signal("SignalReconnecting");
    await expect.poll(() => credentialReads, { timeout: 2000 }).toBe(priorReads + 1);
    // A bridge may have answered successfully. Until the SDK confirms
    // recovery the new writer must also get a chance to restore its lease.
    await expect.poll(() => credentialReads, { timeout: 5500 }).toBe(priorReads + 2);
    await signal("Reconnected");
    await page.waitForTimeout(3200);
    expect(credentialReads).toBe(priorReads + 2);
    await expect(page.getByRole("button", { name: labels.mute, exact: true })).toBeVisible();
    expect(await witness()).toEqual({ rooms: 2, calls: [{ kind: "mic", enabled: true }] });
    // A page reload/re-entry retains only permissions, never a device's former state.
    await page.reload();
    await join();
    await expect(page.getByText(labels.notice, { exact: true })).toBeVisible();
    await expect(mic).toBeEnabled();
    expect(await witness()).toEqual({ rooms: 1, calls: [] });
    // Hold a permitted credential reply across a newer real demotion event.
    // The stale response cannot reopen the prompt; the existing authenticated read reconciles.
    holdNext = true;
    const beforeLate = credentialReads;
    await nudge("2");
    await expect.poll(() => Boolean(staleGate.release)).toBe(true);
    allowed = false;
    await page.evaluate(() => {
      const w = window as unknown as { __roomInstances: { localParticipant: { permissions: { canPublish: boolean } }; __handlers: Map<string, ((...args: unknown[]) => void)[]> }[] };
      const current = w.__roomInstances.at(-1)!;
      current.localParticipant.permissions.canPublish = false;
      for (const h of current.__handlers.get("ParticipantPermissionsChanged") ?? []) h({}, current.localParticipant);
    });
    staleGate.release?.();
    await expect.poll(() => credentialReads).toBe(beforeLate + 2);
    await expect(mic).toHaveCount(0);
    await expect(page.getByText(labels.notice, { exact: true })).toHaveCount(0);
    expect(await witness()).toEqual({ rooms: 1, calls: [] });
  });
}

for (const lang of ["zh", "en"]) {
  test(`release notice waits for the last active meeting in ${lang}`, async ({ page }) => {
    await page.goto("/e2e/private-meeting-harness.html");
    await page.addStyleTag({ path: "src/app.css" });
    await page.evaluate(async (locale) => {
      document.documentElement.lang = locale;
      const modulePath = "/src/lib/runtime-update-notice.ts";
      const { makeRuntimeUpdateNotice } = await import(modulePath);
      const show = makeRuntimeUpdateNotice(() => {});
      show(false);
      for (const name of ["meeting", "private-meeting", "roster-page", "meeting-shell"]) {
        const active = document.createElement("section");
        active.className = name;
        active.dataset.refreshBusy = "true";
        document.body.append(active);
      }
    }, lang);
    const notice = page.locator(".runtime-update");
    await expect(notice).toContainText(lang === "zh" ? "有新版本" : "A new version");
    for (const name of ["meeting", "private-meeting", "roster-page", "meeting-shell"]) {
      await expect(notice).toBeHidden();
      await page.locator(`body > .${name}[data-refresh-busy]`).evaluate(node => node.remove());
    }
    await expect(notice).toBeVisible();
  });
}

for (const scenario of ["hung", "denied", "listener", "transient"] as const) {
  test(`Private microphone lease: ${scenario}`, async ({ page }) => {
    await mockSfuApi(page, {});
    let count = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/meeting/sfu/rooms/**/credentials", async route => {
      const read = ++count;
      if (read === 2) {
        if (scenario === "hung") await held;
        if (scenario === "denied") return route.fulfill({ status: 403, json: {} });
        if (scenario === "transient") return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({ json: {
        url: "ws://fixture.invalid/rtc", token: fixtureMediaToken,
        role: read > 1 && scenario === "listener" ? "listener" : "speaker",
        leaseExpiresAt: Date.now() + (scenario === "hung" && read === 1 ? 3000 : 120000),
      } });
    });
    await page.goto("/e2e/private-meeting-harness.html");
    await page.getByLabel("大会编号", { exact: true }).fill(roomId);
    await page.getByRole("button", { name: "加入大会", exact: true }).click();
    await page.getByRole("button", { name: "开启麦克风", exact: true }).click();
    const stops = () => page.evaluate(() => (window as unknown as { __micStops?: number }).__micStops ?? 0);
    const renew = () => page.evaluate(() => { window.dispatchEvent(new Event("online")); });
    await renew();
    await expect.poll(() => count).toBe(2);
    if (scenario === "transient") {
      await expect(page.getByRole("button", { name: "关闭麦克风" })).toBeVisible();
      await expect(async () => { await renew(); expect(count).toBeGreaterThan(2); }).toPass({ timeout: 3000 });
      expect(await stops()).toBe(0);
    } else {
      await expect.poll(stops, { timeout: 6000 }).toBe(1);
      await expect(page.getByText(scenario === "hung" ? /暂时无法确认发言授权/ : /发言授权已撤回/)).toBeVisible();
      release();
      await expect(page.getByRole("button", { name: "关闭麦克风" })).toHaveCount(0);
    }
  });
}
