# Astra-1 晚入场 | 真实 Chrome 与 LiveKit Track Egress

2026-12-09 UTC，产品快照 343ed6db50c395d8a54594b7ea473fbf36e62224。与已入场访客原始收据分开。隔离测试启动同款 Chrome、LiveKit 1.9.9、Track Egress 1.15.0、Redis 7.4.2 rootless pod。受验的产品文件与提交逐字节对照，真实 Svelte 访客界面、V2/SFU HTTP/WebSocket、签名 webhook 与 Egress 路径不替换。身份、内存会议状态、麦克风/视频输入均为夹具。使用原收据的命令追加 --late-admission，退出码 0。

- 第一个 Chrome profile 的访客原先已经用 Mesh 收到音频。启动录制、关闭旧 Mesh 后，才在第二个独立 Chrome profile 提交不同名字「晚入访客北辰」。等待中隐式取票请求 0、设备采集 0、PeerConnection 0；主动向真实服务端恶意预取带 consent 的票，403。
- 主持实际 API 接纳后，第二个浏览器仍在 SFU generation 1、录制继续，无回退 Mesh。页面显示录制告知，未自动取票、采集设备或建立 PeerConnection；用已获准连接请求无 consent 票，服务端准确拒绝 403 meeting-recording-consent-required。
- 点击实际告知、麦克风与摄像头按钮，签名 webhook 将两条不同轨道绑定晚入合成访客名。主持停止录制后，两条 Track Egress 都达到 COMPLETE。数据是录制后的文件解码结果，不是 SDK 或 UI 占位。
- 晚入音频 TR_AMEeeuUfbVcm4Q / EG_PbtvdMTeAhH7：Opus/Ogg 63,681 字节、3.8865 秒、解码 62,080 个 16 kHz PCM 样本，887 Hz 的能量比例 0.993738。SHA-256 bb971b7510c605e54751734f982b208ec80f8cda9c7ba1f15ff2a548fe5037f7。
- 晚入视频 TR_VCLDD4phmE5ySg / EG_aDgdERqqa2DM：VP8/WebM 4,681 字节、320×180、3.677 秒；解码 38 帧琥珀、37 帧蓝色。SHA-256 595c660bda23804c610aec2b6bfccba1fdada15a7ef54df62fdbf55e86745bd6。

保留两条合成媒体本地副本，测试应用、临时 Chrome、暂存目录和三个测试容器均清理。未跑生产、设备权限、跨网络 TURN、录制封存/D47 清理；不以两个原始轨道的独立时长主张同步。没有真实账号、凭据、邀请或 cookie 被写入此收据或对外发送。
