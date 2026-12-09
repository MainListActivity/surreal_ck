Status: ready-for-human

# 07 · 私有受控 SFU 媒体平面与大规模大会承载

**目标**：引入公司自托管的私有 SFU 媒体服务，突破纯 P2P Mesh 的 6–8 人上限，让 10–200+ 人的正式外部会议（如债权人会议）在手机和桌面浏览器上都能低流量、低卡顿稳定运行，且媒体流始终留在公司受控主机，不经过第三方公有会议云。

## 范围

1. **私有 SFU 部署与受控接入**：按 `01` ADR 选型（如自托管 LiveKit / mediasoup）部署单实例私有 SFU；日常会议默认关闭录制，正式存证会议仅开放轻量轨道直录（Track Egress，严禁在业务库主 VPS 上直接跑高 CPU 无头浏览器实时合成转码）；严格限制管理 API 仅允许 Bun origin 内网访问；在 `company-landscape.json` 按规程登记服务与端口。
2. **短时房间令牌签发与回收**：Bun origin 按会议场次和参会角色（主持人 / 发言人 / 只听参会人）签发最小权限短期 SFU token；支持服务端主动调用 SFU API 踢出指定参会人、强制关闭其音视频轨道与销毁房间。
3. **自动拓扑选择与移动端省流**：正式外部会议默认走私有 SFU；日常会议人数超过阈值（如 > 4 人）或创建时指定大会模式直接走 SFU；移动端默认仅订阅当前发言人音频 + 屏幕共享画面，提供一键「纯音频省流模式」与弱网断线自动重连。
4. **容量与降级验证**：实测单台受控主机承载上限（明确 CPU/带宽水线），超容量上限时拒绝新建大会并给出明确中文提示，不拖垮同一主机上的业务库或源站服务。

## 非目标

- 不接入任何第三方公有云音视频 SaaS；第一阶段不做多地域 SFU 集群（单机实测容量并给出明确上限，超出再按需扩容）。

## 独立验收标准

- [ ] 私有 SFU 启动后，管理端口仅对本机/内网可达；客户端无法绕过 Bun origin 自签令牌加入任意房间（负例测试覆盖）。 **待 QA 登录态核验**：隔离签发边界有测试。由有权限的候选运维出具管理端口监听/防火墙审阅回执，确认仅本机或内网可达；勿扫描生产。（[#310](https://github.com/MainListActivity/surreal_ck/pull/310)、[#320](https://github.com/MainListActivity/surreal_ck/pull/320)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）
- [x] 只听角色（listener）令牌在 SFU 侧强制禁止发布音频/视频/共享轨道，即使客户端直接请求发布亦被隔离实例上的真实 LiveKit 拒绝。
- [ ] 服务端执行踢人或结束房间后，被踢端在 SFU 媒体平面立即断流，不可凭旧 token 重连。 **待 QA 登录态核验**：在隔离 QA 房间分别移出与散会；比对服务端时间、SFU 离场事件、端上媒体停止，并从既有授权测试取旧凭据拒绝回执。（[#310](https://github.com/MainListActivity/surreal_ck/pull/310)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）
- [ ] 模拟 30+ 并发参会连接（1 路主持人音视频 + 1 路屏幕共享 + 29+ 路订阅接收）持续 15 分钟压测，记录主机 CPU、内存、带宽占用及丢包/恢复表现，证明不影响同期 Hono API 健康。 **待 QA 登录态核验**：仅在专用目标规格实例按 meeting-sfu 手册配置 31 席；基线与 15 分钟负载并列记录 CPU、RSS、带宽、丢包、恢复和同期 Hono 延迟。生产单房 15 席，不能放宽。（[#310](https://github.com/MainListActivity/surreal_ck/pull/310)、[#320](https://github.com/MainListActivity/surreal_ck/pull/320)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）
- [ ] 手机端浏览器支持一键切换纯音频省流模式，切网（Wi-Fi ↔ 4G）后自动重连且无需重新核验身份。 **待 QA 登录态核验**：真实手机进入隔离会议、一键切纯音频，Wi-Fi 切蜂窝再切回，记录媒体恢复和无二次核验。（[#310](https://github.com/MainListActivity/surreal_ck/pull/310)、[#344](https://github.com/MainListActivity/surreal_ck/pull/344)）

**依赖**：`01`、`04`、`05`。  
**验证方式**：SFU 权限负例测试 + 自动化并发模拟压测报告 + 真实手机浏览器切网实测。

## 本轮证据

- 私有 LiveKit、按场限权、移出/散会和移动端纯音频选择已合入。隔离真实 LiveKit 覆盖签发校验、伪造/跨工作区拒绝、禁发轨道、旧凭据重放、信令关闭和超席位拒绝。房间管理口公网不可达仍需在获准候选环境复核。[PR #310](https://github.com/MainListActivity/surreal_ck/pull/310) · [PR #320](https://github.com/MainListActivity/surreal_ck/pull/320) · [部署与容量手册](../../../docs/runbooks/meeting-sfu.md)
- 单房当前部署配置为最多 15 席、实例总预留 30 席。待隔离目标规格实例 30+ 连接持续 15 分钟的 CPU/RSS、出网、丢包、恢复及同期 Hono 健康对照，另待手机 Wi-Fi ↔ 蜂窝网重连与纯音频实测，以及真实媒体断流计时。没有生产压测回执。

## Comments

- 2026-11-28 本地验收。三个独立外部 Chrome 上下文在隔离 LiveKit 同时接入。测到真实 RTP 和只听权限，媒体 JWT 的工作区拒绝已复核。保持单场 15 席设置，30+ 并发容量、部署管理口可达性和手机跨网仍待测。[Web 与无证书原生本地验收](../../../docs/runbooks/meeting-pilot-web-verification.md)
