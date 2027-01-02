//! 产品壳层：消息、会议、通讯录与设置的信息架构与空状态文案。
//! 只放可单测的纯状态与文案，不产生假联系人、假会话、假在线人数或假会议。
//! 文案写给使用者看：说明现在能做什么、下一步去哪，不复述工程约束。

/// 产品用途说明，放在设置页的「关于」。
pub const PURPOSE: &str = "吉吉协同：团队消息、会议和屏幕共享";
/// 预览构建的完整说明，放在设置页。
pub const PREVIEW_LABEL: &str = "实验预览版 · 非正式发布，功能仍在验证，请勿用于正式工作";
pub const NO_CONVERSATION: &str = "选择一个会话开始聊天";
/// 消息只在内存中：用平实的话告诉使用者关闭应用后会清除。
pub const NO_CONVERSATION_HINT: &str = "聊天记录只保留到关闭应用为止。";
pub const EMPTY_MESSAGES: &str = "还没有消息，发一条打个招呼吧。";
pub const COMPOSER_PLACEHOLDER: &str = "输入消息，Enter 发送";
pub const SEND_LABEL: &str = "发送消息";
pub const SEARCH_PLACEHOLDER: &str = "搜索成员或消息";
pub const DIAGNOSTICS_TITLE: &str = "开发者诊断";
pub const DIAGNOSTICS_NOTICE: &str = "仅供开发与排障：手动 P2P 连接码、STUN/TURN、连接指纹、媒体与文件调试。这不是默认产品路径；连接码含网络地址，仅交给可信对方。";
pub const MEETING_START: &str = "立即开会";
pub const MEETING_JOIN: &str = "加入会议";
pub const NO_LIVE_MEETINGS: &str = "本机当前未加入会议；工作区进行中会议列表暂未开放。";

/// 当前构建是否为手动更新的实验预览（GitHub 预览渠道）。
pub const fn is_preview() -> bool {
    cfg!(manual_update_preview)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Page {
    Messages,
    Meeting,
    Members,
    Files,
    Settings,
    Diagnostics,
}

impl Page {
    pub fn shows_conversation_column(self) -> bool {
        self == Page::Messages
    }

    /// 除消息页外都是可滚动的内容页（会议首页、通讯录、设置、诊断）。
    pub fn uses_content_scroll(self) -> bool {
        self != Page::Messages
    }
}

/// 会话列表筛选：只过滤真实会话，不生成未读或群聊数据。
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum ConversationFilter {
    #[default]
    All,
    Unread,
    Group,
}

impl ConversationFilter {
    pub fn label(self) -> &'static str {
        match self {
            ConversationFilter::All => "全部",
            ConversationFilter::Unread => "未读",
            ConversationFilter::Group => "群聊",
        }
    }
}

/// 企业身份面板对壳层公开的摘要；只来自真实身份状态机。
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct IdentitySummary {
    pub configured: bool,
    pub signed_in: bool,
    pub loading: bool,
    pub workspace: Option<String>,
    pub workspace_slug: Option<String>,
    /// 当前工作区真实加载到的只读成员数；未进入工作区时为 0。
    pub members: usize,
}

impl IdentitySummary {
    /// 通讯录页标题下的一行：当前账号与工作区。
    #[allow(dead_code)]
    pub fn workspace_line(&self) -> String {
        self.workspace_line_for(false)
    }
    pub fn workspace_line_for(&self, english: bool) -> String {
        if english {
            if !self.configured {
                return "Enterprise sign-in unavailable".into();
            }
            if self.loading {
                return "Signing in or switching workspace…".into();
            }
            return match (self.signed_in, &self.workspace) {
                (false, _) => "Not signed in".into(),
                (true, None) => "Signed in · No workspace selected".into(),
                (true, Some(name)) => format!("{name} · {} members", self.members),
            };
        }
        if !self.configured {
            return "企业登录暂不可用".into();
        }
        if self.loading {
            return "正在登录或切换工作区…".into();
        }
        match (self.signed_in, &self.workspace) {
            (false, _) => "未登录".into(),
            (true, None) => "已登录 · 尚未进入工作区".into(),
            (true, Some(name)) => format!("{name} · {} 位成员", self.members),
        }
    }

    /// 已配置但未登录、也不在加载中：可以引导去登录。
    pub fn can_sign_in(&self) -> bool {
        self.configured && !self.signed_in && !self.loading
    }
}

/// 会话通道的真实状态（来自传输事件，不推测网络质量）。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Session {
    Offline,
    Connecting,
    Connected,
    Failed(crate::bridge::Failure),
}

