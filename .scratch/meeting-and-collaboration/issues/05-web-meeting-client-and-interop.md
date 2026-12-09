Status: ready-for-human

# 05 · Web 浏览器会议端与原生协同 APP 互通

**目标**：在 `web/`（`l.maplayer.top`）构建免下载浏览器会议界面，使工作区内部成员在未安装桌面客户端的电脑或手机上也能发起/加入日常办公会议，并与 macOS/Windows/Android 原生协同 APP 音视频、共享与聊天完全互通。

## 范围

1. **Web 会议入口与会前检查**：在工作区导航增加会议入口（立即开会 / 输入会议号加入 / 当前进行中会议）；入会前提供浏览器设备权限检测、麦克风音量条、摄像头预览与纯音频入会选项。
2. **跨端信令与媒体互通**：Web 端复用 `01` 锁定的信令与 `04` 的托管短期 ICE 凭据，接入原生会议房间，保证 **Web ↔ 原生 APP** 与 **Web ↔ Web** 的音频、视频、屏幕共享（桌面浏览器）、会中文字消息、成员进出与主持人结束会议状态完全同步。
3. **移动端与内置浏览器兼容**：适配手机 Safari / Chrome 竖屏布局；检测到微信/钉钉等不支持或受限 WebRTC 的内置浏览器时，展示清晰的中文「点击右上角在系统浏览器打开」引导页，不呈现白屏或报错栈。
4. **隐私与设备回收**：离开会议、被主持人结束或关闭标签页时，立即 `track.stop()` 释放全部摄像头/麦克风/共享流并发送离会信令，浏览器红点立刻消失。

## 非目标

- 本任务仅覆盖已登录工作区内部成员；外部免注册访客与名册核验入口由 `06` 和 `08` 承担。
- Web 端不实现原生桌面端独占的本地大文件 P2P 落盘协议（会中文件分享走工作区受控附件或明确提示范围）。

## 独立验收标准

- [ ] 内部成员在 Chrome / Safari 浏览器打开 `l.maplayer.top` 可创建会议并生成会议号，原生协同 APP 输入该会议号可成功入会，反之亦然。 **待 QA 登录态核验**：测试工作区中用 Chrome、Safari 分别建会，已安装原生端按会议号入会，再交换建会方并存各端截图。（[#308](https://github.com/MainListActivity/surreal_ck/pull/308)、[#322](https://github.com/MainListActivity/surreal_ck/pull/322)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）
- [ ] Web 端与原生端之间双向音频、视频、屏幕共享与会中文本消息互通正常，成员列表与离开/结束状态在 3 秒内同步。 **待 QA 登录态核验**：Web 与已安装原生分别发送音视频、共享和文字；记录成员变化及离开/结束的各端时间差，须不超过 3 秒。（[#308](https://github.com/MainListActivity/surreal_ck/pull/308)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）
- [ ] 拒绝浏览器摄像头权限时可降级为纯音频入会；离开或主持人结束会议后浏览器媒体占用指示灯立即熄灭。 **待 QA 登录态核验**：Chrome 和 Safari 拒绝摄像头后用麦克风加入；分别主动离开和由主持人结束，现场核对设备灯熄灭。（[#308](https://github.com/MainListActivity/surreal_ck/pull/308)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）
- [x] 模拟微信内置浏览器 UA 打开会议链接时展示清晰的外部浏览器打开引导，不触发未捕获异常（浏览器能力单测及本地 Chrome 页面）。
- [ ] 前端组件/状态机测试 + 真实浏览器与原生端联测记录通过并留档。 **待 QA 登录态核验**：把候选 SHA 的组件/状态机 CI 与同版 Chrome、Safari、已安装企业原生端联测记录配对；传输夹具不代替客户端。（[#308](https://github.com/MainListActivity/surreal_ck/pull/308)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）

**依赖**：`01`、`04`。  
**验证方式**：前端单测 + 桌面 Chrome/Safari 与 macOS 原生 APP 真实联测 + 手机浏览器实测。

## 本轮证据

- `main` 已合入 Web 会议、直连查询响应解析、管理员使用本人参会票据、连接恢复后清除旧错误提示和主持人结束状态修正。Web 会议套件 49 项覆盖会前权限分类、共享停止、信令、主持人散会和媒体回收。原生信令夹具用完整模板及 069 前模板在公司 fork 实测通过。[PR #308](https://github.com/MainListActivity/surreal_ck/pull/308) · [PR #321](https://github.com/MainListActivity/surreal_ck/pull/321) · [PR #322](https://github.com/MainListActivity/surreal_ck/pull/322) · [PR #334](https://github.com/MainListActivity/surreal_ck/pull/334)
- Mac 上 Rust 原生媒体对端与 Chrome 各发起一次连接，两轮均实收音频包与两路视频帧。媒体输入为合成信号，协商和 RTP 走本机真实连接。原生身份探测另修复 4.0.1 fork 对缺表查询返回空结果导致的误判。[本轮回执](12-meeting-e2e-and-pilot-acceptance.md#本地验收回执)
- 待在固定候选包和真实浏览器执行双向建会与入会、音视频/共享/聊天以及 3 秒同步，确认拒绝摄像头后纯音频及退出前设备灯熄灭。需覆盖 Chrome、Safari、手机和对应的原生候选端。

## Comments

- 2026-11-28 本地验收。编译 Web 已在隔离全栈完成日常访客媒体与消息，移动视口及微信 UA 引导已实测。原生三路 RTP 的两轮互通使用真实 Rust 传输对端。已装原生应用与完整 Web 的企业登录、消息和物理设备回收，以及实际手机和 Safari 仍待候选联测。[Web 与无证书原生本地验收](../../../docs/runbooks/meeting-pilot-web-verification.md)
