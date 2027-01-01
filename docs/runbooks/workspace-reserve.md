# SaaS 工作区备用池

仅生产 SaaS 启用。设置 `WORKSPACE_RESERVE_ENABLED=off` 并重启可停止补充和新认领，已认领请求仍按持久化阶段续跑。已有工作区的迁移器不变。

## 生命周期

1. 后台竞争 `_system.workspace_reserve:builder`。备用池目标 10 个，ready 数降至 8 个时启动补池，一次只建一个，直到恢复到 10 个。每个迁移事务核对物理 ID、随机注释、租约和无业务登记。无用户、无访问方式、无 API、无配额。每个索引经 INFO FOR INDEX 确认 ready，写库内完成标记、换成 ready 登记。
2. 仅查当前模板版本。事务核对物理归属、库内版本、完成标记、用户和入口，消费标记与登记并创建 provisioning 工作区。并发落败者改试下一库或按原流程新建。
3. 认领后才绑定计费与权益，登记原生配额并验证可信账本，恢复 ACCESS 和 API 与清除 provisioning_pool_version 同事务。其后走增量、模板包、首位用户、成员索引及激活。重启由原操作接管过期租约，按该字段与 schema_version 检查点续跑，绝不回池。
4. 每次补池前核对目录。超过 10 分钟未更新的构建、过期版本仅在登记、物理身份一致且无工作区时销毁。恢复后缺登记、物理身份失配、缺完成标记的库隔离并补建，不按名称删除。核验日志中 unregistered database quarantined 的库时，须另查备份和工作区归属。
5. 查看日志 `[reserve]` 的 inventory、claim、quota rebuild、access installed 和 ready。连续空池 30 分钟发送公司告警，恢复入池后复位。

## 全库任务边界

|任务或入口|筛选和处理|
|---|---|
|每日备份、surrealdb-upgrade、surrealdb-tikv-transfer|按物理目录完整保留，恢复后执行上述登记核验|
|surrealdb-latency-probe|物理目录与 active 工作区取交集|
|migration-runner、schema-drift-cli、reconciler|业务 workspace 登记驱动。备用库由补池任务独立换版|
|provisioning-convergence、邀请恢复、试用任务|按开通记录、邀请、试用申请续跑，认领前没有记录|
|native-meeting-gc、虚拟员工服务和运行时、办公室监督|从业务工作区或其成员出发，不启动备用库任务|
|funnel 聚合、activation-summary、运营统计、rollout|以工作区登记或归属为范围，无备用库样本|
|quota-migration、lifecycle-sweep、native-audit-sweep、配额控制台|以工作区、订阅或投影为入口，无备用库配额登记|
|Paddle 对账、产品回填、product-entitlement、entitlement-patrol|按工作区和计费关联查询，认领前没有计费关联|
|AI 额度、托管转写计量、法律计费|按工作区或权益关联查询，认领前无账项|
|claims-portal、附件对账、claims-retention-plan、hosted-retention|通过业务工作区或已登记业务对象定位库|
|测试主体 reaper、test-kit 补登记及清理|按测试主体、创建者或邀请关联，备用库没有这些归属|
|用户数量限制、套餐、工作区列表与身份分发|按业务 workspace、订阅或 user_workspace_index 计算，认领前均为空|

## 容量与排队

按一次补库周期内连续 8 个请求、满池额外留 2 个位置估算，消耗 2 个就启动补池。模板 126 在本地 fork 的 RocksDB 临时实例逐个构建，每库 129 表、138 个索引，逻辑导出约 333 KiB。由 5 增至 10 个时，含日志的实例目录增加约 14.4 MiB。此值不能代替 TiKV 物理用量，需另计副本、历史版本、压缩和全库备份。额外 5 个的补池耗时约为单库构建耗时的 5 倍，空池到满池约为 10 倍，另计前台或备份暂停。调整目标不会增加后台并发数。降低目标时停止新建，超出目标的有效库存自然消耗。

自助试用每个正式进程最多同时交付两项，对齐现有两个模板槽。领取串行，任务各自续租，原生配额排空和模板写入仍受跨进程写入门约束。队列估时仅指等到开始处理，按前方任务和运行中阶段估计，重试和备份可能使等待更长。

## 前台优先

单正式 origin 进程用请求计数覆盖配额、排队、模板和成员激活。有人在开通时不启动新的补池任务，在建库在迁移事务边界暂停，已有事务不强制取消。前台连续繁忙最多暂停 5 分钟，之后在下一个事务边界继续补池，避免池子长期为空。暂停时每分钟续租并检查空池告警。最后一个请求退出后继续原构建，ready 日志中 ms 包含暂停时间，pausedMs 单列让行时间。若将来改成多进程同时接流量，需把前台计数切换为跨进程协调。

