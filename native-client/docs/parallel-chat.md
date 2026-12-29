## 给 dot 的接线约定

正式企业聊天新增 enterprise_chat::parallel::connect，沿用当前登录 epoch 和身份命令通道。返回独立的 Handle，以 request 提交动作，订阅 watch 的最新 Snapshot。账号切换时丢弃旧 Handle，所有后台通道都要关闭。成员 ID 使用既有工作区成员列表，不用昵称作键。

- Listen 为一条待连接通道分配本机编号，绑定前按编号 Invite 或 Accept 真实邀请。每个对端至多一条活动连接。已连通后从 directs 读取 ConversationId、成员、消息和可用性。Send 按会话 ID 发送，关闭其中一条用 Close，不停止其他连接。
- Join 选择 3 至 8 名真实成员（含自己），所有成员必须两两建立企业通道，分别确认加入。相同工作区、相同固定成员集合对应一个群，提议显示在 groups，成员确认齐全才允许发言。Leave 退出。发送者由实际通道确定，群消息按对端回执显示状态，不能把排队当送达。
- 首版为在线固定成员文字群，无离线投递、管理员、改名、附件、动态增减员。旧端只支持单聊，未协商能力返回“暂未开通”。不改变单聊正文、旧消息 ID 或历史格式。

## 共享文件

复用 identity_ui.rs 企业聊天后台、会话关闭和命令入口，新增独立 parallel 模块。可能涉及 reliable.rs 的兼容探测、collaboration.rs 的能力和标识、history.rs 的群聊归档。界面、安装包和发布分支不动。依赖 #1412，合并时先落本机保护。

## 调用细节

- connect() 给出 (action, handle)，用现有 send_action 启动。订阅 handle.updates，绝不跨登录 epoch 复用。Handle::request(Request::Listen { relay: false }) 返回 Listening(lane)，等 directs[lane].listening 后再 Invite 或 Accept。所有通道共用 10 秒外发邀请冷却期。邀请按邀请 ID 去重，同一邀请可在多条空闲通道的 inbox 出现。
- Request::Join 输入包含自己的工作区成员 ID 列表，Group.joined 表示明确同意的成员，ready 为真才可发。最多 8 条单聊通道、32 个群。重连后成员重新确认，离开不自动删除历史。单会话删除沿用 #1412，以 ClearTarget::Conversation(cid, snapshot.local) 定位本机分区。
- Send 返回 Queued(message_id)，只表示本地受理。群消息显示 GroupMessage.sender 和 confirmed，全部对端确认才记 Sent。30 秒内未收齐回执或中途有成员离开时为 Failed，显示“未能确认全部送达”，不自动补发。群聊按各端本地接收顺序呈现，不保证全局排序。群聊历史与私聊分区，只有本地已确认记录进入密文归档。
- 新版并行模式在原协议允许的 P 心跳里附带 group/1，旧端仍按普通心跳处理，只有收到对端同样的能力声明才允许 G 帧。旧版与当前单通道入口保持单聊。

## 给 dot 的必显文案

入口、会话类型和邀请确认统一写“在线群聊”。创建、加入或连接未齐时明确提示“所有成员须同时在线，并与其他每位成员建立连接。离线期间不能收消息。”成员掉线后禁用发送，显示尚未连通的成员，不显示“稍后送达”。历史仅来自本机已确认的记录。

## 下一版发布前补验清单（不涉及 v0.1.4）

- [ ] Linux 正式安装包分别实测没有 secret-tool、没有 Secret Service 服务、登录钥匙环未解锁。当前会阻止聊天打开。提示须区分原因并给出可执行的恢复步骤，包括安装发行版提供的 libsecret 工具、启动兼容的密钥环服务，或解锁登录钥匙环后重试。系统服务不可用时不能暗示用户必须清空历史。验证恢复服务后可重新打开同一会话、原消息仍在、无明文回退。
- [ ] Windows、Linux、Android 分别在各平台正式安装包中实际验证 DPAPI CurrentUser、Secret Service、Android Keystore。用独立合成身份互发，退出进程并重启，逐条核对历史、账号隔离、权限、密钥不可用提示和清除结果。每个平台记录安装包版本和摘要、系统版本、步骤与证据。三个平台当前均仅有编译证据，密钥库运行仍未验证。
