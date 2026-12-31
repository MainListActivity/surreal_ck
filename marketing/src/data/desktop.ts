const tag = "v0.1.4";
const releases = "https://github.com/MainListActivity/surreal_ck/releases";
export const desktopRelease = {
  version: tag,
  publishedAt: "2026-12-29T20:11:56Z", // GitHub v0.1.4 正式发布记录；不是下一版时间。
  releaseUrl: `${releases}/tag/${tag}`,
  checksumUrl: `${releases}/download/${tag}/SHA256SUMS.txt`,
} as const;
export const downloads = [
  { id: "macos", name: "macOS", detail: "Apple Silicon + Intel · DMG", asset: "Jiji-macos-universal.dmg" },
  { id: "windows", name: "Windows", detail: "x64 · EXE", asset: "Jiji-windows-x64.exe" },
  { id: "linux", name: "Linux", detail: "x86_64 · GTK 4.14+ · tar.gz", asset: "Jiji-linux-x64.tar.gz" },
  { id: "android", name: "Android", detail: "arm64-v8a + x86_64 · APK", asset: "Jiji-android.apk" },
] as const;
type Download = (typeof downloads)[number];
const approved: ReadonlySet<Download["id"]> = new Set(["macos", "windows", "linux", "android"]);

export function assetUrl(item: Download): string | undefined {
  if (!approved.has(item.id)) return;
  return `${releases}/download/${tag}/${item.asset}`;
}

export function isAppleMobile(ua: string, touchPoints: number, platform: string): boolean {
  if (/Android|Windows|CrOS/i.test(ua)) return false;
  return /iPhone|iPod|iPad/i.test(ua + " " + platform) ||
    (touchPoints > 1 && /Macintosh|Mac OS X|MacIntel/i.test(ua + " " + platform));
}

export function detectDownload(ua: string, touchPoints: number, platform: string) {
  // iPadOS can identify as a desktop Mac. Android also reports Linux.
  if (isAppleMobile(ua, touchPoints, platform) || /CrOS|Windows Phone/i.test(ua)) return;
  if (/Android/i.test(ua)) return /armv7|i686/i.test(ua) ? undefined : "android";
  if (/Macintosh|Mac OS X/i.test(ua))
    return "macos";
  if (/Windows NT/i.test(ua) && /Win64|x64|WOW64/i.test(ua)) return "windows";
  if (/Linux/i.test(ua) && /x86_64|amd64/i.test(ua + " " + platform)) return "linux";
}

// 下一版草稿与现行下载完全分离。只有发布负责人核对真实产物后才填写；
// 即使补填这些字段，下面也不生成下载链接、更不会替换现行发布。
type DraftAsset = { sizeBytes: number | null; sha256: string | null };
type DraftRelease = {
  plannedVersion: string;
  version: string | null;
  publishedAt: string | null;
  assets: Record<Download["id"], DraftAsset>;
};
export const upcomingDesktopRelease: DraftRelease = {
  plannedVersion: "0.1.5",
  version: null,
  publishedAt: null,
  assets: {
    macos: { sizeBytes: null, sha256: null },
    windows: { sizeBytes: null, sha256: null },
    linux: { sizeBytes: null, sha256: null },
    android: { sizeBytes: null, sha256: null },
  },
};

export function formatDesktopReleaseTime(value: string | null, locale: "en" | "zh",
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string | undefined {
  if (!value || !/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return;
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    timeZone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "short",
  }).format(date) + ` (${timeZone})`;
}
