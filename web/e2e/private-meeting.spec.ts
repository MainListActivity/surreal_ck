import { expect, test } from "@playwright/test";

/**
 * dot 要求的组件挂载实证：「延迟 API + 延迟 provider」下转写启动提示真的可见。
 * 链路与生产一致：点击 → POST transcription 在途 → 提示已现；POST 完成但 provider
 * 未接通 → 提示仍在；provider 帧到达 → 提示消失。
 */

const roomId = "11111111-2222-4333-8444-555555555555";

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
      return route.fulfill(json({ url: "ws://fixture.invalid/rtc", token: "fixture-token", role: "host", leaseExpiresAt: Date.now() + 120_000 }));
    }
    if (path.endsWith("/participants") && method === "GET") return route.fulfill(json([]));
    if (path.endsWith("/transcript") && method === "GET") return route.fulfill(json({ transcribing, latest: 0, segments: [], live: [] }));
    if (path.endsWith("/transcription") && method === "POST") {
      const wait = delays.transcriptionMs?.() ?? 0;
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      transcribing = true;
      return route.fulfill(json({ recording: false, interrupted: false, stopped: false, transcribing: true, consentRequired: false }));
    }
    if (path.endsWith("/transcription/ticket") && method === "POST") return route.fulfill(json({ ticket: "A".repeat(43) }));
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
      return route.fulfill(json({ url: "ws://fixture.invalid/rtc", token: "fixture-token", role: "host", leaseExpiresAt: Date.now() + 120_000 }));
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
    if (path.endsWith("/transcription/ticket") && method === "POST") return route.fulfill(json({ ticket: "A".repeat(43) }));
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
    json: { url: "ws://fixture.invalid/rtc", token: "fixture-token", role: "listener", leaseExpiresAt: Date.now() + 120_000 },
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
    json: { url: "ws://fixture.invalid/rtc", token: "fixture-token", role: "listener", leaseExpiresAt: Date.now() + 120_000 },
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
