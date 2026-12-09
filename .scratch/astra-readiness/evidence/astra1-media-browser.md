# Astra-1 本地容器与真实浏览器 Mesh → SFU 存证验收

2026-12-09 UTC。Apple Silicon Mac 上的 Chrome 158.0.8127.108，使用独立临时 headless profile。采用真实 GuestMeetingScreen、会议控制器、V2/SFU 产品路由和浏览器 LiveKit SDK；夹具只注入合成主持人身份和内存会议状态，声音/视频用浏览器 Web Audio 与 Canvas 生成。独立 rootless Podman pod 包含官方 LiveKit 1.9.9、Track Egress 1.15.0、Redis 7.4.2。不接触生产、既有数据、真实录音或 Cargo。

## 复现

独立 worktree。已缓存依赖可用 pnpm install --offline --frozen-lockfile --ignore-scripts；不用本地源码构建任何容器。三容器共用 pod 网络。LiveKit HTTP 27880、WebRTC TCP 27881、UDP 27882 映射到宿主回环同端口；Redis 6379 不发布。LiveKit node IP 127.0.0.1、webhook 指向 http://host.containers.internal:27990/internal/meeting/sfu/livekit-webhook；Egress 使用同 pod 内 ws://127.0.0.1:27880，挂载与 Bun 看到相同绝对路径的 2770 暂存目录。固定 fixture key 仅出自夹具文件，不是环境凭据。Chrome 路径可用 ASTRA1_CHROME 覆盖。

    # 在 web 目录执行
    pnpm exec vite --config .astra1-media-vite.mjs
    # 在 server 目录执行
    ASTRA1_SPOOL=/absolute/path/to/isolated/spool bun run --no-env-file --preload ./test/setup-env.ts ./test/astra1-daily-media-browser.ts

基线在干净 a9b081988df46176b48634fd0af02f28de34c370（只加入夹具）使用同一命令追加 --mesh-baseline。

## 验收

- 基线退出码 0：真实 Chrome 中访客已获准，两个 Mesh PeerConnections connected，访客收到可用的合成主麦，LiveKit 房间为 0；主持通过 V2 尝试提升返回 403。
- 候选：仍是同一个已入会访客及原 Mesh 会话。主持发起提升后，真实主客控制器都 ACK，旧两条 P2P 连接关闭。实际录制告知展示时，Chrome 的 media_credentials 请求计数及访客设备采集计数均为 0。旧 poll_offers 409；持有有效访客连接但未确认告知，media_credentials 返回 403 meeting-recording-consent-required。
- 点实际告知按钮后通过产品 WebSocket 信令连接实际 LiveKit，访客点开麦/摄像头；签名 webhook 把两条轨道归给合成访客姓名「访客晨星」。主持通过产品请求 stop，实际两条 Track Egress 到达 COMPLETE。测试解码实际原始轨，并用已知声调与颜色验证内容。
- 不包含最终归档入库/签章、D47 按段清理、跨网络 TURN、真实设备或生产验证。浏览器为同进程内各自真实的 WebRTC 连接，非跨设备网络测试。勿用两条原始轨各自时长推断 A/V 对齐。

## 精确代码及输出

候选 d2a3672b47cc4d5c801af388b776a714469a6623（服务端 eeaa9902fb53fb7c6d50830888a375f4e1d8f6f8，Web 原提交 e7124b7521aed3d7443259547ddc35203b1c264c）。隔离 worktree 的候选产品文件与此组合逐字节匹配。候选最终重跑退出码 0，并测得旧 ICE 409。

- LiveKit server v1.9.9 arm64 镜像 digest：sha256:791e284d485b15a84d6b8580adce442b6e02ae99da5b7f0f688169c0712bb7a6。
- LiveKit Egress v1.15.0 arm64 镜像 digest：sha256:4cb248a5d95c52f2f2fd57c632164b5b84dfa9638f7a7ddf5384b642ae37846f。
- Redis 7.4.2-alpine arm64 镜像 digest：sha256:90cac51530a49aaa42eaf65712e84005677a0c44191e721e2de756927031fb9d。
- 访客麦克风 TR_AMNPden36Ur5jZ / Egress EG_CEiNQA8ziVLB：Opus/Ogg，60,925 字节，3.7065 s；解码得 59,200 个 16 kHz PCM 样本，733 Hz 能量比例 0.993993。文件 SHA-256 95e8c53a781b155da562d81aca6922207293d88ebe1c8fddfd9a99db3f8fa637。
- 访客摄像头 TR_VCNbxYAFnkjJcQ / Egress EG_4qJB3ZjkvyUz：VP8/WebM，4,505 字节，320×180，3.498 s；解码至少 18 帧青绿、18 帧洋红。文件 SHA-256 f9fbf8cc1617b86a509de73359d7cf801137992bd01cedb0903a114104e5a731。

合成样本留在本机，未对外上传。文档不含邀请、会议票、cookie 或用户身份数据。
