# 会议 QA：可重复运行的只读检查与剩余现场步骤

基线为 #613。以下不改变 M02–M13 的验收勾选。浏览器夹具使用真实 Svelte 构建，会议、角色、服务端回包均为合成数据；没有通话、没有真实入场，也没有证实生产存储和权限。实测样本缺失显示 **skipped**，不记通过。

## 运行入口

在仓库安装现有锁文件依赖与 Playwright Chromium 后，从 `web/` 执行（不需要登录、邀请链接或 QA_* 凭据）。建议临时输出目录，避免覆盖已跟踪的历史结果。

```sh
# 纯隔离：真实 Web 组件 + 假会话；所有浏览器请求在本地接管，WebSocket 不连接服务器
node_modules/.bin/playwright test --config e2e/prod-qa/playwright.config.ts --output="$(mktemp -d)" fixture-selftest/meeting

# 可选匿名线上前置检查：仅两个固定 HTTPS URL，用无 cookie 的 HTTP 客户端 GET，
# 禁重定向，不执行页面 JS（访客页面直接打开会轮询），不读取或提交账号、访问码、邀请。
node_modules/.bin/playwright test --config e2e/prod-qa/playwright.config.ts --output="$(mktemp -d)" items/anon-meeting-entry

# 只读复算：未提供独立 QA 的同一场实测值时明确跳过。无网络，不回显测值。
node_modules/.bin/playwright test --config e2e/prod-qa/playwright.config.ts --output="$(mktemp -d)" items/meeting-observed-metrics
```

测值按场景独立提供，不用填齐三类。设置 `MEETING_QA_CANDIDATE_SHA` 为相应候选的真实完整 40 位十六进制提交；每组环境变量只收 ASCII 逗号分隔的非负整数毫秒，不收原始 trace、账号、会议 ID、链接或自由文本。记录人另在受控 QA 记录中保存候选、测量方式、场次别名和同场证据。

| 输入 | 固定顺序及判定 |
|---|---|
| `MEETING_QA_SYNC_MS` | Web 看到原生加入、原生看到 Web 加入、Web 看到原生离开、原生看到 Web 结束，各 ≤3000。 |
| `MEETING_QA_EXIT_MS` | 主持人结束后，桌面浏览器、手机系统浏览器、原生端各自达到「已退场且设备释放」的时间，各 ≤3000。 |
| `MEETING_QA_TIMELINE_MS` | 同场签到、重连、屏幕共享、授权发言、表决、结束六类事件：各取服务端事件与对应录像标记的最大绝对误差，各 ≤2000。 |

这些数值仅复算指定阈值，不替代双向互通、媒体内容质量、全部事件覆盖、存储证明或独立审核。不要把合成数值当实测。

## 现有公共框架的接线与限制

- PR 触及 `web/e2e/prod-qa/**` 即触发既有 **Production QA acceptance → fixture-validation**，其 `fixture-selftest` 过滤器已包含本目录对应的会议夹具；PR 不会触发 `qa-acceptance`。未更改 workflow、helpers 或其他条目。
- 目前 `fixture-and-anon`、`all-readonly` 都是显式文件列表，**不会自动发现**新的匿名脚本，dispatch 下拉也无会议选项。`all-including-write` 会枚举 `items/`，不适合为本任务单独运行。需要公共维护者在手选项和安全只读列表加 `anon-meeting-entry`；复算应单列离线作业，不给它帐号或写权限。
- 现有登录 harness 允许可变 base URL，按页面输入框寻找凭据；在真实登录前应锁定应用及每个登录/重定向 IdP origin，校验后方可填凭据。现 workflow 会上传整个 test-results，失败 trace/截图可能含会话或客户内容。先分离匿名无凭据作业，给认证作业配置受限 QA environment，改为白名单结构化证据上传（不含原始浏览器输出），再接公司 QA 登录。**本脚本不调用认证 helper，也不提供生产写入开关。**

## 逐框执行清单

编号后括号是原票验收行（基线 #613），行次可随版本变化。下列动作只交由获准 QA 在公司隔离环境执行；没有证据时保留未勾选。对真实端/媒体的「见到、听到、释放」由对应设备实际观察，不以合成会话代替。

