# 吉吉协作 · 当前设计基准

当前唯一界面与交互设计基准为 [web/src/collaboration](../../web/src/collaboration/)（[#1309](https://github.com/MainListActivity/surreal_ck/pull/1309) 提交的最新协作设计）。

- 页面与交互：[`Client.svelte`](../../web/src/collaboration/Client.svelte)。
- 样式、动效与资源：[`client.css`](../../web/src/collaboration/client.css)、[`Cat.svelte`](../../web/src/collaboration/Cat.svelte)、[assets/](../../web/src/collaboration/assets/)。
- 演示数据及开发预览入口：[`data.ts`](../../web/src/collaboration/data.ts)、[`preview.ts`](../../web/src/collaboration/preview.ts)。Web 开发服务中使用 `/collaboration`；预览数据不代表生产功能已经接线。
- 原生实现已有部分对齐见 [#1338](https://github.com/MainListActivity/surreal_ck/pull/1338)。后续完整还原以当前设计源为准，并使用真实业务状态验收，不把演示数据接入正式客户端。

旧 v1/v2 设计资产已退出当前文件树和开发参考范围；既有历史提交、实施记录及验证回执保留原样，仅用于历史核对。
