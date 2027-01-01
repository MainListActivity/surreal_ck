// 仅本地静态构建产物；检查真实 DOM，不导航到下载文件或外部服务。
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const base = process.env.GATE_MARKETING_URL ?? "http://127.0.0.1:18881";
const release = "https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.5/";
const devices = {
  mac: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-macos-universal.dmg", sizeBytes: 56224483, sizeLabel: "56,224,483 B", sha256: "034b8643c66bf4a0a44ba0c9d89bbec6761677743370b12eaa35c348ca114c0f", label: "macOS" },
  windows: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-windows-x64.exe", sizeBytes: 68039168, sizeLabel: "68,039,168 B", sha256: "190fd4af58453afa950a1d7e409d78900ba74bb434786d6e66748e36069c072c", label: "Windows" },
  android: { userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36", asset: "Jiji-android.apk", sizeBytes: 156244072, sizeLabel: "156,244,072 B", sha256: "53393eed278052d7f883344aec0f50bf21148384c2bae41c8e7926472148cc78", label: "Android" },
  iphone: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 Version/17.7 Mobile/15E148 Safari/604.1", asset: null, sizeBytes: null, sizeLabel: null, sha256: null, label: null },
  linux: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-linux-x64.tar.gz", sizeBytes: 25788538, sizeLabel: "25,788,538 B", sha256: "33b9e7bc1fe93b2c3a66599974b33afbb1c10b50139fe4249bcdd0a16a120a5e", label: "Linux" },
} as const;
const cases = [
  { name: "zh-desktop", path: "/zh/", locale: "zh-CN", device: "mac", mobile: false, width: 1440, timeZone: "America/Phoenix", capture: true },
  { name: "en-desktop", path: "/", locale: "en-US", device: "windows", mobile: false, width: 1440, timeZone: "Asia/Shanghai", capture: true },
  { name: "zh-mobile", path: "/zh/", locale: "zh-CN", device: "android", mobile: true, width: 390, timeZone: "Asia/Shanghai", capture: true },
  { name: "en-mobile", path: "/", locale: "en-US", device: "iphone", mobile: true, width: 390, timeZone: "America/Phoenix", capture: true },
  { name: "zh-bankruptcy", path: "/zh/bankruptcy/", locale: "zh-CN", device: "linux", mobile: false, width: 1440, timeZone: "America/Phoenix", capture: false },
  { name: "zh-narrow", path: "/zh/", locale: "zh-CN", device: "android", mobile: true, width: 320, timeZone: "Asia/Shanghai", capture: false },
  { name: "en-narrow", path: "/", locale: "en-US", device: "iphone", mobile: true, width: 320, timeZone: "America/Phoenix", capture: false },
] as const;

for (const entry of cases) {
  test(`download release: ${entry.name} device matching and release-ready metadata`, async ({ browser }, testInfo) => {
    const device = devices[entry.device];
    const viewport = { width: entry.width, height: entry.mobile ? 844 : 900 };
    const context = await browser.newContext({
      userAgent: device.userAgent, viewport, deviceScaleFactor: 1, isMobile: entry.mobile, hasTouch: entry.mobile,
      locale: entry.locale, timezoneId: entry.timeZone, reducedMotion: "reduce",
    });
    try {
      await context.route("**/*", (route) => new URL(route.request().url()).origin === new URL(base).origin
        ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(new URL(entry.path, base).href, { waitUntil: "load" });
      const section = page.locator("#download");
      const zh = entry.locale === "zh-CN";
      const download = section.locator("[data-client-download]");
      const web = section.locator("[data-download-web]");
      const notes = section.locator("[data-release-notes]");
      await expect(section).toBeVisible();
      await expect(section.locator(".current-release")).toContainText("v0.1.5");
      const releaseTime = section.locator("[data-current-time]");
      const publishedAt = "2027-01-01T11:50:24Z";
      const expectedDay = zh ? "2027年1月1日" : "Jan 1, 2027";
      const expectedClock = entry.timeZone === "America/Phoenix" ? "04:50" : "19:50";
      await expect(releaseTime).toBeVisible();
      await expect(releaseTime).toHaveAttribute("datetime", publishedAt);
      await expect(section.locator("[data-current-time-fallback]")).toBeHidden();
      for (const timestamp of [releaseTime, notes.locator("[data-release-time]")]) {
        await expect(timestamp).toContainText(expectedDay);
        await expect(timestamp).toContainText(expectedClock);
        await expect(timestamp).toContainText(`(${entry.timeZone})`);
      }
      await expect(notes.locator("[data-release-version]")).toHaveText("v0.1.5");
      if (device.asset) {
        await expect(download).toBeVisible();
        await expect(download).toHaveAttribute("href", release + device.asset);
        await expect(download).toContainText(device.label!);
        await expect(download).not.toHaveAttribute("data-login-trigger");
        await expect(notes.locator("[data-release-size]")).toHaveText(`${device.asset} · ${device.sizeLabel}`);
        await expect(notes.locator("[data-release-checksum]")).toHaveText(device.sha256!);
        await expect(section.locator("[data-platform].recommended")).toHaveCount(1);
        await expect(section.locator("[data-match-badge]:visible")).toHaveCount(1);
        await expect(section.locator("[data-current-release-link]:visible")).toHaveCount(1);
        await expect(section.locator("[data-current-release-link]")).toHaveAttribute("href", "https://github.com/MainListActivity/surreal_ck/releases/tag/v0.1.5");
      } else {
        await expect(download).toBeHidden();
        await expect(download).not.toHaveAttribute("href", /.+/);
        await expect(web).toHaveAttribute("data-web-only", "");
        await expect(web).toHaveClass(/button-primary/);
        await expect(section.locator("[data-current-release-link]:visible")).toHaveCount(0);
        await expect(section.locator("#download-title")).toHaveText("Use Jiji in your browser");
        await expect(notes.locator("[data-release-size]")).toHaveText("No matching installer for this device");
        await expect(notes.locator("[data-release-checksum]")).toHaveText("No matching installer for this device");
      }
      await expect(web).toBeVisible();
      await expect(section.locator("[data-platform] a, select")).toHaveCount(0);
      await expect(notes.getByRole("heading", { name: zh ? "0.1.5 版本说明" : "0.1.5 release notes" })).toBeVisible();
      await expect(notes).toContainText(zh ? "0.1.4 及更早的正式发布版本从未保存聊天记录" : "Version 0.1.4 and earlier public releases never saved chat history");
      await expect(notes).toContainText(zh ? "每组 3–8 人（含自己）" : "Each group has 3–8 people including you");
      await expect(notes).toContainText(zh ? "在线文字群聊（实验功能）" : "Online text groups (experimental)");
      await expect(notes).toContainText(zh ? "不会离线补发" : "there is no later delivery");
      await expect(notes).toContainText(zh ? "其他系统打开网页会议" : "Other systems open meetings on the web");
      await expect(notes).toContainText(zh ? "读取前清除" : "cleared before reading");
      await expect(notes).toContainText(zh ? "保留原钥匙串" : "Keep the existing Keychain");
      await expect(notes).toContainText(zh ? "Mac 首次打开" : "Mac, first launch");
      await expect(notes).toContainText(zh ? "Windows 首次打开" : "Windows, first launch");
      await expect(section.locator('a[href*="/releases/download/v0.1.4/"]')).toHaveCount(0);
      await expect(notes).toContainText(zh ? "窗口缩得很小时，文件区按钮可能要向下滚动或放大窗口才能看全。" : "In very small windows, you may need to scroll down or enlarge the window to see all file-transfer buttons.");
      // 所有校验值均可查找，但不是安装包选择器。浏览器只检查本地 DOM，不下载二进制。
      const checksums = notes.locator("[data-release-checksums]");
      await expect(checksums.locator("[data-checksum-asset]")).toHaveCount(4);
      for (const item of [devices.mac, devices.windows, devices.linux, devices.android]) {
        const row = checksums.locator(`[data-checksum-asset="${item.asset}"]`);
        await expect(row).toBeVisible();
        await expect(row).toContainText(item.asset);
        await expect(row).toContainText(item.sizeLabel);
        await expect(row.locator("code")).toHaveText(item.sha256);
      }
      const checksumsLink = notes.locator("[data-release-checksums-link]");
      await expect(checksumsLink).toBeVisible();
      await expect(checksumsLink).toHaveAttribute("href", release + "SHA256SUMS.txt");
      await expect(checksumsLink).not.toHaveAttribute("data-login-trigger");
      await expect(section.locator('a[href*="/releases/download/v0.1.5/"]')).toHaveCount(device.asset ? 2 : 1);
      const geometry = await section.evaluate((element) => ({ width: element.clientWidth, scroll: element.scrollWidth }));
      expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);

      // The arrow must stay attached to the final word/phrase, even when the
      // preceding label wraps. Measure the real text range, not just CSS.
      await page.evaluate(() => document.fonts.ready);
      const installLinks = notes.locator(".install-guide a");
      await expect(installLinks).toHaveCount(4);
      const expectedLinks = [
        [release + "SHA256SUMS.txt", zh ? "下载校验清单 SHA256SUMS.txt" : "Download the SHA256SUMS.txt checksum list"],
        [zh ? "https://support.apple.com/zh-cn/102445" : "https://support.apple.com/en-us/102445", zh ? "Apple 安全打开指引" : "Apple safe opening guidance"],
        ["https://support.microsoft.com/en-us/windows/security/windows-security/app-browser-control-in-the-windows-security-app", zh ? "Microsoft 安全保护说明" : "Microsoft security guidance"],
        ["https://support.google.com/android/answer/2812853", zh ? "Google Play Protect 说明" : "Google Play Protect guidance"],
      ] as const;
      for (const [href, label] of expectedLinks) {
        const link = notes.getByRole("link", { name: label, exact: true });
        await expect(link).toHaveAttribute("href", href);
      }
      const arrowGeometry = await installLinks.evaluateAll(links => links.map(link => {
        const tail = link.querySelector("[data-install-link-tail-text]");
        const svg = link.querySelector("svg");
        const guide = link.closest(".install-guide");
        if (!tail || !svg || !guide) throw new Error("missing link text, icon or container");
        const range = document.createRange();
        range.selectNodeContents(tail);
        const textRects = Array.from(range.getClientRects());
        const last = textRects.at(-1);
        if (!last) throw new Error("missing final text rect");
        const icon = svg.getBoundingClientRect();
        const bounds = guide.getBoundingClientRect();
        return {
          textLineCount: textRects.length, textWidth: last.width, textHeight: last.height,
          iconWidth: icon.width, iconHeight: icon.height,
          gap: icon.left - last.right,
          centerDelta: (icon.top + icon.height / 2) - (last.top + last.height / 2),
          fullyContained: last.left >= bounds.left - 1 && icon.right <= bounds.right + 1
            && Math.min(last.top, icon.top) >= bounds.top - 1
            && Math.max(last.bottom, icon.bottom) <= bounds.bottom + 1,
        };
      }));
      expect(arrowGeometry).toHaveLength(4);
      for (const arrow of arrowGeometry) {
        expect(arrow.textLineCount).toBe(1);
        expect(arrow.textWidth).toBeGreaterThan(0);
        expect(arrow.textHeight).toBeGreaterThan(0);
        expect(arrow.iconWidth).toBe(12);
        expect(arrow.iconHeight).toBe(12);
        expect(arrow.gap).toBeGreaterThanOrEqual(0);
        expect(arrow.gap).toBeLessThanOrEqual(8);
        expect(Math.abs(arrow.centerDelta)).toBeLessThanOrEqual(3);
        expect(arrow.fullyContained).toBe(true);
      }

      console.log(`download link arrow geometry (${entry.name} ${viewport.width}px): ${JSON.stringify(arrowGeometry)}`);
      if (entry.capture) {
        const imageName = `download-${entry.name}.png`;
        const image = await section.screenshot({ path: testInfo.outputPath(imageName), animations: "disabled" });
        await writeFile(testInfo.outputPath(`download-${entry.name}.json`), JSON.stringify({
          sourceSha: process.env.GATE_SOURCE_SHA ?? null,
          buildSha: process.env.GATE_BUILD_SHA ?? null,
          route: entry.path, device: entry.device, viewport, pixelWidth: image.readUInt32BE(16), pixelHeight: image.readUInt32BE(20),
          sha256: createHash("sha256").update(image).digest("hex"), bytes: image.length, image: imageName,
          matchedDownload: await download.getAttribute("href"),
          matchedAsset: device.asset, matchedAssetSizeBytes: device.sizeBytes, matchedAssetSha256: device.sha256,
          sizeText: await notes.locator("[data-release-size]").textContent(),
          checksumText: await notes.locator("[data-release-checksum]").textContent(),
          releaseVersion: await notes.locator("[data-release-version]").textContent(),
          releaseTimeText: await notes.locator("[data-release-time]").textContent(), publishedAt,
          timezone: entry.timeZone, downloadAvailability: "public-release-links-checked-separately",
          checksumListUrl: await checksumsLink.getAttribute("href"),
          visibleChecksumRows: await checksums.locator("[data-checksum-asset]").count(),
          arrowGeometry,
        }, null, 2) + "\n");
      }
    } finally {
      await context.close();
    }
  });
}
