# surreal_ck

协作表格应用。Web 前端使用 Svelte，后端使用 Bun + Hono，前后端共享数据契约，浏览器通过 WSS 直连 SurrealDB。

## 本地开发

安装依赖后，按 `.env.example` 配置公司 fork SurrealDB 和 ma_hono 认证服务。

```bash
pnpm install
cp .env.example .env
pnpm typecheck
pnpm dev
```

在另一个终端验证后端并启动 Web 前端。

```bash
curl http://localhost:8080/health
pnpm --filter @surreal-ck/web dev
```

## Docker

按发布回执配置 `SURREALDB_NATIVE_QUOTA_IMAGE` 的公司 fork 镜像 digest。Compose 启动后端和数据库，ma_hono 需单独配置。 [生产发布手册](docs/runbooks/production-release.md)

```bash
docker compose up --build
curl http://localhost:8080/health
```

## 仓库目录速览

| 目录 | 职责 |
| --- | --- |
| `web/` | Svelte 5 + RevoGrid，浏览器 OIDC / SurrealDB 直连 |
| `server/` | Bun + Hono 后端、Mastra AI、虚拟办公室及平台控制面 |
| `shared/` | 前后端共享类型、数据库 schema 与契约 |
| `marketing/` | Astro 营销站 |
| `ops/` | 独立运营前端 |

## 常用命令速查

以下命令均在仓库根目录执行。`pnpm test` 和 `pnpm typecheck` 使用 `pnpm -r` 递归运行各包脚本，允许按依赖顺序并发执行，默认并发上限为 4，可用 `--workspace-concurrency` 调整。

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` / `pnpm dev:server` | 启动后端开发服务，读取根目录 `.env`，监听文件变更 |
| `pnpm dev:marketing` | 启动 Astro 营销站 |
| `pnpm dev:ops` | 启动 Vite 运营前端 |
| `pnpm build:marketing` | 构建营销站 |
| `pnpm build:ops` | 构建运营前端 |
| `pnpm content:runner` | 通过 MCP 提交并检查平台内容批次，默认停在人工审阅。加 `--publish` 时需设置 `CONTENT_PUBLISH_CONFIRM=YES` |
| `pnpm test` | 运行各包的测试，跳过未定义 `test` 脚本的包 |
| `pnpm test:quota:local` | 运行 shared 的本地原生配额集成测试 |
| `pnpm test:quota:cross-repo` | 运行 server 的原生配额跨仓库端到端测试 |
| `pnpm test:quota:integration` | 先运行 shared、再运行 server 的本地配额集成测试 |
| `pnpm quota:migration` | 无子命令时显示帮助。执行迁移子命令前先查阅 [原生配额旧数据迁移手册](docs/runbooks/native-quota-legacy-migration.md) |
| `pnpm lint` | 用 oxlint 检查 server、shared、web、marketing 和 scripts，警告也会导致失败 |
| `pnpm typecheck` | 运行各包的类型检查，CI 也会执行 |
| `pnpm icon:generate` | 使用 macOS 的 `sips` 从 `assets/app-icon.svg` 重新生成并覆盖图标 |

本地配额集成与跨仓库测试使用公司 fork SurrealDB。用 `SURREAL_BINARY` 指定本地 CLI `~/.surrealdb/surreal`。

```bash
SURREAL_BINARY="$HOME/.surrealdb/surreal" pnpm test:quota:local
```
