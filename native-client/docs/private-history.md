## 给 dot 的接线约定

在当前登录的企业聊天状态通过 send_action 发送 Action::ClearLocal(ClearTarget::Conversation(id)) 或 Action::ClearLocal(ClearTarget::Device)。id 来自本账号的 conversation_id()，可在断开前保存。请做明确二次确认，尤其 Device 会清除本机所有账号的聊天记录。动作先关闭活动通道，再清理磁盘和内存。等 Update::Cleared 确认，错误显示 status，不把未确认操作显示为成功。密钥丢失时仍允许清除。无云端删除，不影响对端。

## 共享文件和兼容性

修改 native-client/src/identity_ui.rs 的状态和命令、collaboration/history.rs、Cargo.toml 及两个锁文件，Android 复用 android_documents.rs 和 DocumentBridge.java。新增独立密钥库模块。界面布局及确认按钮由 dot 接线。

本地格式不向后兼容，旧版无法读升级后的密文。首次读取受保护历史时将 v1 明文原子升级，保留消息 ID。系统密钥库不可用或密钥丢失时明确提示，禁止回退到明文。JJCHAT1 不变。仅下一版，不触碰 v0.1.4 发布。
