# SurrealDB 计算节点蓝绿切换

本流程只更新 SurrealDB 计算进程（镜像、启动参数或重启），不升级 PD/TiKV，不变更 feature level，不在重叠期执行破坏性 DDL、配额策略变更或 `REBUILD QUOTA`。存储拓扑与成本见 [PD / TiKV 存储高可用](surrealdb-storage-ha.md)。

## **仅一次：现网 `.5` → bridge（有计划中断）**

老版本不能转发或接收跨节点 LIVE 通知。由 tomas 在批准的演练窗口、人为协调停止测试流量后执行；不要将两个版本作为双写节点重叠，不承诺旧连接不断开或历史通知补发。

1. 核对并保留当前镜像 digest、参数、systemd 单元和 Caddy 路由回退版本；按 [原生配额发布 Runbook](native-quota-release-cutover.md) 核验 bridge 的签名凭据、TiKV 兼容和可恢复快照。没有经过验收的 bridge 镜像则不开始。
2. 停止旧计算单元并更换为 bridge；保持原 TiKV、PD、启动权限及写栅栏设置。需要改造稳定入口时，在同一维护窗口内将计算进程移到独立蓝色环回端口，并让 Caddy 接管 origin 的 `127.0.0.1:8000`。这一步不能与还占用 `:8000` 的老单元同时绑定。
3. 确认 bridge 的 `/ready` 与 `/health` 都返回 200，再启用浏览器与 origin 流量。验证 WSS 鉴权、业务读写、LIVE 重新登记、配额和备份/维护调用。失败时停止 bridge，恢复原路由与单元，按原生配额 Runbook 的镜像兼容和快照门禁回退，不能盲目启动旧二进制读取升级后的格式。
4. 记录一次性中断和回退记录。此路径不属于下节零停机验收，也不用于后续 bridge → bridge+1。

## 常规更新：bridge → bridge+1

**准入**：用真实 TiKV 跑过将要部署的两个 build 和同款客户端；必须有 `peerDelivered=true`、`errors=[]`、`missing=[]`，数据库写入量与两端原生配额计数一致。未得到结果前不要运行本流程。另需确认两个 SurrealDB 的 CPU、内存及 TiKV 峰值余量、备份可用、两端均启用跨节点 LIVE 与写栅栏 drain、禁用 TiKV sole catalog writer。

1. 蓝绿分别使用独立的 Podman 容器、systemd 单元和环回端口（例如蓝 `127.0.0.1:18000`，绿 `127.0.0.1:18001`）；只挂载同一个 TiKV，不共享容器名、PID 文件或本地数据目录。按发布 receipt 固定两色镜像 digest；保留旧色单元和回退 digest。
2. 启动绿，等绿的 `/ready`、`/health` 与 Native Quota capability 探测成功，核对直连绿的读写与双向 LIVE。绿不就绪时不改路由。
3. 调用主机持有的 Caddy 切流钩子，一次更新公网 WSS 及 origin 新连接的目标，验证新连接落绿；之后才启动蓝的 drain。蓝 drain 时 `/ready` 和 `/health` 应返回 503，`/status` 仍返回 200。持续检查蓝的存量连接迁移、双向 LIVE、错误和配额计数。
4. 只有旧色存量连接、在途写入及待投递通知均已排空才停旧单元。达到等待上限不强制停，保留旧色运行，由执行人判断继续等待或回退。不要把 Caddy reload 成功、`/health=503` 或一时的连接数为零当成已排空。
5. 回退时，先取消旧色 drain（若已停，先以原 digest 启动），并验证旧色就绪；把两个入口的新流量一起切回旧色，再 drain 并等待新色排空。若镜像或 schema 已不兼容，不用旧镜像直接读新数据，走快照恢复流程。

### 主机脚本

