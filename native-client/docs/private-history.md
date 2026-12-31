## 给 dot 的接线约定

在当前登录的企业聊天状态通过 send_action 发送 Action::ClearLocal(target) 或 Action::ClearLocal(ClearTarget::Account)。target 通过 ViewState::clear_conversation_target() 从已绑定会话取得，包含稳定会话 ID 和本地成员标识。切换身份后丢弃旧目标。请做明确二次确认，Account 仅清除当前登录账号在本机所有工作区的记录。动作先关闭活动通道，再清理磁盘和内存。等 Update::Cleared 确认，错误显示 status，不把未确认操作显示为成功。密钥丢失时仍允许清除。无云端删除，不影响对端。

## 共享文件和兼容性

修改 native-client/src/identity_ui.rs 的状态和命令、collaboration/history.rs、Cargo.toml 及两个锁文件，Android 复用 android_documents.rs 和 DocumentBridge.java。新增独立密钥库模块。界面布局及确认按钮由 dot 接线。

本地格式不向后兼容，旧版无法读升级后的密文。首次读取受保护历史时将 v1 明文原子升级，保留消息 ID。系统密钥库不可用或密钥丢失时明确提示，禁止回退到明文。JJCHAT1 不变。仅下一版，不触碰 v0.1.4 发布。

## 存储与平台

- macOS 钥匙串，Windows DPAPI CurrentUser（系统 Windows PowerShell），Linux Secret Service（需要 /usr/bin/secret-tool 和已解锁的密钥环），Android 需要包含 DocumentBridge 的宿主和 Android Keystore。密钥库等待最多 20 秒，超时返回错误并保留原文件。聊天功能依赖可用历史，密钥服务不可用会阻止通道打开。
- AES-256-GCM，每条随机 96 位 nonce。验证范围包含账号分区、会话和消息文件名。Unix 使用目录 0700、文件 0600，Windows 对聊天目录设置当前用户专属继承 ACL。未启用企业聊天的构建不创建历史。
- 打开已授权会话时逐文件升级，未打开过的旧会话仍保持旧格式。清除当前账号时只移除归属匹配的分区，保留其他账号及共用的密钥引用，不涉及附件导出、远端、系统备份或操作系统密钥库条目。旧候选的目录名无法单独识别归属。首次访问时登记分区归属。若账号已执行全清，尚未登记的旧分区将在下次核实该账号与本地成员身份后、读取前删除。单会话只删除对应的磁盘目录，清除成功会重置聊天视图，其他会话再连接后恢复。
- 退出登录和切换身份会废弃内存状态和旧代际事件，本地密文仅在匹配身份重新连接时展示。共用同一系统用户时，系统密钥库不提供应用账号间的独立操作系统边界。