impl Session {
    #[allow(dead_code)]
    pub fn line(&self) -> String {
        self.line_for(false)
    }
    pub fn line_for(&self, english: bool) -> String {
        if english {
            return match self {
                Self::Offline => "Not connected".into(),
                Self::Connecting => "Connecting…".into(),
                Self::Connected => "Connected".into(),
                Self::Failed(reason) => format!("Connection failed: {}", reason.detail_for(true)),
            };
        }
        match self {
            Session::Offline => "未连接".into(),
            Session::Connecting => "正在连接…".into(),
            Session::Connected => "已连接".into(),
            Session::Failed(reason) => format!("连接失败：{}", reason.original()),
        }
    }

    pub fn failed(&self) -> bool {
        matches!(self, Session::Failed(_))
    }
}

/// 真实直连会话在列表中的展示；没有未读计数，也不是群聊。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Conversation {
    pub title: String,
    pub unread: bool,
    pub group: bool,
}

pub fn direct_conversation() -> Conversation {
    Conversation {
        title: "直连会话".into(),
        unread: false,
        group: false,
    }
}

/// 当前可见的真实会话；未连接时为空。筛选不会编造会话。
#[allow(dead_code)]
pub fn visible_conversations(
    connected: bool,
    query: &str,
    filter: ConversationFilter,
) -> Vec<Conversation> {
    visible_conversations_for(false, connected, query, filter)
}
pub fn visible_conversations_for(
    english: bool,
    connected: bool,
    query: &str,
    filter: ConversationFilter,
) -> Vec<Conversation> {
    if !connected {
        return Vec::new();
    }
    let mut conversation = direct_conversation();
    let query = query.trim();
    let translated = crate::lang::select(english, "直连会话", "Direct chat");
    if !query.is_empty() && !conversation.title.contains(query) && !translated.contains(query) {
        return Vec::new();
    }
    if english {
        conversation.title = translated.into();
    }
    match filter {
        ConversationFilter::All => vec![conversation],
        ConversationFilter::Unread if conversation.unread => vec![conversation],
        ConversationFilter::Group if conversation.group => vec![conversation],
        _ => Vec::new(),
    }
}

/// 会话列表为空时的标题与说明。已连接时按筛选说明，未连接时按身份状态说明下一步。
pub fn conversation_empty(
    identity: &IdentitySummary,
    connected: bool,
    filter: ConversationFilter,
    query: &str,
) -> (&'static str, &'static str) {
    if connected {
        if !query.trim().is_empty() {
            return ("没有匹配的会话", "换个关键词试试。");
        }
        return match filter {
            ConversationFilter::All => ("暂无会话", "新的会话会显示在这里。"),
            ConversationFilter::Unread => ("暂无未读消息", ""),
            ConversationFilter::Group => ("没有群聊", "加入的群聊会显示在这里。"),
        };
    }
    if !identity.configured {
        ("还没有团队会话", "企业登录暂不可用。")
    } else if identity.loading {
        ("正在加载会话…", "")
    } else if !identity.signed_in {
        ("还没有团队会话", "登录企业账号后，团队会话会显示在这里。")
    } else if identity.workspace.is_none() {
        ("还没有团队会话", "进入一个工作区后，团队会话会显示在这里。")
    } else {
        ("还没有团队会话", "有人给你发消息后，会话会显示在这里。")
    }
}

/// 通讯录页的标题与说明；不生成示例联系人或在线状态。
#[allow(dead_code)]
pub fn members_empty(identity: &IdentitySummary) -> (&'static str, String) {
    members_empty_for(identity, false)
}
pub fn members_empty_for(identity: &IdentitySummary, english: bool) -> (&'static str, String) {
    if english {
        if !identity.configured {
            return (
                "Contacts unavailable",
                "Enterprise sign-in is unavailable in this version.".into(),
            );
        }
        if identity.loading {
            return ("Loading members…", String::new());
        }
        if !identity.signed_in {
            return (
                "Sign in to view contacts",
                "Sign in with your organization account to see workspace members.".into(),
            );
        }
        if identity.workspace.is_none() {
            return (
                "Select a workspace",
                "Select a workspace to see its members.".into(),
            );
        }
        if identity.members > 0 {
            return (
                "Workspace members",
                format!("{} members in total.", identity.members),
            );
        }
        return (
            "No members yet",
            "There are no visible members in this workspace yet.".into(),
        );
    }
    if !identity.configured {
        ("通讯录暂不可用", "此版本未接入企业登录。".into())
    } else if identity.loading {
        ("正在加载成员…", String::new())
    } else if !identity.signed_in {
        (
            "登录后查看通讯录",
            "登录企业账号后，可以看到工作区成员。".into(),
        )
    } else if identity.workspace.is_none() {
        ("选择一个工作区", "进入工作区后，可以看到它的成员。".into())
    } else if identity.members > 0 {
        ("工作区成员", format!("共 {} 位成员。", identity.members))
    } else {
        ("暂无成员", "这个工作区还没有可见成员。".into())
    }
}

