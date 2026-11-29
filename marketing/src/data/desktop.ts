// 与 GitHub Release 实际发布矩阵保持一致：只列出已上传安装包的平台为可下载，
// 其余平台如实标注未发布，不提供下载链接。
const repository = "https://github.com/MainListActivity/surreal_ck";

export const desktopRelease = {
  version: "0.1.2",
  channel: "测试版（Pre-release）",
  releaseUrl: `${repository}/releases/tag/v0.1.2`,
  releasesUrl: `${repository}/releases`,
  checksumFile: "SHA256SUMS.txt",
} as const;

export const desktopPlatforms: ReadonlyArray<{
  name: string;
  detail: string;
  status: string;
  asset?: string;
}> = [
  { name: "macOS", detail: "Apple Silicon（M 系列芯片）", status: "测试版可下载", asset: "Jiji-macos-arm64.dmg" },
  { name: "macOS", detail: "Intel 芯片", status: "暂未发布" },
  { name: "Windows", detail: "x64", status: "暂未发布" },
  { name: "Linux", detail: "x86_64", status: "暂未发布" },
];

export const desktopNotes: ReadonlyArray<{ title: string; description: string }> = [
  {
    title: "版本状态",
    description: "当前为面向测试的预发布版本，需手动检查更新。企业登录、音视频设备与完整协作流程仍在验收中，正式业务请优先使用网页版。",
  },
  {
    title: "签名与校验",
    description: `安装包未经 Apple 公证。下载后请对照同一发布页的 ${desktopRelease.checksumFile}，在终端执行 shasum -a 256 Jiji-macos-arm64.dmg，结果一致再安装。`,
  },
  {
    title: "首次打开",
    description: "macOS 可能提示无法验证开发者并阻止启动；确认校验无误后，可在「系统设置 → 隐私与安全性」中选择「仍要打开」。",
  },
  {
    title: "运行环境",
    description: "需搭载 Apple Silicon 芯片的 Mac。Windows、Linux 与 Intel Mac 安装包尚未发布，相应系统与运行库要求将随正式版本一并公布。",
  },
];
