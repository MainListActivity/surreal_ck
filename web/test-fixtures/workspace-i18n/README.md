# 工作区入口 i18n 截图夹具

从仓库根目录运行：

```sh
pnpm --filter @surreal-ck/web exec vite --config test-fixtures/workspace-i18n/vite.config.ts
```

打开 `http://127.0.0.1:18524/?list` 查看已登录工作区列表、切换语言，
点击新建工作区查看试用对话框。打开 `/` 查看可创建的无工作区引导，
打开 `/?read-only` 查看仅能等待邀请的引导。夹具不接触真实认证、
数据库或计费服务。
