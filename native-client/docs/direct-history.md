# 单人聊天标识与本机历史

## 给 dot 的接线约定（下一版，草稿）

只改能力，不改布局。正式企业聊天启用时使用 `native_client::collaboration`（crate 以项目实际名称为准）。`ConversationId` 按工作区数据库和双方成员 ID 生成，两端相同，重连、重邀、改名不变。`MessageId` 按会话、首次邀请、实际发送成员和方向内序号生成。不要用文本、昵称、列表下标或发送时间当标识。

- `ViewState::conversation_id()` 返回当前已绑定会话；`messages` 中的 `Message.id` 为稳定标识，发送中到确认沿用同一 ID。时间仍使用原 at。直接读取已有 delivery，回执不表示已读。
- 发送仍走现有 submit_message，按操作标识确认，主动重试与自动重传分开。权限失效后不展示旧身份数据。只返回本设备真实历史。
- `collaboration::Capability::… .availability()` 尚未上线的并行、群聊、未读、置顶、免打扰、搜索和文件索引返回 `Err(Unavailable)`，文案「暂未开通」。不提供假列表或计数。

## 共享文件提前声明
需要在 native-client/src/lib.rs 注册模块，在 identity_ui.rs 仅接入企业聊天状态、事件和发送动作，在 first_screen.rs 只调整消息数据及状态转换，可能涉及 enterprise_peer.rs、reliable.rs、Cargo.toml / Cargo.lock 和 native-signaling/src/session.rs 的邀请标识读取。新增独立能力模块及测试，不改 UI 布局、预览、安装包或发布配置。

## 兼容性与验收
保留 JJCHAT1 帧、邀请和回执，不更改服务端协议。主线旧历史仅内存存在，升级不能恢复已关闭进程丢失的内容。验证旧消息保留、重复文本、掉线重传、身份切换、版本升级、双端互发与四平台编译。未验收前保持草稿。
