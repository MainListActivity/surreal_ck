# AI 首段正文计时

仅 `POST /api/chat` 新轮次。它不重新登录；`oidcVerified` 是源站核验请求里已有的 bearer，含必要的 JWKS 获取。发起时间不是用户登录时间。

- 成功受理的响应有 `Server-Timing: ai_origin;dur=…`，起点为进入这个路由的身份中间件；不含边缘、反代或客户端排队。
- `chat_delivery.run_diagnostic.latency` 复用既有终态审计写入。由同轮调用者按数据库权限读取，仅有固定名称、毫秒数和计数。不保存正文、SQL、模型名、用户、票据或访问地址。
- 所有阶段使用同一个源站进程的单调时钟，起点与响应标记一致。
  `requestParsed → workspaceVerified → callerVerified → deliveryClaimed → allowanceReserved → budgetBound`
  依次表示解析完、工作区权限/开关通过、调用者数据库会话已认证、交付幂等认领、额度预留、内部计量判断完成。
- `workflowStarted` 与 `originResponse` 可相交。分类及上下文用
  `classifyStarted → classifyDone → agentStarted → agentContextReady` 区分。分类可能包含决策模型和完整 LLM 分类回退。
- 每次供应商尝试（至多保留前八次时间记录）会计 `call` 与 `returned`：对非流式是 SDK 返回，对流式是 SDK 返回流对象，并非供应商声明的排队/计算完成。
  `firstReasoning`、`firstText`、`firstTool` 只记首个相应 SDK 数据事件；传输元信息、空串不是正文。
- `firstProgressPublished / firstTextPublished` 是源站总线，`streamOpened / streamAuthorized / firstProgressSent / firstTextSent` 是 WebSocket 来路授权及调用写出的时标。
  只有事件在终态快照前发生才有记录，未记录不能称为 0 毫秒。写出不是网络或客户端已消费。
- 浏览器另记 HTTP ResourceTiming、WebSocket 首正文和正文实际可见时间；浏览器减源站总耗时只能估算合并后的网络/边缘/排队余差。
  应用和 WebSocket 建立可能并行，不把各段简单相加。没有网关内部计时，就不拆它的网络、排队或推理，也不把浏览器代理延迟当成所有用户的数据。

生产验收保持在授权合成工作区。只取自己的确切完成轮次，不读完整业务行：

```surrealql
SELECT VALUE run_diagnostic.latency FROM chat_delivery
WHERE run_id = type::string($rid) AND owner_user = fn::current_user()
  AND status = "complete" AND run_diagnostic.runId = run_id
LIMIT 1 TIMEOUT 1s;
```

回退：正常门禁下 revert 本改动；已存的可选诊断字段不影响旧版本，不改任何业务数据。

### 流迟迟未建连时

首次 WebSocket 创建后 8 秒仍未打开，可在前台针对原轮发一次有 3 秒截止的结果读取。快连不增加请求；连接打开、
任一有效帧、切换工作区、销毁会话会取消查回。GET 只接受当前有效调用者、同一工作区、同一轮已持久提交且已有同轮成功收尾回执的终态，
与现有恢复路径共用交付验签、证据复核；未完成返回 204，不抢占任何后续流。不会重发原请求、重跑模型、结算或换流票。