补池失败不会阻塞前台开通，任务每 15 秒自动重试，并写入公司系统 `ops_alert`（键为 `workspace-reserve-refill-failed`，首次失败告警一次，持续失败最多每 30 分钟一条；补池成功后用 `workspace-reserve-refill-recovered` 告警一次，不发送老板告警）。正式备份由 `surrealdb-offsite-backup.service` 创建的 `/run/surreal-ck-backup` 运行目录识别，备份期间补池暂停，结束后自动恢复。该目录不可见或权限错误时仍按备份进行处理，需由主机维护确认运行目录可见。

池空后到达的请求仍独立走原有流程，不等待补池。连续提交期间可能出现连续回退。额外用户按原来的两个模板槽排队，前台优先只消除后台写入竞争，不能保证每个请求都在 10 秒内完成。

## 长尾排查和正式备份

正式单元 surrealdb-offsite-backup.service 为 oneshot，可能在整个导出期间处于 activating。以 systemd 创建和回收的 /run/surreal-ck-backup 为信号，不按定时器时刻猜测，也不覆盖单元外的手工导出。在 origin 的服务账号及挂载命名空间内确认 /run 可搜索，核对启动日志 backup visibility 和主机 RuntimeDirectory、RuntimeDirectoryPreserve。目录本身 0700 不妨碍 stat 目录项。若主机未采用此配置，须由主机维护人设置 RuntimeDirectory=surreal-ck-backup、RuntimeDirectoryPreserve=no，并让 origin 可见父目录。访问报错时暂停后台，目录不可见但返回 ENOENT 时无法与未运行区分，须在真实备份期间交叉核对。补池在事务边界暂停，保留续租和空池告警，前台不等待。inventory 仅在首次、数量变化或距上次记录满十五分钟时输出。

新库模板按本次开通实测耗时更新每条 DDL 的估值。初始常态 110ms，备份期间至少 260ms，另留 500ms 固定开销，每个合批预算 10 秒。不可拆的单版本独立执行，可能超过预算。客户端超时后先核对持久检查点。recovered 表示已提交，split 表示已用围栏排除迟到提交，改为两半分别提交。进度按已安装版本计算，剩余秒数仅估算模板阶段。索引异步构建后须逐批确认 ready，恢复时复查目录。查询错误按 error、durationMs 定位，SQL 中的 THROW 文本不能作为围栏丢失证据。

邀请从开始执行建号任务、自助试用从开始登记申请起暂停补池，直到对应任务结束。收到 processing 后任务仍在运行，重复请求不释放原任务的计数。仅建账号的 trialReady 不占用前台开通计数。

saga completed 记录五段互不重叠的耗时。reserveMs 包含候选预读和认领（claim 是其子集），sourceMs 为套餐与订阅来源，entitlementMs 为权益、投影和物理库确认，nativeMs 为原生配额核验及必要的安装与重建，writebackMs 为配额结果和阶段回写。backup changed 为 origin 观察到的运行目录状态变化，非主机的精确起止时间。用 refill started、refill resumed 和 ready 的库名关联构建，核对备份期间是否有新启动或续建。

## 告警补投与重启核对

空池告警投递和补库各自运行。投递失败不占去重窗口，默认每 15 秒检查待投通知。补池故障和恢复按顺序发往公司系统，恢复仅表示补库重新成功或库存已达到目标。若出现 `[reserve] company alert pending retry`，检查公司系统出口配置、认证和网络，并核对公司库是否收到相应键。发送成功不代表工单已处理。

**待补投队列只在进程内，重启后会丢失，包括尚未送达的恢复通知。** 空池的起点和确认标记单独保存在 `_system.workspace_reserve_monitor:pool`，持续空池可再次检查。其他持续故障重启后重新计时。重启前后请对照最近一次失败、ready、inventory 日志和公司告警，缺失时人工登记或更新原工单，不要仅凭没有新告警判断恢复。

以下情况连续观察到 30 分钟后，各发一次公司告警，确认恢复后重新计时。

| 键 | 核对操作 |
| --- | --- |
| `workspace-reserve-conflict` | 核对补池事务冲突和最近一次 ready。前台让行、其他构建者占用本身不算写冲突。 |
| `workspace-reserve-unregistered` | 查物理标识、登记、备份恢复记录和实际归属，未核清前保持隔离。 |
| `workspace-reserve-backup` | 以服务账号核对运行目录的可见性。正常可见且备份正在运行不触发此告警。 |
