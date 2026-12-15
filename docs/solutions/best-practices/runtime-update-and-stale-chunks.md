# 已打开页面跨发布与 Pages 分包回退

旧标签页仍执行打开时下载的模块。排查发布后修复未生效时，先看
`document.documentElement.dataset.buildSha`，再对照
`/runtime-version.json` 的 `sha`。前者来自构建，后者表示当前站点，
不能用后者推断正在执行的版本。首次引入检测之前打开的页面需要手动刷新一次。

## 分包失败

发布窗口内旧资源可能返回 404，也可能被 Pages 回退到带 200 状态的 HTML。
检查响应的 Content-Type 和正文，尤其注意命中浏览器缓存的哈希资源。
`web/index.html` 的首屏守护会以 reload 缓存模式重新请求同源资源，
一分钟内限制自动重载，重复失败时提供手动入口。

应用挂载后用户可能已经开始编辑。此时由 `runtime-update.ts` 监听
Vite 预加载错误和未处理的动态导入拒绝，在应用树外展示刷新入口。
不要在懒加载组件中自动重载，也不要取消 Vite 错误事件使失败分支失去拒绝信号。
刷新前先完成保存和导入，确认草稿已保存。

## 回归

运行 `pnpm --dir web exec playwright test --config e2e/entry-guard.playwright.config.ts`。
测试覆盖首屏恢复、挂载后 JS 返回 HTML、CSS 中断、版本变化与取消刷新。
线上复核需要在下一次发布前打开带检测逻辑的版本，保持可见。
记录首次看到站点 SHA 变化、提示出现、确认刷新后页面构建 SHA 三个时间点。
五分钟内应出现提示，确认前主框架导航次数保持不变，确认后应与站点 SHA 一致。
