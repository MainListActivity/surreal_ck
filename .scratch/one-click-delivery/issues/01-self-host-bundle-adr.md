Status: done

# 01 · ADR：单租户自部署包形态

**目标**：在 `docs/adr/self-host-bundle.md` 确定自部署包的组成与边界，作为 02–04 的依据。

## 需要定下的内容

1. 组件：Caddy（自动 TLS）+ SurrealDB fork（按 receipt digest）+ server + web 静态资源 + 会议 SFU / TURN；不包含 edge Worker、营销站、ops 控制台。
2. 身份：托管 ma_hono 独立租户（O5）；租户开通、OIDC 客户端注册的接口与失败回滚。
3. AI 与转写：D12（客户云内模型服务优先，首版客户自有 Key）。
4. 配额：自部署版是否启用原生配额，以及许可证席位与配额的关系。
5. 许可证：Ed25519 签名、离线校验、到期与宽限行为（D15）。
6. 升级与备份：D16；备份写到客户存储桶。
7. 交付服务（`deployer/`）与生产同机的隔离方式（O6、PRD §3），以及它访问订单数据的数据库身份（遵守“root 仅用于控制面”的约定）。
8. 中国镜像分发：ACR 同步或 SSH 传输镜像包，digest 校验。

## 验收标准

- [x] [ADR](../../../docs/adr/self-host-bundle.md) 与 [CONTEXT.md](../../../CONTEXT.md) 的「自部署版」术语纳入同一 PR。
- [x] ADR 对照 `.env.example` 列出与现有 SaaS 形态共享 / 分叉的配置项。
