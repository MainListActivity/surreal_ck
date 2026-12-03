Status: ready-for-agent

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

- [ ] `/zh/` 各页面与当前生产中文页面截图对比无差异；旧 URL 301 到 `/zh/`。
- [ ] 产物中无 `fonts.googleapis.com` / `fonts.gstatic.com`。
- [ ] 中间件在 `wrangler pages dev` 下可用 `cf` 模拟不同国家，`data-region` 正确；手动切换后保持。
- [ ] `pnpm --filter @surreal-ck/marketing build`、`typecheck`、`test` 通过；门禁在 CI 中执行。
