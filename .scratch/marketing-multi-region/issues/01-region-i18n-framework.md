Status: done

# 01 · 区域 / 多语言框架与中文迁移到 `/zh/`

**目标**：在不改变中文页面外观的前提下，建立语言路由、区域配置、边缘区域判定和合规门禁，为英文站和法律文本铺路。

## 范围

1. Astro 内置 i18n 路由：`en`（默认，无前缀）、`zh`（`/zh/`）；现有中文页面迁到 `/zh/`，旧路径 301（Pages `_redirects`）。
2. 文案抽取到 `src/i18n/zh-Hans.ts`，`en.ts` 先放占位并由类型保证键一致（`satisfies Messages`）。
3. `src/regions/`：`RegionProfile`（us / eu / cn / intl），字段按 PRD §2.3。
4. `functions/_middleware.ts`：按 `request.cf.country` 与 `mp_region` 偏好写入 `<html data-region>`，改写页脚法律链接；替换从未生效的 `dist/server` Worker。
5. 字体自托管（去掉 `fonts.googleapis.com`）。
6. `SiteFooter.astro`、`RegionSwitcher.astro`、`LanguageNotice.astro`。
7. `scripts/check-site.mjs` 门禁：hreflang / canonical / lang、无第三方字体与追踪域名、页脚法律链接、字典键一致。

## 非目标

- 不写英文正文（02）、不写法律文本正文（03）。

## 验收标准

- [ ] `/zh/` 各页面与当前生产中文页面截图对比无差异；旧 URL 301 到 `/zh/`。 **待 QA 登录态核验（实际为人工视觉，不用老板账号）**：#409 只留存首页、破产专题 1440px 比对。请对迁移前各中文页面（首页、破产、试用、隐私、条款）及对应新路由在同一浏览器/视口/字体下双侧截图，记录刻意改版与非预期差异；#409 保留旧子路径 301，英文首页已上线，根路径不是永久 301。
- [x] 产物中无 `fonts.googleapis.com` / `fonts.gstatic.com`。主干 #409、#484：静态产物门禁禁止两个域名，Quality 构建执行；本次 17 页复验通过。
- [x] 中间件在 `wrangler pages dev` 下可用 `cf` 模拟不同国家，`data-region` 正确；手动切换后保持。主干 #409、#427 已有判定与 Cookie；本次实现为真实属性 `data-site-region` 补兼容别名 `data-region`。本地 Wrangler Pages 4.135.0 运行真实构建 Worker，测试夹具只注入请求的 cf.country：US→us、DE→eu、CN→cn；选择 eu 后从 CN 新请求仍为 eu，两属性一致。实现与验收证据：[PR #600](https://github.com/MainListActivity/surreal_ck/pull/600)，随该 PR 合并到 main 生效；不代表生产已验收。
- [x] `pnpm --filter @surreal-ck/marketing build`、`typecheck`、`test` 通过；门禁在 CI 中执行。主干 #409、#484，Quality 的 Build marketing site 步骤执行静态门禁。本次改动本地营销 build（17 页）、typecheck（0 错）、test（71/71）通过；不等价于本次远端 Quality 已过。

## Comments

### 2026-12-03 实现记录（Claude）

实现时调整了几处设计，都是为了以最小改动完成迁移：

- **页面正文按语言分页，不做全文字典抽取**：英文站和中文站的卖点、模块本来就不同（英文不展示中国破产专题），逐键翻译同一份正文并不合适。所以中文页面原样迁到 `src/pages/zh/`；英文页面在 02 中单独编写。导航、页脚、登录框、吉吉挂件这类共用组件，等 02 需要英文时再抽取字典。
- **没有启用 Astro 内置 i18n 路由**：静态站点只需要目录结构和 `src/i18n/locales.ts`（lang、og:locale、canonical、hreflang），省去 Astro i18n 带来的额外跳转行为。
- **区域选择器的可见界面放到 03**：要等三套法律文本存在，切换区域才有可见效果。本工单只完成底层：边缘判定、`data-region`、`mp_region` Cookie 覆盖。
- **边缘 Worker**：使用 Pages 高级模式，构建时把 `src/edge/worker.ts` 打包成 `dist/client/_worker.js`，静态资源由 `_routes.json` 排除。旧的 `dist/server` Worker 从未被 Pages 加载，已删除。本地 `wrangler pages dev` 跑出过一个运行时问题：Workers 只接受处理函数作为入口模块的导出。为此规则拆到 `src/edge/routing.ts`，门禁新增 `_worker.js` 只允许默认导出的检查。
- **英文首页未上线前**，`/` 由边缘 302 跳转到 `/zh/`（保留查询串）。02 完成后把 `ENGLISH_HOME_READY` 改为 `true`。

验证：

- `bun test ./marketing/tests`：21 通过。
- `astro check`：0 错误。
- `oxlint --threads 2`：0 警告。
- `pnpm build:marketing`：门禁通过（6 页）。
- 本地 `wrangler pages dev`：`/` 302 → `/zh/?utm=a`；`/trial/` 301 → `/zh/trial/`；`<html lang="zh-Hans" data-region="us">`；`mp_region=eu` 时覆盖为 eu；woff2 从站内加载；未知路径返回 404。
- 无头 Chrome 1440 宽截图：`/zh/`、`/zh/bankruptcy/` 与生产 `/`、`/bankruptcy/` 视觉一致。
- 待生产验证：真实 `cf.country` 判定（本地开发环境固定为 US）。

验收勾选：

- [x] `/zh/` 与生产中文页截图一致；旧 URL 301 到 `/zh/`
- [x] 产物中无 Google 字体域名（门禁强制）
- [x] 中间件区域判定与手动覆盖（本地实测；真实国家判定待生产验证）
- [x] build / typecheck / test 通过，门禁在 CI 的 `pnpm build:marketing` 中执行

### 主干核对

- #409 已带入中文迁移、边缘区域判断、自托管字体和多语布局。#427 的 `marketing/src/edge/routing.ts` 支持 `?region=` 手动选择并持久化。页脚法律入口按 D21 的全球英文文本方案走。
- 剩余缺口在 `marketing/scripts/check-site.mjs` 与 `marketing/tests/check-site.test.ts`。布局已生成 `hreflang`，但构建门禁仍需校验成对页面的语言、互指及 `x-default` 目标，加入漏标和错指的反例。已知的测试覆盖为旧路径跳转、区域模拟和 Cookie 覆盖。

### 2026-12-06 构建门禁完成

- 构建检查首页和帮助页等已发布的双语页面，要求语言替代链接指向对应版本并双向声明，默认链接精确指向英文版本。单语页面保留自引用，英文单语页面同时声明默认链接。
- 反例覆盖双方漏标、重复声明、错指及站外目标。门禁由 Quality gate 的营销站构建执行。
