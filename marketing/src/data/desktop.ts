// 桌面客户端发布信息。各平台的可下载状态与说明文案按语言放在 i18n/chrome.ts，
// 与 GitHub Release 实际发布矩阵保持一致：只有已上传安装包的平台标为可下载。
const repository = "https://github.com/MainListActivity/surreal_ck";

export const desktopRelease = {
  version: "0.1.2",
  releaseUrl: `${repository}/releases/tag/v0.1.2`,
  releasesUrl: `${repository}/releases`,
  checksumFile: "SHA256SUMS.txt",
  macAsset: "Jiji-macos-arm64.dmg",
} as const;