安装 `scripts/deploy/surrealdb-bg@.service` 到 systemd 的单元目录，按蓝/绿分别填写 `/etc/surrealdb/blue-green/<色>.unit.env` 中的 `SURREAL_BG_IMAGE`（已验证 receipt 的 digest 引用）、`SURREAL_BG_MEMORY`（例如 `6144m`）、`SURREAL_BG_PORT`（蓝 18000、绿 18001）和 `SURREAL_BG_STORAGE`（沿用 TiKV endpoint）。用只可由部署服务读取的 `<色>.container.env` 沿用现有容器配置；两色 `SURREAL_LIVE_PEER_KEY` 必须相同，用 32 字节随机值的 64 位十六进制编码，不提交、不输出。此版本只接受本机 IPv4 环回地址作为 peer。执行 `systemctl daemon-reload`。

用模式为 `0600` 的 `/etc/surrealdb/drain.netrc` 为 `127.0.0.1` 配置 root drain 凭据。脚本用 `jq`、`curl`、`flock`、`systemctl`，默认钩子为 `/usr/local/sbin/surrealdb-caddy-switch`；可用 `SURREAL_BG_CADDY_HOOK` 指定可信的绝对路径。钩子须支持：

- `current`：只有两个入口均确认同一接流色时才输出 `blue` 或 `green`。
- `switch <色> <环回 URL>`：一起切换两个入口，并保留升级前建立的 WS；失败必须非零退出。
- `drained <色> <环回 URL>`：只有该色无存量代理连接和在途请求时才返回 0。无法获取数据时失败，不允许用永远返回 0 的空钩子。

切至绿：`bash scripts/deploy/surrealdb-blue-green.sh switch green`。核验业务与排空后：`bash scripts/deploy/surrealdb-blue-green.sh stop blue`。回退至蓝：`bash scripts/deploy/surrealdb-blue-green.sh rollback blue`，之后按同一标准停止绿。仓库不提供 Caddyfile 或一个未经现场配置验证就改代理的钩子。

Origin 迁移执行器异常退出会留下 `_system_startup_lease:current`。没有自动过期接管：旧执行器可能还有在途 DDL。确认原执行器及其迁移请求已彻底停止、检查 schema 检查点和日志后，才手工按记录的 owner 清理租约并重启 origin；不要仅凭租约年龄删除。

重叠运行的 origin 必须使用同一个 `CONTENT_PUBLISHER_SECRET`，并都支持由该密钥派生的投影凭据。首次更新 origin 到这个版本时，旧进程无法续签已被新进程替换的随机投影凭据；不要让两代 origin 长时间并存，也不要在切换期间轮换密钥。

## Caddy 与 dbe 接口约定

- 公网 `data.maplayer.top` 的 TLS/WSS `/rpc` 和 origin 稳定入口 `127.0.0.1:8000` 必须同时指向同一接流色。蓝绿后端端口只绑定环回；内部管理和 peer 路径不经公网代理。备份、维护栅栏及监控中所有固定指向 `:8000` 的调用都需在演练中核对。
- 主动健康检查使用 **`GET /health`**：仅将 **200** 视为可接新流量，**503** 视为启动未就绪或 drain，不表示进程退出，也不撤销已有流。SurrealDB 的后端检查应将启动 readiness 与健康、drain 一起纳入路由准入（在切换钩子前至少同时探测 `/ready` 与 `/health`）；进程存活探针单独使用 `/status`。dbe 的 origin 也应返回相同的 200/503 准入语义。
- 钩子应原子更新两个入口，保留升级后的现存 WS，禁止把 reload 做成旧连接的强制关闭。验证 Caddy 的长连接保留时间覆盖 drain 与客户端迁移预算；如无法保证，停止验收，不能靠重连快照把丢事件记作通过。
- 客户端先建立并认证新连接、重新注册 LIVE，再停止旧连接；若旧连接先断，使用既有重连与快照补拉，且这次切换不能记作零丢事件。没有完成客户端切换、待投递探测或真实 TiKV 验收前，不将该流程用于生产。
- 两色都必须支持稳定 LIVE 事件 ID；保留 WebSocket `/rpc?live_event_ids=1` 的查询参数。Web 只按事件 ID 去重，不按记录内容去重。
- Origin 切换到新连接后，旧池仍服务已借出的独占会话和在途 RPC。等待超过 30 秒会记录超时，但不会强制关闭旧池；在旧色归零前不要停旧节点。