/// 只向生产 Web 入口传递已选工作区的路径段，不附带登录凭据。
pub fn meeting_url(identity: &IdentitySummary, origin: Option<&str>) -> Option<String> {
    if !identity.configured
        || !identity.signed_in
        || identity.loading
        || identity.workspace.is_none()
        || origin != Some("https://l.maplayer.top")
    {
        return None;
    }
    let slug = identity.workspace_slug.as_deref()?;
    if slug.is_empty()
        || slug.len() > 63
        || !slug
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return None;
    }
    Some(format!("https://l.maplayer.top/w/{slug}/meeting"))
}

#[cfg(any(not(feature = "experimental-enterprise-meeting"), test))]
pub fn meeting_unavailable(identity: &IdentitySummary) -> &'static str {
    if !identity.configured {
        "企业会议暂不可用。"
    } else if !identity.signed_in {
        "登录企业账号后，可以从会话里发起会议。"
    } else if identity.workspace.is_none() {
        "进入一个工作区后，可以从会话里发起会议。"
    } else {
        "当前工作区暂无法发起会议，请确认已完成工作区切换。"
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize, serde::Deserialize)]
pub enum Delivery {
    /// 已提交给后台，尚未确认交给加密通道。
    Sending,
    /// 已交给加密数据通道；协议没有送达/已读回执，不宣称对方已收到。
    Sent,
    Failed,
}

#[derive(Clone, PartialEq, Eq, Debug, serde::Serialize, serde::Deserialize)]
pub struct Message {
    pub id: crate::collaboration::MessageId,
    pub mine: bool,
    pub text: String,
    pub delivery: Delivery,
    pub at: std::time::SystemTime,
}

pub const MESSAGE_LIMIT: usize = 1000;

impl Message {
    pub fn status(&self) -> Option<&'static str> {
        if !self.mine {
            return None;
        }
        Some(match self.delivery {
            Delivery::Sending => "发送中…",
            Delivery::Sent => "已送出",
            Delivery::Failed => "发送失败",
        })
    }

    pub fn continues(&self, previous: &Self) -> bool {
        self.mine == previous.mine
            && self
                .at
                .duration_since(previous.at)
                .is_ok_and(|elapsed| elapsed.as_secs() < 60)
    }

    pub fn time_label(&self) -> String {
        crate::local_time::clock_label(self.at)
    }

    #[allow(dead_code)]
    pub fn label(&self) -> String {
        self.label_for(false)
    }
    pub fn label_for(&self, english: bool) -> String {
        if english {
            if !self.mine {
                return format!("Peer: {}", self.text);
            }
            let status = self
                .status()
                .map(|s| crate::lang::known_for(true, s))
                .unwrap_or("");
            return format!("Me ({status}): {}", self.text);
        }
        if !self.mine {
            return format!("对方：{}", self.text);
        }
        format!("我（{}）：{}", self.status().unwrap_or(""), self.text)
    }
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(crate) fn record(messages: &mut Vec<Message>, row: Message) {
    if let Some(previous) = messages.iter_mut().find(|m| m.id == row.id) {
        *previous = row;
    } else {
        push(messages, row);
    }
}

fn push(messages: &mut Vec<Message>, message: Message) {
    if messages.len() >= MESSAGE_LIMIT {
        messages.remove(0);
    }
    messages.push(message);
}

pub fn pending(messages: &mut Vec<Message>, text: String) {
    push(
        messages,
        Message {
            id: crate::collaboration::MessageId::local(),
            mine: true,
            text,
            delivery: Delivery::Sending,
            at: std::time::SystemTime::now(),
        },
    );
}

pub fn received(messages: &mut Vec<Message>, text: String) {
    push(
        messages,
        Message {
            id: crate::collaboration::MessageId::local(),
            mine: false,
            text,
            delivery: Delivery::Sent,
            at: std::time::SystemTime::now(),
        },
    );
}

/// 后台确认已交给通道：只更新对应的发送中消息。
pub fn queued(messages: &mut Vec<Message>, text: &str) {
    match messages
        .iter_mut()
        .rev()
        .find(|m| m.mine && m.delivery == Delivery::Sending && m.text == text)
    {
        Some(message) => message.delivery = Delivery::Sent,
        None => push(
            messages,
            Message {
                id: crate::collaboration::MessageId::local(),
                mine: true,
                text: text.into(),
                delivery: Delivery::Sent,
                at: std::time::SystemTime::now(),
            },
        ),
    }
}

