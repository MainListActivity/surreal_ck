# 主机配置加密备份（host-config-backup）

重建必需的 A/B 类文件每日加密异地备份。设计细节见主机重建操作单。

## 与现有数据库备份监控的非干扰证明（item 7）

1. **对象名不误认**：`sck-backup-monitor`（backup-monitor.py）用完整匹配正则
   `surrealdb-([0-9]{8}T[0-9]{12}Z)\.cms`（带微秒 12 位）筛选数据库备份对象；
   本任务对象名 `host-config-%Y%m%dT%H%M%SZ.cms`（无微秒、前缀不同）**不匹配该正则**，
   不会被误认为数据库备份，也不会影响其新鲜度判断。
2. **回执不混淆**：监控筛选回执时同样先按对象名正则匹配，host-config 回执被跳过；
   反之类推——host-config 回执文件名也不含 `surrealdb-` 前缀。
3. **前缀隔离**：对象上传独立前缀 `host-config/`；数据库备份在 `surrealdb/`。
   桶保留策略按前缀设置（35 天）——**安装时需在对象存储控制台为 `host-config` 前缀
   加同样的生命周期规则**，这不属于脚本能力（操作单注明）。
4. **无删除路径**：仓库内无任何脚本按前缀清理异地对象（保留由桶生命周期负责），
   因此 host-config 对象不会被任何清理任务删除；数据库备份的清理也不触及该前缀。
   验证命令：`grep -rn "delete" scripts/deploy/backup-monitor.py scripts/deploy/backup-window/`——无异地对象删除逻辑。

## 安装（维护者在主机执行）

```bash
install -m 755 sck-host-config-backup.py /opt/surreal-ck-backup/
install -m 644 host-config-whitelist.txt /opt/surreal-ck-backup/
install -m 644 surreal-ck-host-config-backup.service surreal-ck-host-config-backup.timer \
  surreal-ck-host-config-drift.service surreal-ck-host-config-drift.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now surreal-ck-host-config-backup.timer surreal-ck-host-config-drift.timer
# 对象存储控制台：host-config 前缀加 35 天生命周期
# 首次手动验证：systemctl start surreal-ck-host-config-backup.service
```

## schema 符合性扫描（sck-schema-conformance.py）

只读、限速、id 游标分页、可中断续跑。生产量级实测推算的请求数：
- 每表：1 次 INFO TABLE + 1 次合并类型计数 + ceil(行数/200) 次游标扫描
- 6900 表 × 2 + 39 万行 ÷ 200 ≈ **1.6 万请求**；限速 4/秒约 **70 分钟**（另有超 2 秒自动降速与 2 小时总时长上限）

覆盖边界（如实）：ASSERT 只求值备案、record 不验目标表、array 元素类型不递归、嵌套字段 a.b / tags[*] 计入 fields_unchecked。

## 「真实导出试导入」路线评估（item 6）

**结论：可行，且它验证的是「能不能恢复」本身，比静态扫描更接近真实风险——建议作为独立的定期验证，扫描留作日常预警。**

- 依据：整机重建演练已实证导出→加密→解密→导入全链在隔离实例可行（4 分钟数据层）。
  试导入不需要等整机灾难：起第二个单机实例（rocksdb 或独立 tikv 命名空间），
  把每日备份直接 restore 进去，记录每库成败与失败语句类别。
- 它比扫描多验证的：导出格式本身可解析、多语句事务边界、quota 重建、access 密钥轮换分支。
  扫描比它多的：逐字段定位（试导入只知道哪条语句失败）、无恢复环境也能跑。
- 成本：恢复一个全量副本的存储与算力；390k 行规模估 10 分钟内。
  建议频率：每周一次而非每日；每日仍用扫描预警。
- 风险：试导入目标的凭证与网络隔离必须严格（fork 参数隔离已内建 --confirm-isolated-target）。
