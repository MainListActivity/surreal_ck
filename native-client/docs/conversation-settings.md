## 给 dot 的接线约定

正式企业私聊、在线群聊共用 ConversationId 和 collaboration::{Activity, Change}。只返回当前身份、当前工作区、本机已授权打开的会话。未取得真实快照时为 None，不要显示猜测的零。原主线无已读依据，升级以前的历史保留，从首次启用起计新未读。

- 单聊读 ViewState::activity()，发送 Action::Change(cid, change)。并行模式读 Channel.activity、Group.activity，动作走 Request::Change(cid, change)。受理后等快照变化，不在 UI 先假定成功。
- Activity.unread 为未读数，pinned 为置顶，muted 为免打扰。Change::Pin(bool)、Mute(bool) 是幂等设置。Snapshot::ordered() 先置顶再按最近消息排序，unread_total() 含静音会话，badge_total() 不含静音会话。只有 Activity::reminder() 给出的新消息 ID 可触发本机提醒，同一 ID 只提示一次。重连恢复不补提醒，免打扰不丢消息。
- 窗口可见、会话确实在前台且已展示到最新收件时，以该条实际接收消息 ID 提交 Change::ReadThrough(id)。旧快照不能清掉随后收到的新消息。打开、切换或恢复连接本身都不会自动已读。无跨设备同步、远端已读回执或推送。
- 沿用 #1412 的身份分区、权限和密钥库。清除历史一并清除对应偏好与计数，退出登录清除内存快照。旧端继续单聊，旧端产生的本地历史没有未读标记，不倒推。

## 共享文件

修改 native-client/src/collaboration.rs、collaboration/history.rs 及其独立子模块、identity_ui.rs 的企业聊天状态/动作、identity_ui/enterprise_chat/parallel.rs。message_screen.rs 等界面接线给 dot，不改布局、安装包、版本或发布分支。