/// 通道报错：仍处于发送中的消息标为失败，绝不显示为已送出。
pub fn failed(messages: &mut [Message]) {
    for message in messages
        .iter_mut()
        .filter(|m| m.mine && m.delivery == Delivery::Sending)
    {
        message.delivery = Delivery::Failed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed_in(workspace: Option<&str>, members: usize) -> IdentitySummary {
        IdentitySummary {
            configured: true,
            signed_in: true,
            loading: false,
            workspace: workspace.map(str::to_owned),
            workspace_slug: workspace.map(str::to_owned),
            members,
        }
    }

    #[test]
    fn english_labels_preserve_user_workspace_message_and_filter_values() {
        assert_eq!(
            signed_in(Some("设置"), 3).workspace_line_for(true),
            "设置 · 3 members"
        );
        assert_eq!(
            visible_conversations_for(true, true, "直连会话", ConversationFilter::All)[0].title,
            "Direct chat"
        );
        assert_eq!(
            visible_conversations_for(true, true, "Direct chat", ConversationFilter::All)[0].title,
            "Direct chat"
        );
        assert!(
            visible_conversations_for(true, true, "Direct chat", ConversationFilter::Unread)
                .is_empty()
        );
        let message = Message {
            id: crate::collaboration::MessageId::local(),
            mine: false,
            text: "设置".into(),
            delivery: Delivery::Sent,
            at: std::time::UNIX_EPOCH,
        };
        assert_eq!(message.label_for(true), "Peer: 设置");
        assert_eq!(message.label_for(false), "对方：设置");
    }

    #[test]
    fn workspace_line_follows_each_identity_state() {
        let mut s = IdentitySummary::default();
        assert_eq!(s.workspace_line(), "企业登录暂不可用");
        assert!(!s.can_sign_in());
        s.configured = true;
        assert_eq!(s.workspace_line(), "未登录");
        assert!(s.can_sign_in());
        s.loading = true;
        assert!(s.workspace_line().contains("正在"));
        assert!(!s.can_sign_in());
        let s = signed_in(None, 0);
        assert_eq!(s.workspace_line(), "已登录 · 尚未进入工作区");
        let s = signed_in(Some("研发部"), 3);
        assert_eq!(s.workspace_line(), "研发部 · 3 位成员");
    }

    #[test]
    fn members_empty_matches_loaded_directory() {
        let (title, _) = members_empty(&IdentitySummary::default());
        assert_eq!(title, "通讯录暂不可用");
        let (title, body) = members_empty(&signed_in(Some("研发部"), 0));
        assert_eq!(title, "暂无成员");
        assert!(!body.is_empty());
        let (title, body) = members_empty(&signed_in(Some("研发部"), 2));
        assert_eq!(title, "工作区成员");
        assert!(body.contains("共 2 位成员"), "{body}");
        let (title, _) = members_empty(&signed_in(None, 0));
        assert_eq!(title, "选择一个工作区");
    }

    #[test]
    fn conversation_empty_guides_the_next_step_without_fake_contacts() {
        let all = ConversationFilter::All;
        let mut s = IdentitySummary::default();
        let (_, body) = conversation_empty(&s, false, all, "");
        assert!(body.contains("企业登录暂不可用"));
        s.configured = true;
        let (_, body) = conversation_empty(&s, false, all, "");
        assert!(body.contains("登录企业账号"));
        s.loading = true;
        assert_eq!(conversation_empty(&s, false, all, "").0, "正在加载会话…");
        let s = signed_in(None, 0);
        assert!(conversation_empty(&s, false, all, "").1.contains("工作区"));
        let s = signed_in(Some("w"), 0);
        let (title, _) = conversation_empty(&s, true, all, "找不到");
        assert_eq!(title, "没有匹配的会话");
        let unread = ConversationFilter::Unread;
        assert_eq!(conversation_empty(&s, true, unread, "").0, "暂无未读消息");
    }

    #[test]
    fn meeting_link_uses_only_the_selected_workspace() {
        let origin = Some("https://l.maplayer.top");
        let mut s = signed_in(Some("qa-1"), 2);
        s.workspace = Some("显示名称".into());
        assert_eq!(
            meeting_url(&s, origin).as_deref(),
            Some("https://l.maplayer.top/w/qa-1/meeting")
        );
        assert!(meeting_url(&s, Some("https://other.invalid")).is_none());
        s.loading = true;
        assert!(meeting_url(&s, origin).is_none());
        s.loading = false;
        s.signed_in = false;
        assert!(meeting_url(&s, origin).is_none());
        s.signed_in = true;
        for slug in ["", "../a", "a?token", "a#x", "%2f", "a/b"] {
            s.workspace_slug = Some(slug.into());
            assert!(meeting_url(&s, origin).is_none());
        }
    }

    #[test]
    fn meeting_entry_explains_why_it_is_unavailable() {
        let mut s = IdentitySummary::default();
        assert!(meeting_unavailable(&s).contains("企业会议暂不可用"));
        s.configured = true;
        assert!(meeting_unavailable(&s).contains("登录企业账号"));
        assert!(meeting_unavailable(&signed_in(None, 0)).contains("工作区"));
        assert!(meeting_unavailable(&signed_in(Some("w"), 1)).contains("暂无法发起会议"));
    }

    #[test]
    fn messages_group_only_adjacent_same_sender_under_one_minute() {
        use std::time::{Duration, UNIX_EPOCH};
        let previous = Message {
            id: crate::collaboration::MessageId::local(),
            mine: true,
            text: "第一条".into(),
            delivery: Delivery::Sent,
            at: UNIX_EPOCH + Duration::from_secs(60),
        };
        let mut next = previous.clone();
        next.at += Duration::from_secs(59);
        assert!(next.continues(&previous));
        next.at += Duration::from_secs(1);
        assert!(!next.continues(&previous));
        next.at = previous.at;
        next.mine = false;
        assert!(!next.continues(&previous));
        assert!(!previous.continues(&Message {
            at: previous.at + Duration::from_secs(1),
            ..previous.clone()
        }));
    }

    #[test]
    fn visible_conversations_only_include_a_real_direct_session() {
        assert!(visible_conversations(false, "", ConversationFilter::All).is_empty());
        let all = visible_conversations(true, "", ConversationFilter::All);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].title, "直连会话");
        assert!(visible_conversations(true, "直连", ConversationFilter::All).len() == 1);
        assert!(visible_conversations(true, "没有这个", ConversationFilter::All).is_empty());
        assert!(visible_conversations(true, "", ConversationFilter::Unread).is_empty());
        assert!(visible_conversations(true, "", ConversationFilter::Group).is_empty());
    }

    #[test]
    fn session_lines_distinguish_offline_loading_and_failure() {
        assert_eq!(Session::Offline.line(), "未连接");
        assert_eq!(Session::Connecting.line(), "正在连接…");
        assert_eq!(Session::Failed("ice".into()).line(), "连接失败：ice");
        assert_eq!(Session::Connected.line(), "已连接");
        assert!(Session::Failed("ice".into()).failed());
        assert!(!Session::Offline.failed());
    }

    #[test]
    fn message_delivery_never_claims_receipt() {
        let mut m = Vec::new();
        pending(&mut m, "你好".into());
        assert_eq!(m[0].label(), "我（发送中…）：你好");
        queued(&mut m, "你好");
        assert_eq!(m[0].label(), "我（已送出）：你好");
        assert!(!m[0].label().contains("已读"));
        assert!(!m[0].label().contains("已送达"));
        pending(&mut m, "第二条".into());
        failed(&mut m);
        assert_eq!(m[1].delivery, Delivery::Failed);
        assert_eq!(
            m[0].delivery,
            Delivery::Sent,
            "已送出的消息不受后续错误影响"
        );
        received(&mut m, "收到".into());
        assert_eq!(m[2].label(), "对方：收到");
    }

    #[test]
    fn message_history_is_bounded() {
        let mut m = Vec::new();
        for i in 0..(MESSAGE_LIMIT + 5) {
            received(&mut m, i.to_string());
        }
        assert_eq!(m.len(), MESSAGE_LIMIT);
        assert_eq!(m[0].text, "5");
    }

    #[test]
    fn preview_channel_requires_absence_of_mandatory_updates() {
        assert_eq!(
            is_preview(),
            cfg!(feature = "github-manual-updates")
                && !cfg!(any(
                    feature = "macos-auto-update",
                    feature = "windows-auto-update",
                    feature = "android-auto-update"
                ))
                && option_env!("SURREAL_UPDATE_CONFIG_JSON").is_none()
        );
    }

    #[test]
    fn only_the_message_page_uses_the_conversation_column() {
        assert!(Page::Messages.shows_conversation_column());
        assert!(!Page::Messages.uses_content_scroll());
        for page in [
            Page::Meeting,
            Page::Members,
            Page::Files,
            Page::Settings,
            Page::Diagnostics,
        ] {
            assert!(!page.shows_conversation_column());
            assert!(page.uses_content_scroll());
        }
    }
}
