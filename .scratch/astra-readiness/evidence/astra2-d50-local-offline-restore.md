# Astra-2 D50: 本地备份、隔离恢复与独立存证验真

基线 e512d99a871cf3d7c14a4735cdccbf497bdfb23c（#621）。实际检查并运行候选 5d58aba0dd0f51c3b936ba29aff17460fa0d0f53 的脚本，SHA-256 d378c5c61597368f44bf499741dd84dc7d3362cdb7159f7dda98401fa29aa211。Mac y（Apple Silicon）、rclone v1.76.0 本地 alias、Python 3.15.2；真实 rclone 写入和读回临时目录。无真实 R2 、云凭据、系统服务或生产读写。此次只验证离线隔离恢复，不证明可附挂到线上、R2 对象锁／权限、备份轮转或 systemd 定时器。

验收输入：由真实 Chrome + LiveKit Egress 生成并已经用独立可信根校验的两轨合成日常会议 TAR（原 A SHA-256 a8fbf5468653183a99ab2a23bd90068046220919548ac9267cb0c8e516165d4d）。生产 EvidenceVault/Ledger 使用临时随机测试密钥重建同一规范化 A 账本和可信根，并用同一源媒体另外封存独立 B。测试投影适配器由更早的可信收据提供根和时间，不连接生产或新数据库。报告中的可信根不取自待验备份或恢复树。所有工作目录与测试密钥在运行后移除。

## 实测（退出码 0）

1. A、B 共 23 个真实信封加密存证对象。备份对象 296,960 字节，SHA-256 5e7f125a9052f128cfa38a0b3f710b2ac8397cd3b283d842520b15233dd25996；独立 custody receipt SHA-256 5dbbe40175c975c2a06565906912756e638163fb08a093bca8ed281f1189c446。隔离恢复前后 23/23 密文对象路径和字节都相同；现行来源目录不变。
2. 对恢复的 A 真正解密→产品包导出，恢复 TAR 136,704 字节且与原件逐字节相同。独立运行 verify-meeting-evidence.py，以另一证据来源已持有的可信根 dc3134154a84dcaa0d5e3a7a2fb29f0b9f768b6ce36f1da6094dd6e365660522 验证通过。传输密文完整性没有代替实物验真。
3. 错测试密钥、错独立可信根、修改解密后媒体一字节和修改远端快照一字节均拒绝。错根、媒体篡改、密文快照篡改三项退出码均为 1。
4. 备份后实际使用本地 archive 删除 A：旧未使用下载票与新申请皆 410，有真实 intent。用当前可信状态重放旧备份，隔离恢复树保留删除标记，A 申请仍 410，账本载荷仍不可读，6 个媒体/包载荷位置均为零字节删除占位；旧媒体没有恢复，当前源仍未改动。B 导出逐字节不变，另以 B 自有可信根 c4b39a6567389f0fc8e21d97e10ef33416f4bb737f01f1bba002527716ce4c5d 独立校验通过，SHA-256 5e59c9dc95dbb82a088c5fb5c4f893ef2e38844de2d9f258e324a364ac7a5574。
5. 当前权威树缺失，或当前 A 的已绑定密文根有一字节变化，均拒绝恢复，退出码 1。成功恢复写入新的隔离审查目录和 QUARANTINE-NOT-FOR-SERVING 标记，不覆盖也不重发到运行中的服务。

6. 删除后第二次实做备份，产出独立 custody fence，绑定真实的加密删除意图（第二份快照 SHA-256 80753dcd5a8e7f0cc4bed3698ffff6eec91d0e9dfde6e9f6fa8b5c119c203d6f）。尝试重新使用删除前的卷，无论恢复还是新建快照均因该 fence 被拒绝，退出码 1；没有改动现行源和 fence。
7. 删除所有测试源卷副本，模拟整盘丢失后运行 `stage-loss`。仅得到 BLOCKED-ciphertext.tar 与 BLOCKED-NO-CURRENT-DELETION-AUTHORITY，没有 v1 树和可信根。A 的原快照 6 个非空载荷均变为零字节，B 密文不变。产品 archive 无法以该目录导出 B，退出码 1，未产生下载文件。BLOCKED TAR SHA-256 402f4563a13d1adeec70bda2b9f2f565a217da252aa15cbf5ea791ae98fe9d8c。模拟 36 日收据专门在 35 日恢复时间门禁被拒，退出码 1；这不是云对象 TTL 实测。

## 重现

在同时具备候选备份脚本、验收夹具、Bun、Python 3.12+、rclone 与合法合成归档的环境运行：

    python3 server/test/d50-backup-restore-acceptance.py --synthetic-tar /path/to/verified-synthetic-evidence.tar --root <离线预先持有的可信根>

只检查 A/B 真实加密准备及独立解包可附加 --prepare-only。
