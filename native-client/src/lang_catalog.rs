//! Exact app-authored copy only; never applied to names, messages or files.
pub(super) fn english_for(zh: &str) -> Option<&'static str> {
    Some(match zh {
        "消息" => "Messages",
        "会议" => "Meetings",
        "通讯录" => "Contacts",
        "文件" => "Files",
        "设置" => "Settings",
        "个人资料" => "Profile",
        "账号和工作区" => "Account and workspace",
        "账号与工作区" => "Account and workspace",
        "关闭" => "Close",
        "关闭侧栏" => "Close sidebar",
        "当前会话范围已失效，请重新打开消息。" => {
            "This conversation is no longer available. Reopen Messages."
        }
        "当前通讯录范围已失效，请重新打开。" => {
            "This directory is no longer available. Reopen Contacts."
        }
        "当前文件列表范围已失效，请重新打开。" => {
            "This file list is no longer available. Reopen Files."
        }
        "当前侧栏范围已失效，请重新打开。" => {
            "This sidebar is no longer available. Open it again."
        }
        "打开连接设置" => "Open connection settings",
        "选择一段会话" => "Choose a conversation",
        "返回" => "Back",
        "实验功能" => "Experimental",
        "查找聊天记录" => "Find chat history",
        "发起视频会议" => "Start video meeting",
        "会话详情" => "Conversation details",
        "标为已读" => "Mark as read",
        "已读" => "Read",
        "发起语音通话" => "Start voice call",
        "群公告" => "Group announcement",
        "输入消息，Shift + Enter 换行" => "Type a message; Shift + Enter for a new line",
        "切换输入框大小" => "Resize message box",
        "表情" => "Emoji",
        "提及成员" => "Mention someone",
        "发送图片" => "Send image",
        "添加附件" => "Add attachment",
        "问问吉吉" => "Ask Jiji",
        "示例发送（不连接真实会话）" => "Example send (no live conversation)",
        "发送消息" => "Send message",
        "发送" => "Send",
        "发送方式" => "Send options",
        "关闭本机聊天记录说明" => "Dismiss local chat history notice",
        "聊天和文件收发记录从这一版开始加密保存在本机。更早版本的记录没有保存，无法显示；已保存到电脑的文件不受影响。" => {
            "Starting with this version, chat and file transfer records are encrypted on this device. Earlier records were never saved and cannot be shown. Files saved on your device are unaffected."
        }
        "无法记住关闭状态，请检查本机存储权限后重试。" => {
            "Could not remember dismissal. Check local storage permissions and try again."
        }
        "正在读取消息…" => "Loading messages…",
        "读取消息失败，请重试。" => "Could not load messages. Try again.",
        "连接已断开，等待恢复。" => "Disconnected. Waiting to reconnect.",
        "消息暂不可用。" => "Messages are unavailable.",
        "显示上次读取的消息 · 可能不是最新" => {
            "Showing previously loaded messages · May be out of date"
        }
        "重试" => "Retry",
        "打开附件" => "Open attachment",
        "图片" => "Image",
        "核对后重发" => "Check and resend",
        "在线群聊" => "Online group chat",
        "新建会话" => "New conversation",
        "跨会话历史搜索未开通" => "Search across conversations is unavailable",
        "搜索" => "Search",
        "全部" => "All",
        "未读" => "Unread",
        "群聊" => "Groups",
        "显示上次读取的会话 · 可能不是最新" => {
            "Showing previously loaded conversations · May be out of date"
        }
        "检查连接设置" => "Check connection settings",
        "在线群聊连接设置" => "Online group chat settings",
        "仅本次会话" => "This session only",
        "发送中…" => "Sending…",
        "已送出" => "Sent to channel",
        "发送失败" => "Send failed",
        "结果未确认" => "Result unconfirmed",
        "全部成员已确认送达" => "All members confirmed delivery",
        "未能确认全部送达" => "Delivery to all members is unconfirmed",
        "示例 · 未实际发送" => "Example · Not sent",
        "正在读取会话…" => "Loading conversations…",
        "会话状态未确认，请检查连接设置。" => {
            "Conversation status is unconfirmed. Check connection settings."
        }
        "读取失败，请重试。" => "Could not load. Try again.",
        "尚未连接会话。点击 + 连接成员或进入连接设置。" => {
            "No connected conversations. Use + to connect to someone or open connection settings."
        }
        "会话功能尚未可用。" => "Conversations are unavailable.",
        "未找到相关消息" => "No matching messages",
        "部分未读数量尚未确认" => "Some unread counts are unconfirmed",
        "当前列表没有在线群聊" => "No online group chats in this list",
        "没有未读会话" => "No unread conversations",
        "当前没有已确认会话" => "No confirmed conversations",
        "没有更多会话" => "No more conversations",
        "连接尚未确认。" => "Connection unconfirmed.",
        "所有成员要同时在线，离线期间收不到消息。所有成员须互相连接，仅支持文字。" => {
            "Everyone must be online at the same time and connected to each other. Offline members receive nothing. Text only."
        }
        "按姓名或邮箱搜索" => "Search by name or email",
        "搜索团队成员" => "Search team members",
        "显示上次读取的通讯录 · 可能不是最新" => {
            "Showing previously loaded contacts · May be out of date"
        }
        "职务未提供" => "Job title not provided",
        "选择工作区后重试" => "Select a workspace and try again",
        "上次读取未找到成员 · 可能不是最新" => {
            "No members found in the last read · May be out of date"
        }
        "暂无成员" => "No members yet",
        "未能读取通讯录，请重试。" => "Could not load contacts. Try again.",
        "正在读取通讯录…" => "Loading contacts…",
        "没有匹配的成员" => "No matching members",
        "网络连接已断开，请在恢复后重试。" => {
            "Network disconnected. Reconnect and try again."
        }
        "通讯录暂不可用。" => "Contacts are unavailable.",
        "仅显示启用后在本机确认完成的私聊文件传输，不代表文件仍在本机。" => {
            "Only private-chat file transfers confirmed complete on this device after enabling the feature are shown. Files may no longer be on this device."
        }
        "加载更多" => "Load more",
        "加载更多文件记录" => "Load more file records",
        "发送已确认" => "Send confirmed",
        "已保留上次成功记录 · 可能不是最新" => {
            "Showing last successfully loaded records · May be out of date"
        }
        "当前文件索引不可查询" => "File index cannot be queried now",
        "接收已保存" => "Received and saved",
        "搜索文件" => "Search files",
        "文件索引暂未开通。" => "File index is unavailable.",
        "文件索引读取失败，请重新查询。" => {
            "Could not read the file index. Search again."
        }
        "暂无已确认完成的文件传输" => "No confirmed completed file transfers yet",
        "正在读取文件索引…" => "Loading file index…",
        "没有匹配的文件传输" => "No matching file transfers",
        "私聊成员名称未提供" => "Conversation member name unavailable",
        "重新查询" => "Search again",
        "重新查询文件记录" => "Search file records again",
        "会话名称未提供" => "Conversation name unavailable",
        "前往消息收发文件" => "Open Messages to send or receive files",
        "大小未提供" => "Size unavailable",
        "当前会话文件传输" => "File transfers in this conversation",
        "当前文件通道状态未确认。" => "File channel status is unconfirmed.",
        "文件汇总搜索暂未开通" => "File summary search is unavailable",
        "显示上次读取的文件列表 · 可能不是最新" => {
            "Showing previously loaded files · May be out of date"
        }
        "连接成员后，在消息页选择文件或确认接收。单文件上限：桌面 1 GiB，Android 256 MiB。" => {
            "Connect to someone, then choose files or confirm receipt in Messages. Per-file limit: 1 GiB on desktop, 256 MiB on Android."
        }
        "上次读取未找到文件 · 可能不是最新" => {
            "No files found at last read · May be out of date"
        }
        "当前尚未建立文件通道。" => "No file channel is connected.",
        "当前工作区的团队文件通道暂不可用。" => {
            "Team file transfers are unavailable in this workspace."
        }
        "当前文件通道已连接；请到消息查看传输与实际回执。" => {
            "File channel connected. Open Messages for transfers and actual confirmations."
        }
        "当前文件通道状态未确认，请到消息中核对。" => {
            "File channel status is unconfirmed. Check Messages."
        }
        "文件列表暂不可用。" => "File list unavailable.",
        "文件汇总暂未开通。" => "File summary is unavailable.",
        "暂无文件" => "No files yet",
        "未能读取文件列表，请重试。" => "Could not load files. Try again.",
        "正在读取文件列表…" => "Loading files…",
        "没有相关文件" => "No matching files",
        "会话文件" => "Conversation files",
        "免打扰" => "Mute notifications",
        "开启" => "On",
        "成员 · 数量未确认" => "Members · Count unconfirmed",
        "成员 · 未确认" => "Members · Unconfirmed",
        "本机会话偏好尚未确认。" => "Local conversation preferences are unconfirmed.",
        "置顶" => "Pin conversation",
        "连接设置" => "Connection settings",
        "请关闭侧栏，使用消息中的文件收发入口。" => {
            "Close the sidebar and send or receive files in Messages."
        }
        "不在当前显示范围内，暂不能定位。" => {
            "Outside the current view; cannot jump to it now."
        }
        "未找到匹配的本机聊天记录。" => "No matching local chat records.",
        "本机历史搜索暂未开通" => "Local history search is unavailable",
        "输入关键词" => "Enter keywords",
        "输入关键词，查找本机已保存的聊天记录。" => {
            "Enter keywords to find chat records saved on this device."
        }
        "会话文件汇总暂未开通。" => "Conversation file summary is unavailable.",
        "显示上次读取的数据 · 可能不是最新" => {
            "Showing previously loaded data · May be out of date"
        }
        "本机历史搜索暂未开通。" => "Local history search is unavailable.",
        "正在读取…" => "Loading…",
        "正在读取更多，已保留当前搜索结果。" => {
            "Loading more. Current results are retained."
        }
        "此功能暂不可用。" => "This feature is unavailable.",
        "连接已断开，请在恢复后重试。" => "Disconnected. Reconnect and try again.",
        "仅供开发与排障" => "For development and troubleshooting",
        "关于与更新" => "About and updates",
        "关于吉吉协作" => "About Jiji",
        "关闭设置" => "Close settings",
        "关闭设置弹层" => "Close settings dialog",
        "团队协作客户端" => "Team collaboration client",
        "开发者诊断" => "Developer diagnostics",
        "当前方式，不可更改" => "Fixed setting",
        "打开开发者诊断" => "Open developer diagnostics",
        "打开诊断页" => "Open diagnostics",
        "按 Enter 发送消息" => "Press Enter to send",
        "暂未开放" => "Not available yet",
        "管理账号与工作区" => "Manage account and workspace",
        "紧凑会话列表" => "Compact chat list",
        "个人设置" => "Personal settings",
        "使用会议中继" => "Use meeting relay",
        "关闭成员弹层" => "Close member dialog",
        "关闭新建会话" => "Close new conversation",
        "关闭资料卡" => "Close profile",
        "发消息" => "Message",
        "发起会议" => "Start meeting",
        "待加入 · 不可邀请" => "Pending membership · Cannot invite",
        "待加入" => "Pending membership",
        "成员" => "Members",
        "成员资料" => "Member profile",
        "管理员" => "Administrator",
        "视频会议" => "Video meeting",
        "连接团队会话" => "Connect team conversation",
        "连接设置 / 收到的邀请" => "Connection settings / Received invitations",
        "邮箱未提供" => "Email not provided",
        "暂无其他成员" => "No other members",
        "Enter 发送" => "Enter to send",
        "Shift + Enter 换行" => "Shift + Enter for a new line",
        "当前固定方式，暂不可切换" => "Fixed setting yet",
        "当前私聊不支持成员引用或提醒。" => {
            "Mentions and notifications are not supported in private chat."
        }
        "提及成员暂未开通" => "Mentions are unavailable",
        "不会读取或上传聊天记录、扣额度、修改或发送草稿。下方仅为功能设想，不可操作。" => {
            "No chat records are read or uploaded, no credits are used, and no drafts are changed or sent. The ideas below are previews only."
        }
        "关闭问问吉吉" => "Close Ask Jiji",
        "关闭问问吉吉背景" => "Dismiss Ask Jiji",
        "回顾最近的消息" => "Review recent messages",
        "帮我起草回复" => "Draft a reply",
        "提取评审待办" => "Extract review action items",
        "私聊 AI 暂未开通" => "Private chat AI is unavailable",
        "吉吉协同：团队消息、会议和屏幕共享" => {
            "Jiji: team messages, meetings and screen sharing"
        }
        "实验预览版 · 非正式发布，功能仍在验证，请勿用于正式工作" => {
            "Experimental preview · Not a release. Features are still under evaluation; do not use for production work."
        }
        "选择一个会话开始聊天" => "Choose a conversation to start chatting",
        "聊天记录只保留到关闭应用为止。" => {
            "Chat history is kept only until the app is closed."
        }
        "还没有消息，发一条打个招呼吧。" => "No messages yet. Say hello!",
        "输入消息，Enter 发送" => "Type a message, Enter to send",
        "搜索成员或消息" => "Search members or messages",
        "仅供开发与排障：手动 P2P 连接码、STUN/TURN、连接指纹、媒体与文件调试。这不是默认产品路径；连接码含网络地址，仅交给可信对方。" => {
            "For development and troubleshooting: manual P2P connection codes, STUN/TURN, connection fingerprints, media and file diagnostics. This is not the standard workflow; connection codes contain network addresses. Share only with trusted people."
        }
        "立即开会" => "Meet now",
        "加入会议" => "Join meeting",
        "本机当前未加入会议；工作区进行中会议列表暂未开放。" => {
            "This device has not joined a meeting. The workspace's live meeting list is unavailable."
        }
        "企业登录暂不可用" => "Enterprise sign-in unavailable",
        "正在登录或切换工作区…" => "Signing in or switching workspace…",
        "未登录" => "Not signed in",
        "已登录 · 尚未进入工作区" => "Signed in · No workspace selected",
        "未连接" => "Not connected",
        "正在连接…" => "Connecting…",
        "已连接" => "Connected",
        "直连会话" => "Direct chat",
        "没有匹配的会话" => "No matching conversations",
        "换个关键词试试。" => "Try a different keyword.",
        "暂无会话" => "No conversations yet",
        "新的会话会显示在这里。" => "New conversations will appear here.",
        "暂无未读消息" => "No unread messages",
        "没有群聊" => "No group chats",
        "加入的群聊会显示在这里。" => "Groups you join will appear here.",
        "还没有团队会话" => "No team conversations yet",
        "企业登录暂不可用。" => "Enterprise sign-in unavailable.",
        "正在加载会话…" => "Loading conversations…",
        "登录企业账号后，团队会话会显示在这里。" => {
            "Sign in with your organization account to see team conversations here."
        }
        "进入一个工作区后，团队会话会显示在这里。" => {
            "Select a workspace to see its team conversations here."
        }
        "有人给你发消息后，会话会显示在这里。" => {
            "Conversations will appear here when someone messages you."
        }
        "通讯录暂不可用" => "Contacts unavailable",
        "此版本未接入企业登录。" => "Enterprise sign-in is unavailable in this version.",
        "正在加载成员…" => "Loading members…",
        "登录后查看通讯录" => "Sign in to view contacts",
        "登录企业账号后，可以看到工作区成员。" => {
            "Sign in with your organization account to see workspace members."
        }
        "选择一个工作区" => "Select a workspace",
        "进入工作区后，可以看到它的成员。" => {
            "Select a workspace to see its members."
        }
        "工作区成员" => "Workspace members",
        "这个工作区还没有可见成员。" => {
            "There are no visible members in this workspace yet."
        }
        "企业会议暂不可用。" => "Enterprise meetings are unavailable.",
        "登录企业账号后，可以从会话里发起会议。" => {
            "Sign in with your organization account to start meetings from conversations."
        }
        "进入一个工作区后，可以从会话里发起会议。" => {
            "Select a workspace to start meetings from conversations."
        }
        "当前工作区暂无法发起会议，请确认已完成工作区切换。" => {
            "Meetings are unavailable in the current workspace. Make sure the switch has completed."
        }
        "离线" => "Offline",
        "连接码已生成，请复制给对方。" => {
            "Connection code created. Copy it to the other person."
        }
        "发送队列已满，请重试" => "The send queue is full. Try again.",
        "停止全部媒体" => "Stop all media",
        "正在关闭连接和媒体，等待设备确认…" => {
            "Closing connection and media, awaiting device confirmation…"
        }
        "关闭请求尚未送达，请重试；设备状态未改变。" => {
            "Close request not delivered. Try again; device state has not changed."
        }
        "登录企业账号" => "Sign in with your organization",
        "无法打开浏览器，请检查默认浏览器后重试。" => {
            "Could not open the browser. Check your default browser and try again."
        }
        "网页版会议入口暂不可用，请确认登录和工作区。" => {
            "Web meetings are unavailable. Check sign-in and workspace selection."
        }
        "网页版可发起或加入会议、使用麦克风和查看参会人。浏览器可能要求重新登录。" => {
            "Start or join meetings on the web, use your microphone, and see participants. Your browser may ask you to sign in again."
        }
        "在浏览器打开工作区会议" => "Open workspace meetings in your browser",
        "使用网页版会议" => "Use web meetings",
        "吉吉 · 团队协同" => "Jiji · Team collaboration",
        "高级" => "Advanced",
        "会议选路" => "Meeting connection routes",
        "托管 ICE 配置不可用；新连接仅尝试直连。" => {
            "Managed ICE configuration is unavailable; new connections will try direct only."
        }
        "开发者诊断 · 手动直连" => "Developer diagnostics · Manual direct connection",
        "创建邀请" => "Create invitation",
        "正在生成邀请…" => "Creating invitation…",
        "操作繁忙" => "Another operation is in progress",
        "操作繁忙，请重试" => "Another operation is in progress. Try again.",
        "复制连接码" => "Copy connection code",
        "断开" => "Disconnect",
        "粘贴对方的完整连接码" => "Paste the other person's full connection code",
        "接受邀请并生成应答" => "Accept invitation and create answer",
        "应用对方应答" => "Apply answer",
        "账号" => "Account",
        "我" => "Me",
        "对方" => "Peer",
        "直" => "D",
        "选择工作区" => "Select workspace",
        "已离线" => "Offline",
        "正在连接" => "Connecting",
        "麦克风" => "Microphone",
        "摄像头" => "Camera",
        "共享屏幕" => "Screen sharing",
        "媒体状态" => "Media status",
        "以访客身份加入" => "Join as guest",
        "快速跳转" => "Quick navigation",
        "按姓名或邮箱查找成员" => "Find members by name or email",
        "查看通讯录结果" => "View contact results",
        "关闭快速跳转" => "Close quick navigation",
        "返回设置" => "Back to settings",
        "连接会话后可收发文件" => "Connect to a conversation to send or receive files",
        "在消息中连接成员，在会话下方选择文件或确认接收。桌面单文件上限 1 GiB，Android 上限 256 MiB。" => {
            "Connect to someone in Messages, then select a file or confirm receipt. Per-file limit: 1 GiB on desktop, 256 MiB on Android."
        }
        "关闭账号面板" => "Close account panel",
        "登录与选择工作区" => "Sign in and select workspace",
        "当前账号" => "Current account",
        "当前版本：" => "Current version: ",
        "企业原生登录尚未配置：需要已注册回调和匹配的客户端。" => {
            "Enterprise native sign-in is not configured. A registered callback and matching client are required."
        }
        "企业登录模式配置无效，不会回退到其他登录通道。" => {
            "Enterprise sign-in configuration is invalid. No fallback login method will be used."
        }
        "尚未登录" => "Not signed in",
        "此版本暂不支持企业登录。" => {
            "This version does not support enterprise sign-in."
        }
        "正在准备系统浏览器登录…" => "Preparing to sign in in your browser…",
        "请在浏览器中完成登录。" => "Finish signing in in your browser.",
        "登录界面已关闭" => "Sign-in window closed",
        "身份已验证，尚无可访问工作区，请联系管理员。" => {
            "Identity verified, but there are no accessible workspaces. Contact your administrator."
        }
        "身份已验证，请选择工作区以加载成员。" => {
            "Identity verified. Select a workspace to load its members."
        }
        "（协作身份已过期，聊天未启用）" => {
            " (Collaboration identity expired; chat is not enabled)"
        }
        "目标工作区不再出现在可访问列表中" => {
            "The selected workspace is no longer accessible"
        }
        "群聊后台未能恢复，请重新选择工作区或重新登录。" => {
            "Group chat could not resume. Select the workspace again or sign in again."
        }
        "群聊上一项操作尚未完成，请稍后再试。" => {
            "A previous group action is still in progress. Try later."
        }
        "群聊状态未确认。" => "Group status is unconfirmed.",
        "群聊操作结果未确认。" => "Group action result is unconfirmed.",
        "无法启动企业登录后台，请重试。" => {
            "Could not start enterprise sign-in. Try again."
        }
        "登录已过期，正在断开团队会话…" => {
            "Sign-in expired. Disconnecting team conversations…"
        }
        "登录已过期，请重新登录。" => "Sign-in expired. Sign in again.",
        "登录已失效，请重新登录后选择工作区。" => {
            "Sign-in is no longer valid. Sign in again and select a workspace."
        }
        "使用企业账号登录" => "Sign in with your organization account",
        "在浏览器中登录" => "Sign in in browser",
        "登录后台已关闭，请重新打开企业账号面板。" => {
            "Sign-in service stopped. Reopen the account panel."
        }
        "退出登录" => "Sign out",
        "取消登录" => "Cancel sign-in",
        "已退出登录。" => "Signed out.",
        "登录已取消。" => "Sign-in cancelled.",
        "重新打开浏览器" => "Reopen browser",
        "暂无可访问的工作区。请联系团队管理员。" => {
            "No accessible workspaces. Contact your team administrator."
        }
        " · 待接受邀请" => " · Invitation pending",
        " · 当前" => " · Current",
        "接受邀请并进入" => "Accept invitation and enter",
        "进入此工作区" => "Enter this workspace",
        "无法打开浏览器。请重新打开或取消后重试。" => {
            "Could not open the browser. Reopen it or cancel and try again."
        }
        "正在断开聊天…" => "Disconnecting chat…",
        "成员有效性已失效，正在等待聊天关闭确认…" => {
            "Membership is no longer valid. Waiting for chat closure to be confirmed…"
        }
        "所选本机聊天记录已清除。" => "Selected local chat records cleared.",
        "选择一位成员，或接受收到的邀请。" => {
            "Choose a member or accept a received invitation."
        }
        "网络中断，正在自动重连。未确认消息将在重连后重发，请勿关闭会话。" => {
            "Network disconnected. Reconnecting automatically. Unconfirmed messages will be resent after reconnection; keep the conversation open."
        }
        "已拒绝邀请。" => "Invitation declined.",
        "聊天后台意外结束，关闭未确认" => {
            "Chat stopped unexpectedly; closure unconfirmed"
        }
        "登录已过期，未清除。" => "Sign-in expired; records were not cleared.",
        "聊天关闭未确认，未清除。" => {
            "Chat closure unconfirmed; records were not cleared."
        }
        "本机记录清除未完成，请重试。" => {
            "Local records were not fully cleared. Try again."
        }
        "团队会话已断开。" => "Team conversation disconnected.",
        "需要当前工作区的真人 participant 会话；管理员 system 身份不可代用。" => {
            "A verified member session for this workspace is required; administrator system identity cannot substitute."
        }
        "并行会话已关闭" => "Multiple conversations closed",
        "聊天后台不可用，已完成停止；可明确重新启用。" => {
            "Chat service unavailable and stopped. You can enable it again explicitly."
        }
        "聊天后台不可用且关闭未确认，请退出应用确认断开。" => {
            "Chat service unavailable and closure unconfirmed. Exit the app to confirm disconnection."
        }
        "会议中继不可用，请检查网络后重试。" => {
            "Meeting relay unavailable. Check your connection and try again."
        }
        "未建立续连密钥" => "Reconnect key unavailable",
        "身份已变化" => "Identity has changed",
        "等待原会话" => "Waiting for original conversation",
        "未完成回执协商，请升级吉吉客户端后重新邀请。" => {
            "Receipt negotiation is incomplete. Update Jiji and invite again."
        }
        "聊天界面已关闭。" => "Chat interface closed.",
        "文件关闭未确认，已停止重连。" => {
            "File closure unconfirmed. Reconnection stopped."
        }
        "文件关闭未确认" => "File closure unconfirmed",
        "本地连接关闭未确认，已停止重连。" => {
            "Local connection closure unconfirmed. Reconnection stopped."
        }
        "文件索引未就绪" => "File index not ready",
        "文件索引会话不匹配" => "File index conversation mismatch",
        "文件界面未接收会话，正在停止。" => {
            "File interface did not receive the conversation. Stopping."
        }
        "媒体界面未接收会话，已停止。" => {
            "Media interface did not receive the conversation. Stopped."
        }
        "对方未响应新版消息回执，请升级吉吉客户端后重新邀请。" => {
            "The other person did not respond to the new message receipt protocol. Update Jiji and invite again."
        }
        "成员会话已失效。" => "Member session expired.",
        "群聊数据不可用" => "Group chat data unavailable",
        "无法核对会话邀请" => "Could not verify conversation invitation",
        "无法核对会话成员" => "Could not verify conversation members",
        "本机聊天记录目录不可用" => "Local chat records directory unavailable",
        "聊天停止请求已处理。" => "Chat stop request processed.",
        "成员会话已失效" => "Member session expired",
        "聊天界面已关闭" => "Chat interface closed",
        "会话状态无法读取，原文件已保留" => {
            "Could not read conversation status; original files retained"
        }
        "聊天记录尚未就绪" => "Chat records are not ready",
        "聊天记录保存失败，未发送回执" => {
            "Could not save chat records; no receipt was sent"
        }
        "聊天缓冲已满" => "Chat buffer is full",
        "消息回执与当前会话不符" => "Message receipt does not match this conversation",
        "发送内容与原操作不符" => "Send content does not match the original action",
        "对方已接收，本机记录保存失败" => {
            "The other person received the message, but local saving failed"
        }
        "对端已结束会话。" => "The other person ended the conversation.",
        "无法核实原会话，已停止。" => {
            "Could not verify the original conversation; stopped."
        }
        "成员会话已失效，旧消息已丢弃。" => {
            "Member session expired; old messages discarded."
        }
        "聊天界面消息缓冲已满。" => "Chat interface message buffer is full.",
        "文件通道未建立。" => "File channel is not connected.",
        "聊天面板已关闭。" => "Chat panel closed.",
        "登录已过期。" => "Sign-in expired.",
        "接收者不在已验证的可用成员列表中。" => {
            "The recipient is not in the verified eligible members list."
        }
        "邀请已提交，等待对方明确接受；尚未连通。" => {
            "Invitation submitted. Waiting for the other person's explicit acceptance; not connected yet."
        }
        "该邀请不在最近真实列表中，请重新启用并检查。" => {
            "This invitation is not in the latest verified list. Enable again and check."
        }
        "工作区或连接校验超时或网络不可用" => {
            "Workspace or connection verification timed out, or network is unavailable"
        }
        "聊天连接配置不可用" => "Chat connection configuration unavailable",
        "已接受并提交应答，等待真实聊天通道连通。" => {
            "Accepted and answer submitted. Waiting for the actual chat channel to connect."
        }
        "该邀请不在最近真实列表中。" => {
            "This invitation is not in the latest verified list."
        }
        "群聊通道已断开" => "Group chat channel disconnected",
        "会话状态保存失败，请重新连接" => {
            "Could not save conversation state. Reconnect."
        }
        "发送操作与当前会话不符" => {
            "Send action does not match the current conversation"
        }
        "无法加入待发送队列" => "Could not queue message",
        "聊天操作已过期或与当前状态不符。" => {
            "Chat action expired or does not match the current state."
        }
        "应答已验证，等待真实聊天通道连通。" => {
            "Answer verified. Waiting for the actual chat channel to connect."
        }
        "本地通道或文件清理未确认关闭" => {
            "Closure of local channel or file cleanup is unconfirmed"
        }
        "请重新连接并邀请对方。" => "Reconnect and invite the other person again.",
        "若直连失败，请双方选择“使用会议中继”后重新邀请。" => {
            "If direct connection fails, both people should select Use meeting relay and invite again."
        }
        "正在处理邀请…" => "Processing invitation…",
        "企业聊天后台不可用，关闭未确认。" => {
            "Team chat service unavailable; closure unconfirmed."
        }
        "团队会话" => "Team conversations",
        "当前工作区暂不可用。" => "Current workspace is unavailable.",
        "断开会话" => "Disconnect conversation",
        "发起会话" => "Start conversation",
        "邀请此成员" => "Invite this member",
        "收到的邀请" => "Received invitations",
        "暂无会话邀请。" => "No conversation invitations.",
        "查看邀请详情" => "View invitation details",
        "接受已选邀请" => "Accept selected invitation",
        "拒绝已选邀请" => "Decline selected invitation",
        "时间未确认" => "Time unconfirmed",
        "成员资料范围已失效。" => "Member profile is no longer available.",
        "待加入成员，不可发起私聊邀请或会议。" => {
            "Pending members cannot be invited to private chats or meetings."
        }
        "本人身份待核实；发消息将先连接核实，不会向本人发出邀请。" => {
            "Your identity is unverified. Sending a message will first verify the connection, without inviting yourself."
        }
        "当前本人身份未核实，聊天能力不可用。" => {
            "Your identity is unverified; chat is unavailable."
        }
        "当前连接不可发起新的私聊或会议。" => {
            "The current connection cannot start a new private chat or meeting."
        }
        "当前连接不可发起新的私聊。" => {
            "The current connection cannot start a new private chat."
        }
        "当前会议能力不可用。" => "Meetings are currently unavailable.",
        "当前成员范围已失效。" => "The member list is no longer available.",
        "无法核对当前工作区成员，请重新选择工作区后重试。" => {
            "Could not verify workspace membership. Select the workspace again and try again."
        }
        "当前工作区暂不可发起团队会话。" => {
            "Team conversations cannot be started in this workspace."
        }
        "当前本人身份尚未核实，请先连接团队会话。" => {
            "Your identity is not yet verified. Connect team conversations first."
        }
        "当前连接不可新建私聊，请查看连接设置。" => {
            "A new private chat cannot be started with the current connection. Check connection settings."
        }
        "会议需要真人 RECORD 会话" => {
            "A verified member RECORD session is required for meetings"
        }
        "会议不存在或未获邀请" => "Meeting does not exist or you have not been invited",
        "会议人数已满" => "Meeting is full",
        "会议已过期" => "Meeting expired",
        "会议状态冲突，请刷新后重试" => "Meeting state changed. Refresh and try again",
        "会议请求过于频繁" => "Too many meeting requests",
        "会议操作被拒绝" => "Meeting action denied",
        "会议结构尚未启用" => "Meeting database structure is unavailable",
        "会议服务不可用" => "Meeting service unavailable",
        "会议绑定不匹配" => "Meeting binding does not match",
        "会议参数无效" => "Invalid meeting parameters",
        "会议操作结果不确定" => "Meeting action result is uncertain",
        "企业登录配置缺失或不安全，请先配置已注册的原生回调和对应客户端" => {
            "Enterprise sign-in configuration is missing or unsafe. Configure the registered native callback and matching client"
        }
        "OIDC discovery 的 issuer、端点主机或 public S256 能力不符合受信任配置" => {
            "OIDC discovery issuer, endpoint host, or public S256 capability does not match the trusted configuration"
        }
        "当前平台未实现此原生回调方式；桌面回调需明确的 loopback 地址和端口" => {
            "This native callback is unsupported on this platform. Desktop callback requires an explicit loopback address and port"
        }
        "无法监听已配置的本机登录回调端口，请关闭占用该端口的程序后重试" => {
            "Cannot listen on the configured sign-in callback port. Close the program using the port and try again"
        }
        "无法生成安全登录随机数" => "Could not create secure sign-in randomness",
        "登录请求已过期，请重新登录" => "Sign-in request expired. Sign in again",
        "登录回调地址、state 或参数不匹配" => {
            "Sign-in callback address, state or parameters do not match"
        }
        "登录未获授权或已取消" => "Sign-in not authorized or cancelled",
        "网络请求失败或超时，请重试" => {
            "Network request failed or timed out. Try again"
        }
        "服务响应格式无效" => "Invalid service response",
        "身份签名、签发者、接收者、nonce 或有效期验证失败" => {
            "Identity signature, issuer, audience, nonce, or validity verification failed"
        }
        "登录会话已过期，请重新登录" => "Sign-in session expired. Sign in again",
        "当前用户无权访问此工作区" => "You do not have access to this workspace",
        "当前令牌未切换至此工作区；请先显式切换工作区" => {
            "Your current token is not for this workspace. Switch workspaces explicitly first"
        }
        "数据库拒绝认证或查询；未读取成员" => {
            "Database authentication or query denied; members were not read"
        }
        "此信令需要已验证的真人 RECORD 会话；不能用管理员 system 身份代替" => {
            "Signaling requires a verified member RECORD session; administrator system identity cannot substitute"
        }
        "当前成员会话未能绑定到本工作区的真人记录；信令未启用" => {
            "The current member session could not be bound to a member record in this workspace; signaling is not enabled"
        }
        "成员记录标识格式无法用于信令" => {
            "The member record identifier is not valid for signaling"
        }
        "信令不存在、已过期、状态已变化或数据库拒绝操作" => {
            "Signaling request missing, expired, state changed, or database action denied"
        }
        "信令完整绑定或响应不匹配" => "Signaling binding or response does not match",
        "信令标识或 SDP 不符合固定协议" => {
            "Signaling identifier or SDP does not match the fixed protocol"
        }
        "信令请求结果不确定；请核对状态，不要自动重复发送" => {
            "Signaling result is uncertain. Check status; do not automatically resend"
        }
        "信令请求过于频繁，请等待后重试" => {
            "Too many signaling requests. Wait and try again"
        }
        "本工作区数据库尚未启用信令结构（062 native_signal 迁移未应用）；信令未启用" => {
            "This workspace database has not enabled the signaling structure (migration 062 native_signal is missing); signaling is disabled"
        }
        "数据库拒绝了信令会话（认证已失效或权限不足）；请重新连接" => {
            "Database rejected the signaling session (authentication expired or insufficient access). Reconnect"
        }
        "无法创建安全会话" => "Could not create a secure conversation",
        "媒体界面缓冲已满，已请求停止。" => {
            "Media interface buffer full. Stop requested."
        }
        "登录已过期，聊天已停止接收新操作。" => {
            "Sign-in expired; chat no longer accepts new actions."
        }
        "会话已关闭" => "Conversation closed",
        "已与对方连接；这里只显示本机连接情况。" => {
            "Connected to the other person. This shows only this device's connection."
        }
        "尚未连接对方；无法确认成员是否在线。" => {
            "Not connected to the other person. Their online status is unknown."
        }
        "暂未开通" => "Unavailable",
        "请先选择会话，再查找本机聊天记录。" => {
            "Select a conversation before searching local chat history."
        }
        "请使用会话下方的文件收发入口。" => {
            "Use the file transfer controls below the conversation."
        }
        "正在读取工作区会话…" => "Loading workspace conversations…",
        "文件汇总仅列出启用后本机确认完成的收发记录；单个文件打开、下载与群文件尚未开通。" => {
            "File summaries show only transfers confirmed complete on this device after enabling the feature. Opening/downloading individual files and group files are unavailable."
        }
        "文件汇总已支持本机确认记录，当前客户端未启用。" => {
            "File summaries support locally confirmed records; this client has not enabled them."
        }
        "启用多会话与在线群聊（文字）" => {
            "Enable multiple conversations and online group chats (text)"
        }
        "未读、置顶和免打扰适用于已确认会话。多会话模式仅文字；请先完成原单聊文件收发或通话并确认断开，再启用。" => {
            "Unread counts, pinning and mute apply to confirmed conversations. Multiple conversations support only text; finish file transfers or calls in the previous private chat and confirm disconnection before enabling."
        }
        "已连接的单聊可在会话中搜索本机历史；跨会话历史搜索尚未开通。" => {
            "Search local history within connected private chats. Search across conversations is unavailable."
        }
        "关闭连接设置" => "Close connection settings",
        "未确认成员" => "Unconfirmed member",
        "你已连接所有成员，大家均已加入；其他成员之间能否互相连接尚未确认。" => {
            "You are connected to every member and everyone has joined. Connections between other members are not confirmed."
        }
        "群聊连接尚未就绪，暂时不能发送。" => {
            "Group connections are not ready; sending is unavailable."
        }
        "无法更新连接状态；以下为上次确认的记录。" => {
            "Could not update connection status. Showing last confirmed records."
        }
        "等待加入群聊" => "Waiting to join group chat",
        "无法更新群聊状态；以下为上次确认的记录，暂时不能发送。" => {
            "Could not update group status. Showing last confirmed records; sending is unavailable."
        }
        "并行会话成员身份无法确认，请停止并重新连接。" => {
            "Cannot verify members in multiple conversations. Stop and reconnect."
        }
        "多会话状态已明确清空，等待连接停止确认。" => {
            "Multiple-conversation state cleared; waiting for connection stop confirmation."
        }
        "无法更新多会话状态，请检查连接设置。" => {
            "Could not update conversation status. Check connection settings."
        }
        "并行模式仅文字；原文件收发与通话请使用原单聊连接。" => {
            "Multiple conversations support text only. Use the original private connection for file transfers and calls."
        }
        "并行会话历史搜索尚未接通，仅显示当前本机已授权记录。" => {
            "History search is not available in multiple conversations. Only currently authorized local records are shown."
        }
        "该功能尚未在并行文字会话中开放。" => {
            "This feature is not available in multiple text conversations."
        }
        "多会话 / 在线群聊 · 实验功能" => {
            "Multiple conversations / Online groups · Experimental"
        }
        "所有成员要同时在线，离线期间收不到消息。每位成员都须与其他成员建立连接。多会话模式仅支持文字，暂不支持会话历史搜索、文件侧栏、群文件、附件或通话。原单聊仍支持本机历史搜索、文件收发及通话。" => {
            "All members must be online together; offline members receive nothing. Each member must connect to every other member. Multiple conversations support text only: history search, the file sidebar, group files, attachments and calls are unavailable. Original private chats still support local history search, file transfers and calls."
        }
        "尚未确认当前成员身份，请先等待连接。" => {
            "Your member identity is unconfirmed. Wait for connection."
        }
        "无法更新连接状态，只能查看上次确认的记录。请退出多会话模式，确认停止后再启用。" => {
            "Could not update connection status. Only last confirmed records are visible. Exit multiple conversations, confirm they have stopped, and enable again."
        }
        "新增成员连接（直连）" => "New direct connection",
        "新增成员连接（中继）" => "New relay connection",
        "成员连接" => "Member connections",
        "连接已关闭" => "Connection closed",
        "待连接成员" => "Member not yet connected",
        "尚未连接" => "Not connected yet",
        "邀请一位工作区成员；两次发送邀请至少间隔10秒。" => {
            "Invite a workspace member; wait at least 10 seconds between invitations."
        }
        "关闭此连接" => "Close this connection",
        "接受邀请" => "Accept invitation",
        "拒绝邀请" => "Decline invitation",
        "创建在线群聊（固定3–8名成员，含自己）" => {
            "Create an online group (fixed 3–8 members including you)"
        }
        "请选择已连接且支持群聊的成员；每人都须自行加入。" => {
            "Select connected members who support group chat. Each person must join personally."
        }
        "创建或加入群聊" => "Create or join group chat",
        "清空已选成员" => "Clear selected members",
        "群聊邀请与已加入的群聊" => "Group invitations and joined groups",
        "在线群聊已关闭" => "Online group chat closed",
        "群聊已关闭。" => "Group chat closed.",
        "重新加入" => "Rejoin",
        "加入群聊" => "Join group chat",
        "不加入或退出群聊（保留本机历史）" => {
            "Decline or leave group chat (keep local history)"
        }
        "退出多会话模式（断开本机连接）" => {
            "Exit multiple conversations (disconnect this device)"
        }
        "关键词过长，请缩短后重试。" => "Keyword too long. Shorten it and try again.",
        "读取未完成" => "Load incomplete",
        "该条记录不在当前显示范围内，暂不能定位。" => {
            "This record is outside the current view; cannot jump to it now."
        }
        "会话不可用" => "Conversation unavailable",
        "成员不可用" => "Member unavailable",
        "会话结果未核实" => "Conversation result unverified",
        "当前成员或会话不可用，读取权限未确认。" => {
            "Member or conversation unavailable; read access is unconfirmed."
        }
        "当前工作区读取权限未确认，请重新选择工作区。" => {
            "Read access to this workspace is unconfirmed. Select the workspace again."
        }
        "登录已过期" => "Sign-in expired",
        "登录已过期，请重新登录后搜索。" => {
            "Sign-in expired. Sign in again before searching."
        }
        "网络读取失败，请连接网络后重试。" => {
            "Network read failed. Reconnect and try again."
        }
        "本机聊天记录暂不可用，请重新选择工作区后重试。" => {
            "Local chat records are unavailable. Select the workspace again and try again."
        }
        "无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。" => {
            "Could not read chat records. Unlock your system key store and search again. Original records are retained."
        }
        "读取未完成，请重试。" => "Load incomplete. Try again.",
        "请检查搜索词和每页条数" => "Check the search terms and page size",
        "关键词不可用，请检查后重试。" => {
            "Invalid search keywords. Check them and try again."
        }
        "无法核实本机聊天记录，请重试。" => {
            "Could not verify local chat records. Try again."
        }
        "正在处理上一操作，请稍后重试" => {
            "Previous action is still in progress. Try again later"
        }
        "无法解锁群聊历史，请检查系统密钥库。原记录已保留。" => {
            "Could not unlock group chat history. Check your system key store. Original records are retained."
        }
        "群消息过长" => "Group message too long",
        "群成员不在当前可用成员列表中或人数无效" => {
            "Group members are not in the eligible list, or the member count is invalid"
        }
        "群消息格式无效" => "Invalid group message format",
        "群聊记录保存失败" => "Could not save group chat records",
        "已达并行通道上限" => "Multiple-conversation channel limit reached",
        "该成员已有会话或不能邀请自己" => {
            "This member already has a conversation, or you cannot invite yourself"
        }
        "上一邀请仍在处理或未满 10 秒，请稍后再邀请。" => {
            "Previous invitation still in progress, or 10 seconds have not passed. Try inviting again later."
        }
        "群聊记录无效" => "Invalid group chat record",
        "群聊成员不匹配" => "Group members do not match",
        "群聊状态无法读取" => "Could not read group chat state",
        "群聊帧无效" => "Invalid group chat frame",
        "群聊状态保存失败" => "Could not save group chat state",
        "成员身份已变化" => "Member identity changed",
        "群成员不可用" => "Group member unavailable",
        "清除当前私聊记录" => "Clear this private chat's records",
        "清除当前账号全部本机记录" => "Clear all local records for this account",
        "当前账号在本机所有工作区" => "All workspaces for this account on this device",
        "当前私聊在本机" => "This private chat on this device",
        "取消" => "Cancel",
        "确认永久清除" => "Confirm permanent clearance",
        "请检查文件名和每页条数" => "Check the filename and page size",
        "无法核对当前工作区成员" => "Could not verify workspace member",
        "本机记录目录不可用" => "Local records directory unavailable",
        "文件索引不可访问，请检查会话权限或解锁系统密钥库" => {
            "File index inaccessible. Check conversation access or unlock your system key store"
        }
        "无法读取文件索引，请重新查询。原文件已保留。" => {
            "Could not read the file index. Search again. Original files are retained."
        }
        "无法核对当前工作区成员，文件索引未读取。请重新选择工作区。" => {
            "Could not verify workspace member; file index was not read. Select the workspace again."
        }
        "当前工作区文件索引不可用，请核对账号与工作区。" => {
            "File index unavailable in this workspace. Check account and workspace."
        }
        "搜索词过长，请缩短后重试。" => {
            "Search term too long. Shorten it and try again."
        }
        "文件索引读取未完成" => "File index read incomplete",
        "当前工作区文件索引暂未开通。" => {
            "File index is unavailable in this workspace."
        }
        "文件索引范围已失效，请重新查询。" => {
            "File index scope expired. Search again."
        }
        "文件索引返回的记录无法确认，请重新查询。" => {
            "File index returned unverified records. Search again."
        }
        "文件索引读取失败，请核对账号与工作区后重新查询。" => {
            "Could not read the file index. Check account and workspace, then search again."
        }
        "没有文件传输" => "No file transfers",
        "已确认接收，等待对方发送。" => "Receipt accepted. Waiting for the sender.",
        "等待对方接收" => "Waiting for the other person to accept",
        "对方请求发送文件。点击接收后才会保存到本应用私有文件区。" => {
            "The other person wants to send a file. It will be saved in this app's private files only after you accept."
        }
        "对方请求发送文件。确认保存位置后才会接收内容。" => {
            "The other person wants to send a file. Content will be received only after you confirm the save location."
        }
        "已校验并保存到应用私有区；尚未导出。" => {
            "Verified and saved to the app's private files; not exported yet."
        }
        "已校验并保存到应用文件区；可另行导出。" => {
            "Verified and saved to the app's files; you can export separately."
        }
        "已校验并保存文件，不会自动打开。" => {
            "File verified and saved. It will not open automatically."
        }
        "对方已校验并保存文件。" => "The other person has verified and saved the file.",
        "本地文件传输已停止；已保存的文件不会撤回，对端最终结果以确认回执为准。" => {
            "Local file transfer stopped. Saved files are not withdrawn; the other person's final result depends on confirmed receipts."
        }
        "文件传输" => "File transfer",
        "每个文件最多 1 GiB，涉及 Android 时最多 256 MiB。断线后请重新发送。" => {
            "Up to 1 GiB per file, or 256 MiB if Android is involved. Resend after disconnection."
        }
        "Android接收会保存到应用私有文件区；导出是单独的用户操作。" => {
            "Files received on Android are saved privately by the app. Export is a separate user action."
        }
        "Android 文件收发即将推出。" => "Android file transfers are coming soon.",
        "选择文件" => "Choose file",
        "尚未发送。请核对文件后点击确认发送。" => {
            "Not sent yet. Check the file and confirm sending."
        }
        "确认发送" => "Confirm send",
        "当前文件会话已停止或保留源文件达到上限，请结束会话后重试。" => {
            "This file session stopped or reached its retained source file limit. End the conversation and try again."
        }
        "操作队列已满，请重试。" => "Action queue full. Try again.",
        "正在计算校验值并请求对方确认…" => {
            "Calculating checksum and requesting confirmation…"
        }
        "取消选择" => "Clear selection",
        "已取消选择" => "File selection cleared",
        "接收到应用文件区" => "Receive into app files",
        "选择位置并接收" => "Choose location and receive",
        "正在准备接收文件…" => "Preparing to receive file…",
        "拒绝" => "Decline",
        "已拒绝文件" => "File declined",
        "导出已接收文件" => "Export received file",
        "已导出到你选择的位置，应用内副本仍保留。" => {
            "Exported to your selected location. The app copy is retained."
        }
        "导出已取消，已接收的应用内副本仍保留。" => {
            "Export cancelled. The received app copy is retained."
        }
        "取消传输" => "Cancel transfer",
        "取消队列已满，文件会话已请求停止；等待真实关闭回执。" => {
            "Cancel queue full. File session stop requested; awaiting confirmed closure."
        }
        "取消队列已满，请重试。" => "Cancel queue full. Try again.",
        "连接已关闭；已确认完成的文件保留，停止不会撤回或删除它们。未完成文件不算成功。" => {
            "Connection closed. Confirmed completed files are retained; stopping does not withdraw or delete them. Incomplete files are not counted as successful."
        }
        "连接已关闭，未完成文件不会标为成功。" => {
            "Connection closed. Incomplete files will not be marked successful."
        }
        "文件接收即将推出。目前可以发送文件。" => {
            "File reception is coming soon. You can send files now."
        }
        "此平台的文件收发即将推出。" => {
            "File transfers on this platform are coming soon."
        }
        "文件超过本平台接收/导出大小上限；Android最多256 MiB，请拒绝此请求。" => {
            "File exceeds this platform's receive/export size limit (256 MiB on Android). Decline this request."
        }
        "选择待发送文件" => "Choose a file to send",
        "选择" => "Choose",
        "接收文件，必须选择尚不存在的新文件" => {
            "Receive file: select a new file that does not already exist"
        }
        "接收" => "Receive",
        "系统文件结果格式无效" => "Invalid system file result",
        "系统文件操作失败，请检查保存位置和剩余空间；可能存在未完成的导出文件。" => {
            "System file operation failed. Check the destination and remaining space; an incomplete export may exist."
        }
        "系统文件选择超时，请关闭选择器后重试。" => {
            "System file picker timed out. Close the picker and try again."
        }
        "系统文件请求已结束" => "System file request ended",
        "系统未返回可发送文件" => "System returned no file to send",
        "系统未返回文件路径" => "System returned no file path",
        "系统文件路径无效" => "Invalid system file path",
        "文件标识无效" => "Invalid file identifier",
        "无法访问应用私有文件区" => "Cannot access app private files",
        "无法创建接收目录" => "Could not create receive directory",
        "文件路径无效" => "Invalid file path",
        "Android文件宿主尚未启用" => "Android file host is not enabled",
        "此平台不使用Android导出操作" => "This platform does not use Android export",
        "成员会话已失效，文件通道已请求停止" => {
            "Member session expired. File channel stop requested"
        }
        "文件通道已停止或正在停止，操作未获准" => {
            "File channel stopped or stopping. Action not allowed"
        }
        "文件关闭owner退出，真实清理未确认" => {
            "File closure task ended; cleanup is unconfirmed"
        }
        "文件关闭回执未返回" => "No file closure receipt returned",
        "文件命令队列已满或关闭，请等待当前操作结束" => {
            "File command queue full or closed. Wait for the current action to finish"
        }
        "文件操作未返回确认；请查看原会话关闭回执" => {
            "File action did not return confirmation. Check the original conversation's closure receipt"
        }
        "取消控制队列已满或关闭，整个文件会话已请求停止" => {
            "Cancel control queue full or closed. Entire file session stop requested"
        }
        "取消未能排队，整个文件会话已请求停止；请等待关闭回执" => {
            "Cancel could not queue. Entire file session stop requested; wait for closure receipt"
        }
        "文件取消未返回确认，请查看原会话关闭回执" => {
            "File cancel did not return confirmation. Check the original conversation's closure receipt"
        }
        "文件帧大小无效，文件通道已停止" => {
            "Invalid file frame size; file channel stopped"
        }
        "文件帧大小无效" => "Invalid file frame size",
        "文件帧队列已满或关闭，不能确认后续帧顺序" => {
            "File frame queue full or closed; later frame order unconfirmed"
        }
        "文件帧未入队，文件通道已请求停止" => {
            "File frame not queued. File channel stop requested"
        }
        "成员或连接已失效，不能建立文件通道" => {
            "Member or connection expired. Cannot establish file channel"
        }
        "文件通道需要运行中的后台owner" => {
            "File channel requires a running background owner"
        }
        "文件会话代次已耗尽，请重新启动应用" => {
            "File session generations exhausted. Restart the app"
        }
        "成员或连接已失效，文件通道已请求停止" => {
            "Member or connection expired. File channel stop requested"
        }
        "文件处理任务已结束，文件通道已请求停止" => {
            "File handling task ended. File channel stop requested"
        }
        "文件处理任务异常退出，宿主清理未完全确认" => {
            "File handling task ended unexpectedly; host cleanup unconfirmed"
        }
        "当前平台文件宿主未启用" => "File host is not enabled on this platform",
        "没有匹配的已展示待确认文件" => "No matching file awaiting confirmation",
        "文件已确认，但索引首次写入失败，关闭时重试" => {
            "File confirmed, but the first index write failed. Retry on closure"
        }
        "企业文件 · 实验功能；文件发送和接收都需要明确确认。" => {
            "Team files · Experimental. Sending and receiving files both require explicit confirmation."
        }
        "已保留16条原会话的文件关闭提示，暂不能打开新的文件收发界面。只能在原账号身份仍有效时确认清除，不会跨账号显示或自动清除。退出应用后不再保留这些提示。" => {
            "16 original conversation file closure notices are retained. A new file transfer interface cannot open yet. Acknowledge and clear notices only while the original account identity is valid. They are not shown across accounts or automatically cleared. Notices are not kept after exiting."
        }
        "文件界面代次重复，请先结束原会话" => {
            "File interface generation repeated. End the original conversation first"
        }
        "文件关闭尚未确认，原会话源副本与私有回执已保留；不能声称传输已安全停止。" => {
            "File closure unconfirmed. Original conversation source copies and private receipts are retained; safe transfer stop cannot be confirmed."
        }
        "文件关闭已确认" => "File closure confirmed",
        "文件关闭未确认；可能已有文件保存，不能据此判定没有保存" => {
            "File closure unconfirmed. Files may have been saved; this does not mean that none were saved"
        }
        "以上仅为已确认的保存结果，清单可能不完整，也可能另有文件已经保存。" => {
            "Only confirmed save results are shown above. The list may be incomplete, and other files may already have been saved."
        }
        "这条提示只在本次运行期间保留。清除提示不会删除已保存的文件。" => {
            "This notice is retained only for the current app session. Clearing it will not delete saved files."
        }
        "已查看，清除提示" => "Acknowledge and clear notice",
        "文件操作繁忙，尚未启动接收。" => "File action busy; reception not started.",
        "取消操作繁忙，文件会话已请求停止；等待关闭回执。" => {
            "Cancel busy; file session stop requested. Awaiting closure receipt."
        }
        "文件操作繁忙，尚未启动新操作。" => {
            "File action busy; no new action started."
        }
        "保存发布已先行开始，不能承诺撤回；等待真实保存回执。" => {
            "Saving has already begun. Withdrawal cannot be guaranteed; waiting for confirmed save receipt."
        }
        "没有对应的活动文件传输" => "No matching active file transfer",
        "企业文件界面拒绝非文件命令" => {
            "Team file interface rejected a non-file command"
        }
        "文件清理未确认，请保留原会话关闭回执" => {
            "File cleanup unconfirmed. Retain the original conversation closure receipt"
        }
        "该企业连接已建立文件通道，不能重复绑定" => {
            "This team connection already has a file channel. Cannot bind it again"
        }
        "企业文件通道未建立" => "Team file channel not established",
        "成员会话已失效，不能继续协商" => {
            "Member session expired. Negotiation cannot continue"
        }
        "连接已失效" => "Connection expired",
        "成员会话已失效，消息未发送" => "Member session expired; message not sent",
        "本地关闭任务异常，关闭未确认" => {
            "Local closure task failed; closure unconfirmed"
        }
        "本地关闭任务缺失，关闭未确认" => {
            "Local closure task missing; closure unconfirmed"
        }
        "旧企业媒体尚有未确认的设备或播放状态，新媒体未启用；请先确认停止。" => {
            "Previous team media has unconfirmed device or playback state. New media is not enabled; confirm stop first."
        }
        "企业会话媒体 · 隐私与停止" => "Team conversation media · Privacy and stopping",
        "立即停止企业媒体" => "Stop team media now",
        "导入缓存未释放，保留至下次清理" => {
            "Import cache not released; retained until next cleanup"
        }
        "尚未连接到对方" => "Not connected to the other person",
        "消息长度无效" => "Invalid message length",
        "系统密钥库不可用或本机聊天密钥丢失，请解锁密钥库或恢复密钥。原记录已保留，无法恢复时可清除本机记录。" => {
            "System key store is unavailable or the local chat key is missing. Unlock the key store or restore the key. Original records are retained. If recovery is impossible, you can clear local records."
        }
        "未找到 /usr/bin/secret-tool。请安装 libsecret-tools（Ubuntu/Debian）和系统密钥环，解锁后重新连接。原记录已保留。" => {
            "/usr/bin/secret-tool was not found. Install libsecret-tools (Ubuntu/Debian) and a system keyring, unlock it, then reconnect. Original records are retained."
        }
        "系统密钥环服务（Secret Service）不可用。请在桌面会话中启动密钥环服务后重新连接。原记录已保留。" => {
            "The system keyring service (Secret Service) is unavailable. Start it in the desktop session and reconnect. Original records are retained."
        }
        "系统密钥环已锁定。请在密码和密钥管理器中解锁默认密钥环后重新连接。原记录已保留。" => {
            "System keyring is locked. Unlock the default keyring in your password and key manager, then reconnect. Original records are retained."
        }
        "无法访问聊天密钥。请检查 Secret Service、解锁密钥环或恢复原密钥，再重新连接。原记录已保留。" => {
            "Cannot access the chat key. Check Secret Service, unlock the keyring or restore the original key, then reconnect. Original records are retained."
        }
        "系统密钥库不可用、密钥丢失或记录验证失败。请解锁密钥库或恢复密钥，原文件已保留。无法恢复时可清除本机记录。" => {
            "System key store unavailable, key missing, or record verification failed. Unlock the key store or restore the key. Original files are retained. If recovery is impossible, you can clear local records."
        }
        "本机聊天记录无法读取，原文件已保留" => {
            "Could not read local chat records; original files retained"
        }
        "此设备无法验证应用链接，请改用网页版 https://l.maplayer.top" => {
            "This device cannot verify app links. Use the web version at https://l.maplayer.top instead."
        }
        "无法确认 Android 应用链接或打开浏览器。请改用网页版 https://l.maplayer.top" => {
            "Unable to verify the Android app link or open a browser. Use the web version at https://l.maplayer.top instead."
        }
        _ => return None,
    })
}