| 票 / 框 | 可执行步骤与还欠的证据 |
|---|---|
| [M02.1](../../../../.scratch/meeting-and-collaboration/issues/02-native-client-ux-shell-v2.md)（行 20） | 干净原生端完成 QA OIDC；核对当前工作区与四模块。 |
| [M02.2](../../../../.scratch/meeting-and-collaboration/issues/02-native-client-ux-shell-v2.md)（行 21） | 逐页检查空会话、未开会与离线状态，记录不该出现的文案和按钮。 |
| [M02.3](../../../../.scratch/meeting-and-collaboration/issues/02-native-client-ux-shell-v2.md)（行 22） | 开关设备再断开网络，记录占用胶囊、离线提示及停用/回收。 |
| [M02.4](../../../../.scratch/meeting-and-collaboration/issues/02-native-client-ux-shell-v2.md)（行 23） | 设置页核对诊断默认折叠，展开后对照指纹、更新门禁和隐私提示。 |
| [M02.5](../../../../.scratch/meeting-and-collaboration/issues/02-native-client-ux-shell-v2.md)（行 24） | 引用目标平台 CI 的单测、headless、check/clippy 回执；配脱敏关键界面观察，不在 Mac 构建。 |
| [M03.1](../../../../.scratch/meeting-and-collaboration/issues/03-native-client-chat-files-prejoin-v2.md)（行 20） | 双端发送同组消息，断线/恢复并确认草稿、重试和文件接收/拒绝/取消。 |
| [M03.2](../../../../.scratch/meeting-and-collaboration/issues/03-native-client-chat-files-prejoin-v2.md)（行 21） | 在两种入会入口拒绝摄像头，做真实音频会话并记录权限弹窗次数。 |
| [M03.3](../../../../.scratch/meeting-and-collaboration/issues/03-native-client-chat-files-prejoin-v2.md)（行 22） | 实机选择/不选择共享源，观察本窗口与全屏共享、停止后的采集指示。 |
| [M03.4](../../../../.scratch/meeting-and-collaboration/issues/03-native-client-chat-files-prejoin-v2.md)（行 23） | 通话切回消息，核对音轨/共享持续，再用迷你条静音、回会、离开。 |
| [M03.5](../../../../.scratch/meeting-and-collaboration/issues/03-native-client-chat-files-prejoin-v2.md)（行 24） | 关联原生 CI 状态机用例及真机复测，不将 Web 夹具当原生证据。 |
| [M04.1](../../../../.scratch/meeting-and-collaboration/issues/04-managed-turn-and-cross-network.md)（行 21） | 由运维复核部署准入/出站限制及现有过期凭据拒绝回执；不扫描、不向受限网段发探测。 |
| [M04.2](../../../../.scratch/meeting-and-collaboration/issues/04-managed-turn-and-cross-network.md)（行 22） | 两种独立网络下开两人、三人真实会议，区分直连与实际选中的 relay，核对音视频和共享。 |
| [M04.3](../../../../.scratch/meeting-and-collaboration/issues/04-managed-turn-and-cross-network.md)（行 23） | 按原生媒体模板保存设备/网络代号、候选类型与通过项，不保存地址、凭据或 SDP。 |
| [M05.1](../../../../.scratch/meeting-and-collaboration/issues/05-web-meeting-client-and-interop.md)（行 21） | Chrome/Safari 与签名原生端按双方向分别建会、入会。 |
| [M05.2](../../../../.scratch/meeting-and-collaboration/issues/05-web-meeting-client-and-interop.md)（行 22） | 核对各向音视频/共享/文本；用 M05 复算四次对端可见延迟。 |
| [M05.3](../../../../.scratch/meeting-and-collaboration/issues/05-web-meeting-client-and-interop.md)（行 23） | 拒摄像头仅开音频；离会和被结束后分别以系统指示确认释放。 |
| [M05.4](../../../../.scratch/meeting-and-collaboration/issues/05-web-meeting-client-and-interop.md)（行 25） | 关联浏览器/组件回归和相同候选的真实原生互通结果。 |
| [M06.1](../../../../.scratch/meeting-and-collaboration/issues/06-external-guest-join-and-waiting-room.md)（行 22） | 匿名 GET 只证外壳；M06 合成夹具验证放行前的准备页与不自动采集。另由主持人实际放行，检查访客及成员双向音视频/共享与会控。 |
| [M07.1](../../../../.scratch/meeting-and-collaboration/issues/07-sfu-private-media-plane.md)（行 20） | 运维以已批准配置与现有审计确认 SFU 管理面隔离、origin 短期准入及过期机制；不探测生产管理口。 |
| [M07.2](../../../../.scratch/meeting-and-collaboration/issues/07-sfu-private-media-plane.md)（行 22） | 隔离房由主持人移除、结束，观察真实客户端媒体停流，复核既有正常拒绝审计。 |
| [M07.3](../../../../.scratch/meeting-and-collaboration/issues/07-sfu-private-media-plane.md)（行 23） | 专用压测环境核对 1 主持媒体、1 共享与 29+ 订阅，持续 15 分钟，记录同期 CPU、带宽、丢包、恢复与 Hono 对照。 |
| [M07.4](../../../../.scratch/meeting-and-collaboration/issues/07-sfu-private-media-plane.md)（行 24） | 真实手机从视频切纯音频，Wi-Fi/移动网切换；观察权限及连续会话。 |
| [M08.1](../../../../.scratch/meeting-and-collaboration/issues/08-roster-verified-external-meeting.md)（行 23） | 匿名 GET 只证外壳；M08 合成已作废页面验证清除片段、不显示提交表单。真实手机和桌面还需核验身份、锁定名称与既有错误/限速回执。 |
| [M08.2](../../../../.scratch/meeting-and-collaboration/issues/08-roster-verified-external-meeting.md)（行 24） | 隔离双浏览器以同一合成参会资格正常登录，观察单活替换；主持人吊销后确认信令与媒体均停止。 |
| [M09.1](../../../../.scratch/meeting-and-collaboration/issues/09-host-order-controls-and-hand-raise.md)（行 22） | 桌面/手机加入，主持人共享时验证两端自动聚焦，普通参会人界面不提供未授权共享。 |
| [M09.2](../../../../.scratch/meeting-and-collaboration/issues/09-host-order-controls-and-hand-raise.md)（行 23） | 主持人结束，三种实际客户端测退出及设备释放，M09 脚本复算最大时限。 |
| [M09.3](../../../../.scratch/meeting-and-collaboration/issues/09-host-order-controls-and-hand-raise.md)（行 24） | 引用现有角色权限回归，在三个已批准合成角色上复核正常 UI 分工与会议回执。 |
| [M11.1](../../../../.scratch/meeting-and-collaboration/issues/11-native-client-release-signing-pipeline.md)（行 23） | 干净设备安装公司签名制品，完成登录、入会与更新；记录签名校验、版本对和清理，不涉及个人账号。 |
| [M13.1](../../../../.scratch/meeting-and-collaboration/issues/13-meeting-recording-and-evidence-bundle.md)（行 31） | M13 合成录制房验证知情框未勾时不申请媒体凭据；实际桌面/手机另验同意、红标、晚入场、停止/中断及默认无落盘。原生名册入口首期不开。 |
| [M13.2](../../../../.scratch/meeting-and-collaboration/issues/13-meeting-recording-and-evidence-bundle.md)（行 32） | 同场完成全部事件、检查 MP4/音轨/水印/签到/议题/表决与异议，M13 复算六类时间轴最大偏差；私有音视频不传到 CI。 |
| [M13.3](../../../../.scratch/meeting-and-collaboration/issues/13-meeting-recording-and-evidence-bundle.md)（行 34） | 由运维提供存储加密/不可公网直连的去标识化回执；隔离包核验三类非管理员拒绝、正式删除二次确认与审计。 |
| [M13.4](../../../../.scratch/meeting-and-collaboration/issues/13-meeting-recording-and-evidence-bundle.md)（行 35） | 专用同规格环境以真实 31 席录制，记录 CPU/内存/IO 与 Hono/DB 对照；不把名册人数或空载健康当成负载结果。 |
