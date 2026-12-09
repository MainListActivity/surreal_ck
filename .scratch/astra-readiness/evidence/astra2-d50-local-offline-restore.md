# Astra-2 D50: 本地备份、隔离恢复与独立存证验真

基线 e512d99a871cf3d7c14a4735cdccbf497bdfb23c（#621）。本次手工验收的备份脚本 SHA-256 953e9e4ba70c1199adc76d467e8699d4264fd88cd89a01503fd95f93c3af1080。Mac y（Apple Silicon）、rclone v1.76.0 本地 alias、Python 3.15.2；真实 rclone 写入和读回临时目录。无真实 R2 、云凭据、系统服务或生产读写。此次只验证离线隔离恢复，不证明可附挂到线上、R2 对象锁／权限、备份轮转或 systemd 定时器。

验收输入：由真实 Chrome + LiveKit Egress 生成并已经用独立可信根校验的两轨合成日常会议 TAR（原 A SHA-256 a8fbf5468653183a99ab2a23bd90068046220919548ac9267cb0c8e516165d4d）。生产 EvidenceVault/Ledger 使用临时随机测试密钥重建同一规范化 A 账本和可信根，并用同一源媒体另外封存独立 B。测试投影适配器由更早的可信收据提供根和时间，不连接生产或新数据库。报告中的可信根不取自待验备份或恢复树。所有工作目录与测试密钥在运行后移除。

## 实测（退出码 0）

1. A、B 共 23 个真实信封加密存证对象。备份对象 276,480 字节，SHA-256 e859efdcd7563ac1f6fd70527229896c6f04c98763ca785c9eac38271bcb4dbc；独立 custody receipt SHA-256 bfcfda84a48caefaf53cbf65a6d74e05e9a375d9704e35c09819cb8889b57dca。隔离恢复前后 23/23 密文对象路径和字节都相同；现行来源目录不变。
2. 对恢复的 A 真正解密→产品包导出，恢复 TAR 136,704 字节且与原件逐字节相同。独立运行 verify-meeting-evidence.py，以另一证据来源已持有的可信根 dc3134154a84dcaa0d5e3a7a2fb29f0b9f768b6ce36f1da6094dd6e365660522 验证通过。传输密文完整性没有代替实物验真。
3. 错测试密钥、错独立可信根、修改解密后媒体一字节和修改远端快照一字节均拒绝。错根、媒体篡改、密文快照篡改三项退出码均为 1。
4. 备份后实际使用本地 archive 删除 A：旧未使用下载票与新申请皆 410，有真实 intent。用当前可信状态重放旧备份，隔离恢复树保留删除标记，A 申请仍 410，账本载荷仍不可读，6 个媒体/包载荷位置均为零字节删除占位；旧媒体没有恢复，当前源仍未改动。B 导出逐字节不变，另以 B 自有可信根 dbfb24ddb66f62614de042cf007fea9629248b09bb8d38f26f8cd6e6ed9480fb 独立校验通过，SHA-256 414fca660d913cd3a852952113960671d69a7348738d07562672989b051ec78e。
5. 当前权威树缺失，或当前 A 的已绑定密文根有一字节变化，均拒绝恢复，退出码 1。成功恢复写入新的隔离审查目录和 QUARANTINE-NOT-FOR-SERVING 标记，不覆盖也不重发到运行中的服务。

## 重现

在同时具备候选备份脚本、验收夹具、Bun、Python 3.12+、rclone 与合法合成归档的环境运行：

    python3 server/test/d50-backup-restore-acceptance.py --synthetic-tar /path/to/verified-synthetic-evidence.tar --root <离线预先持有的可信根>

只检查 A/B 真实加密准备及独立解包可附加 --prepare-only。
