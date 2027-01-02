//! 只使用构建时固定的企业端点。令牌留在后台内存，不交给 UI、不写日志或磁盘。
use crate::ui;
#[cfg(feature = "experimental-enterprise-files")]
mod confirmed_file_index;
mod directory_screen;
mod file_screen;
mod member_dialog_screen;
use nsh_core::element::AnyElement;
use nsh_core::prelude::*;
use std::sync::Arc;
use surreal_ck_native_identity::{
    IdentityClient, IdentityConfig, IdentityError, Member, Session, SurrealConfig, Workspace,
    WorkspaceRole, load_members,
};

#[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
use surreal_ck_native_identity::LoopbackReceiver;

enum Command {
    Login(u64),
    Switch(u64, String),
    Logout(u64, &'static str),
    #[cfg(feature = "experimental-enterprise-signaling")]
    Chat(u64, u64, enterprise_chat::Action),
    #[cfg(feature = "experimental-enterprise-signaling")]
    Group(u64, u64, enterprise_chat::parallel_v2::Request),
}
pub(crate) enum Event {
    /// 会议 actor 的代际化更新；u64 为会议代际，epoch 由外层元组携带。
    #[cfg(feature = "experimental-enterprise-meeting")]
    Meeting(u64, crate::ui::meeting::MeetingUpdate),
    #[cfg(feature = "experimental-enterprise-files")]
    FileTools(
        u64,
        crate::enterprise_files::FileHandle,
        tokio::sync::mpsc::Receiver<crate::enterprise_files::FileNotice>,
    ),
    #[cfg(feature = "experimental-enterprise-media")]
    MediaTools(
        u64,
        crate::enterprise_peer::LeaseObserver,
        crate::call_bridge::EnterpriseMediaHandle,
        tokio::sync::watch::Receiver<crate::call_bridge::EnterpriseCaptureState>,
    ),
    #[cfg(feature = "experimental-enterprise-media")]
    Media(u64, crate::call_bridge::Notice),
    #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
    OpenBrowser(String),
    #[cfg(all(target_os = "android", feature = "android-native-oauth"))]
    BrowserOpened,
    Ready(DirectoryView, String),
    Failed(String),
    Cleared(String),
    #[cfg(feature = "experimental-enterprise-signaling")]
    Chat(u64, enterprise_chat::Update),
    #[cfg(feature = "experimental-enterprise-signaling")]
    GroupScope(u64, bool),
    #[cfg(feature = "experimental-enterprise-signaling")]
    GroupSnapshot(u64, enterprise_chat::parallel_v2::Snapshot),
    #[cfg(feature = "experimental-enterprise-signaling")]
    GroupClosed(u64),
    #[cfg(feature = "experimental-enterprise-signaling")]
    GroupReply(u64, Result<enterprise_chat::parallel_v2::Response, String>),
}

pub(crate) fn configured() -> Result<(IdentityClient, SurrealConfig), String> {
    let required = |v: Option<&'static str>| {
        v.ok_or_else(|| "企业原生登录尚未配置：需要已注册回调和匹配的客户端。".to_owned())
    };
    let mut config = IdentityConfig::new(
        required(option_env!("SURREAL_CK_OIDC_ISSUER"))?,
        required(option_env!("SURREAL_CK_API_BASE_URL"))?,
        required(option_env!("SURREAL_CK_OIDC_CLIENT_ID"))?,
        required(option_env!("SURREAL_CK_OIDC_AUDIENCE"))?,
        required(option_env!("SURREAL_CK_NATIVE_REDIRECT_URI"))?,
    )
    .map_err(|e| e.to_string())?;
    match option_env!("SURREAL_CK_OIDC_TOKEN_MODE").unwrap_or("confidential-proxy") {
        "confidential-proxy" => {}
        "public-pkce-discovery" => {
            let hosts = required(option_env!("SURREAL_CK_OIDC_ALLOWED_HOSTS"))?;
            let hosts: Vec<&str> = hosts
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            config = config
                .with_public_pkce_discovery(&hosts)
                .map_err(|e| e.to_string())?;
        }
        _ => return Err("企业登录模式配置无效，不会回退到其他登录通道。".into()),
    }
    let database = SurrealConfig::new(
        required(option_env!("SURREAL_CK_SURREAL_URL"))?,
        option_env!("SURREAL_CK_SURREAL_NS")
            .filter(|ns| !ns.is_empty())
            .unwrap_or("main"),
    )
    .map_err(|e| e.to_string())?;
    Ok((IdentityClient::new(config), database))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct WorkspaceChoice {
    pending: bool,
    slug: String,
    name: String,
    role: &'static str,
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct DirectoryMember {
    id: String,
    name: String,
    email: String,
    pending: bool,
    admin: bool,
}
/// UI 只持有权威 API 返回的展示数据，不持有 JWT、Session 或 callback。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DirectoryView {
    workspaces: Vec<WorkspaceChoice>,
    selected_slug: Option<String>,
    members: Vec<DirectoryMember>,
    /// Presentation-only read status; never used to authorize a request.
    member_read_failed: bool,
    #[cfg(feature = "experimental-enterprise-signaling")]
    chat_members: Vec<enterprise_chat::MemberChoice>,
    #[cfg(feature = "experimental-enterprise-signaling")]
    can_chat: bool,
}
impl DirectoryView {
    fn from_workspaces(workspaces: &[Workspace]) -> Self {
        Self {
            workspaces: workspaces
                .iter()
                .map(|workspace| WorkspaceChoice {
                    pending: workspace.pending,
                    slug: workspace.slug.clone(),
                    name: workspace.name.clone(),
                    role: if workspace.role == WorkspaceRole::Admin {
                        "管理员"
                    } else {
                        "成员"
                    },
                })
                .collect(),
            ..Self::default()
        }
    }
    /// `record_identity`：后台已持有本工作区经验证的 participant RECORD 会话
    /// （普通成员原 token，或管理员经 collaboration-scope 降级所得）。
    fn select(&mut self, workspace: &Workspace, members: Vec<Member>, record_identity: bool) {
        self.selected_slug = Some(workspace.slug.clone());
        self.member_read_failed = false;
        #[cfg(not(feature = "experimental-enterprise-signaling"))]
        let _ = record_identity;
        #[cfg(feature = "experimental-enterprise-signaling")]
        {
            self.can_chat = record_identity;
            self.chat_members = members
                .iter()
                .map(|member| enterprise_chat::MemberChoice {
                    id: member.id.clone(),
                    name: member
                        .display_name
                        .clone()
                        .unwrap_or_else(|| member.email.clone()),
                    pending: member.pending,
                })
                .collect();
        }
        self.members = members
            .into_iter()
            .map(|member| DirectoryMember {
                id: member.id,
                name: member.display_name.unwrap_or_else(|| member.email.clone()),
                email: member.email,
                pending: member.pending,
                admin: member.is_admin,
            })
            .collect();
    }
}
struct Directory {
    /// 工作区选择 / 管理员专用 HTTP API 使用的原会话（管理员仍为 ac=admin）。
    session: Arc<Session>,
    /// 成员目录与信令使用的 participant RECORD 会话；没有时不得启用聊天。
    #[cfg_attr(not(feature = "experimental-enterprise-signaling"), allow(dead_code))]
    collaboration: Option<Arc<Session>>,
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        feature = "experimental-native-roster-sfu"
    ))]
    roster: Option<crate::roster_actor::HostScope>,
    view: DirectoryView,
    message: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Idle,
    Login,
    Switch,
    Ready,
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct IdentityViewState {
    epoch: u64,
    phase: Phase,
    signed_in: bool,
    status: String,
    directory: DirectoryView,
    /// UI status only; a failed switch keeps the existing DirectoryView unchanged.
    directory_switch_failed: bool,
    #[cfg(feature = "experimental-enterprise-signaling")]
    chat: enterprise_chat::ViewState,
}
impl IdentityViewState {
    fn new(available: bool) -> Self {
        Self {
            epoch: 0,
            phase: Phase::Idle,
            signed_in: false,
            status: if available {
                "尚未登录"
            } else {
                "此版本暂不支持企业登录。"
            }
            .into(),
            directory: DirectoryView::default(),
            directory_switch_failed: false,
            #[cfg(feature = "experimental-enterprise-signaling")]
            chat: enterprise_chat::ViewState::default(),
        }
    }
    fn display_status(&self, english: bool) -> String {
        if !english {
            return crate::lang::display_status(false, &self.status);
        }
        if self.phase == Phase::Switch {
            // User-owned workspace name is not translated.
            if let Some(name) = self
                .status
                .strip_prefix("正在接受 ")
                .and_then(|v| v.strip_suffix(" 的邀请…"))
            {
                return format!("Accepting invitation from {name}…");
            }
            if let Some(name) = self
                .status
                .strip_prefix("正在切换至 ")
                .and_then(|v| v.strip_suffix("；完成前保留当前会话和成员。"))
            {
                return format!(
                    "Switching to {name}; current conversations and members are retained until completion."
                );
            }
        }
        if let Some(workspace) = self
            .directory
            .workspaces
            .iter()
            .find(|w| self.directory.selected_slug.as_deref() == Some(w.slug.as_str()))
        {
            let start = format!("已验证登录 · {}", workspace.name);
            if let Some(note) = self.status.strip_prefix(&start) {
                let note = if let Some(error) = note
                    .strip_prefix("（协作身份未取得：")
                    .and_then(|v| v.strip_suffix("；聊天未启用）"))
                {
                    format!(
                        " (Collaboration identity unavailable: {error}; chat is not enabled)"
                    )
                } else {
                    crate::lang::display_status(true, note)
                };
                return format!("Identity verified · {}{note}", workspace.name);
            }
        }
        match self.status.as_str() {
            "本机已退出，无法打开浏览器。请到认证中心退出。 / Signed out locally. Open the identity service to finish signing out." => {
                "Signed out locally. Open the identity service to finish signing out.".into()
            }
            "本机已退出，请在浏览器确认退出认证中心。 / Signed out locally. Confirm sign-out in your browser." => {
                "Signed out locally. Confirm sign-out in your browser.".into()
            }
            _ => {
                crate::bridge::display_error(true, &crate::lang::display_status(true, &self.status))
            }
        }
    }
    fn busy(&self) -> bool {
        matches!(self.phase, Phase::Login | Phase::Switch)
    }
    fn next_epoch(&self) -> u64 {
        self.epoch.wrapping_add(1)
    }
    fn clear(&mut self, epoch: u64, message: String) {
        #[cfg(feature = "experimental-enterprise-signaling")]
        self.chat.invalidate();
        self.epoch = epoch;
        self.phase = Phase::Idle;
        self.signed_in = false;
        self.directory = DirectoryView::default();
        self.directory_switch_failed = false;
        self.status = message;
    }
    fn begin_login(&mut self) -> u64 {
        let id = self.next_epoch();
        self.clear(id, "正在准备系统浏览器登录…".into());
        self.phase = Phase::Login;
        id
    }
    fn begin_switch(&mut self, slug: &str) -> Option<u64> {
        if self.phase != Phase::Ready || !self.signed_in {
            return None;
        }
        let target = self
            .directory
            .workspaces
            .iter()
            .find(|workspace| workspace.slug == slug)?;
        self.status = if target.pending {
            format!("正在接受 {} 的邀请…", target.name)
        } else {
            format!("正在切换至 {}；完成前保留当前会话和成员。", target.name)
        };
        #[cfg(feature = "experimental-enterprise-signaling")]
        self.chat.invalidate();
        self.epoch = self.next_epoch();
        self.phase = Phase::Switch;
        self.directory_switch_failed = false;
        Some(self.epoch)
    }
    /// 返回的 URL 只交给系统浏览器；其余事件不能触发任何外部动作。
    fn apply(&mut self, id: u64, event: Event) -> Option<String> {
        if id != self.epoch {
            return None;
        }
        match event {
            #[cfg(feature = "experimental-enterprise-signaling")]
            Event::Chat(generation, update) if self.phase == Phase::Ready && self.signed_in => {
                self.chat.apply(generation, update);
            }
            Event::Ready(view, message) if self.busy() => {
                self.directory = view;
                self.directory_switch_failed = false;
                self.status = message;
                self.phase = Phase::Ready;
                self.signed_in = true;
            }
            Event::Failed(message) if self.busy() => {
                self.directory_switch_failed = self.signed_in;
                self.status = message;
                self.phase = if self.signed_in {
                    Phase::Ready
                } else {
                    Phase::Idle
                };
            }
            Event::Cleared(message) => self.clear(id, message),
            #[cfg(all(target_os = "android", feature = "android-native-oauth"))]
            Event::BrowserOpened if self.phase == Phase::Login => {
                self.status = "请在浏览器中完成登录。".into();
            }
            #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
            Event::OpenBrowser(url) if self.phase == Phase::Login => {
                self.status = "请在浏览器中完成登录。".into();
                return Some(url);
            }
            _ => {}
        }
        None
    }
}
/// 过期也会关闭结果闸门，避免同一 epoch 已排队的迟到结果重新建立会话。
#[derive(Default)]
struct CompletionGate {
    epoch: u64,
    accepting: bool,
}
impl CompletionGate {
    fn start(&mut self, id: u64) {
        self.epoch = id;
        self.accepting = true;
    }
    fn invalidate(&mut self, id: u64) {
        self.epoch = id;
        self.accepting = false;
    }
    fn finish(&mut self, id: u64) -> bool {
        if self.epoch != id || !self.accepting {
            return false;
        }
        self.accepting = false;
        true
    }
}

async fn login_directory(
    id: u64,
    out: async_channel::Sender<(u64, Event)>,
) -> Result<Directory, String> {
    let (client, database) = configured()?;
    let attempt = client
        .begin_login_async()
        .await
        .map_err(|error| error.to_string())?;
    #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
    let callback = {
        let receiver = LoopbackReceiver::bind(&attempt).map_err(|error| error.to_string())?;
        out.send((
            id,
            Event::OpenBrowser(attempt.authorization_url().to_owned()),
        ))
        .await
        .map_err(|_| "登录界面已关闭".to_owned())?;
        receiver
            .receive(&attempt)
            .await
            .map_err(|error| error.to_string())?
    };
    #[cfg(all(target_os = "android", feature = "android-native-oauth"))]
    let callback = {
        let receiver = crate::android_oauth::AndroidReceiver::bind(&attempt)?;
        receiver.open_browser(attempt.authorization_url())?;
        out.send((id, Event::BrowserOpened))
            .await
            .map_err(|_| "登录界面已关闭".to_owned())?;
        receiver.receive(&attempt).await?
    };
    let session = Arc::new(
        attempt
            .finish_async(callback)
            .await
            .map_err(|error| error.to_string())?,
    );
    let workspaces = client
        .list_workspaces_async(&session)
        .await
        .map_err(|error| error.to_string())?;
    let mut view = DirectoryView::from_workspaces(&workspaces.workspaces);
    let mut message = if view.workspaces.is_empty() {
        "身份已验证，尚无可访问工作区，请联系管理员。"
    } else {
        "身份已验证，请选择工作区以加载成员。"
    }
    .to_owned();
    let mut collaboration = None;
    // 只读取 token 已有的真实当前 scope，不取第一个 workspace、不调用 scope 切换。
    if let Some(current) = workspaces.workspaces.iter().find(|workspace| {
        !workspace.pending && Some(workspace.db_name.as_str()) == session.database()
    }) {
        let (collab, collab_note) = collaboration_scope(&client, &session, &current.slug).await;
        collaboration = collab;
        let reader = collaboration.as_ref().unwrap_or(&session);
        match load_members(&client, reader, &database, &current.slug).await {
            Ok(members) => {
                view.select(current, members, collaboration.is_some());
                message = format!("已验证登录 · {}{collab_note}", current.name);
            }
            Err(IdentityError::WorkspaceNotSelected) => {}
            Err(error) => {
                view.member_read_failed = true;
                message = format!(
                    "身份已验证，当前工作区成员读取失败：{error}。可明确选择工作区后重试。"
                );
            }
        }
    }
    session
        .ensure_current()
        .map_err(|error| error.to_string())?;
    Ok(Directory {
        #[cfg(all(
            any(target_os = "linux", target_os = "android"),
            feature = "experimental-native-roster-sfu"
        ))]
        roster: workspaces
            .workspaces
            .iter()
            .find(|workspace| {
                !workspace.pending && Some(workspace.db_name.as_str()) == session.database()
            })
            .and_then(|workspace| {
                crate::roster_actor::HostScope::new(&client, &session, workspace)
            }),
        session,
        collaboration,
        view,
        message,
    })
}
/// 已选工作区内取得协作会话。管理员降级失败时保留原管理员会话（只读成员仍可用），
/// 仅不启用聊天；不从成员列表挑选或拼接 sender。
async fn collaboration_scope(
    client: &IdentityClient,
    session: &Arc<Session>,
    slug: &str,
) -> (Option<Arc<Session>>, String) {
    match client
        .collaboration_session_async(session.clone(), slug.to_owned())
        .await
    {
        Ok(next) if next.ensure_current().is_ok() => (Some(next), String::new()),
        Ok(_) => (None, "（协作身份已过期，聊天未启用）".into()),
        Err(error) => (None, format!("（协作身份未取得：{error}；聊天未启用）")),
    }
}
async fn switch_directory(previous: Arc<Session>, slug: String) -> Result<Directory, String> {
    let (client, database) = configured()?;
    let session = Arc::new(
        client
            .switch_workspace_async(previous, slug.clone())
            .await
            .map_err(|error| error.to_string())?,
    );
    let workspaces = client
        .list_workspaces_async(&session)
        .await
        .map_err(|error| error.to_string())?;
    let target = workspaces
        .workspaces
        .iter()
        .find(|workspace| workspace.slug == slug && !workspace.pending)
        .ok_or_else(|| "目标工作区不再出现在可访问列表中".to_owned())?;
    let (collaboration, collab_note) = collaboration_scope(&client, &session, &slug).await;
    let members = load_members(
        &client,
        collaboration.as_ref().unwrap_or(&session),
        &database,
        &slug,
    )
    .await
    .map_err(|error| error.to_string())?;
    session
        .ensure_current()
        .map_err(|error| error.to_string())?;
    let mut view = DirectoryView::from_workspaces(&workspaces.workspaces);
    view.select(target, members, collaboration.is_some());
    Ok(Directory {
        #[cfg(all(
            any(target_os = "linux", target_os = "android"),
            feature = "experimental-native-roster-sfu"
        ))]
        roster: crate::roster_actor::HostScope::new(&client, &session, target),
        session,
        collaboration,
        view,
        message: format!("已验证登录 · {}{collab_note}", target.name),
    })
}
fn abort(pending: &mut Option<tokio::task::JoinHandle<()>>) {
    if let Some(job) = pending.take() {
        job.abort();
    }
}
// One group coordinator is owned by the verified workspace, not by an
// individual conversation, UI mount or legacy parallel lane.
#[cfg(feature = "experimental-enterprise-signaling")]
#[derive(Default)]
struct GroupWorker {
    generation: u64,
    actor: Option<enterprise_chat::parallel_v2::Handle>,
    watch: Option<tokio::task::JoinHandle<()>>,
    reply: Option<tokio::task::JoinHandle<()>>,
}
#[cfg(feature = "experimental-enterprise-signaling")]
impl GroupWorker {
    async fn stop(
        &mut self,
        epoch: u64,
        out: &async_channel::Sender<(u64, Event)>,
    ) -> Result<(), String> {
        self.generation = self.generation.wrapping_add(1);
        if let Some(actor) = self.actor.as_mut() {
            actor.request_stop();
        }
        abort(&mut self.watch);
        abort(&mut self.reply);
        let _ = out
            .send((epoch, Event::GroupScope(self.generation, false)))
            .await;
        if let Some(actor) = self.actor.as_mut() {
            actor.stop().await?;
        }
        self.actor = None;
        Ok(())
    }
    async fn start(
        &mut self,
        epoch: u64,
        directory: Option<&Directory>,
        out: &async_channel::Sender<(u64, Event)>,
    ) {
        if self.actor.is_some() {
            return;
        }
        let Some(d) = directory.filter(|d| d.view.can_chat && d.session.ensure_current().is_ok())
        else {
            return;
        };
        let Some(session) = d
            .collaboration
            .clone()
            .filter(|s| s.ensure_current().is_ok())
        else {
            return;
        };
        let Some(slug) = d.view.selected_slug.clone() else {
            return;
        };
        self.generation = self.generation.wrapping_add(1);
        let generation = self.generation;
        let actor = enterprise_chat::parallel_v2::start(session, slug, d.view.chat_members.clone());
        let updates = actor.updates.clone();
        self.actor = Some(actor);
        if out
            .send((epoch, Event::GroupScope(generation, true)))
            .await
            .is_err()
        {
            return;
        }
        let out = out.clone();
        self.watch = Some(tokio::spawn(Self::forward_updates(
            epoch, generation, updates, out,
        )));
    }
    async fn forward_updates(
        epoch: u64,
        generation: u64,
        mut updates: tokio::sync::watch::Receiver<enterprise_chat::parallel_v2::Snapshot>,
        out: async_channel::Sender<(u64, Event)>,
    ) {
        loop {
            let snapshot = updates.borrow_and_update().clone();
            if out
                .send((epoch, Event::GroupSnapshot(generation, snapshot)))
                .await
                .is_err()
            {
                break;
            }
            if updates.changed().await.is_err() {
                // Distinguish a true terminal watch from an initial empty
                // Checking snapshot. Even a panic before identity discovery
                // is reported explicitly, only in this exact generation.
                let _ = out.send((epoch, Event::GroupClosed(generation))).await;
                break;
            }
        }
    }
    async fn request(
        &mut self,
        epoch: u64,
        generation: u64,
        request: enterprise_chat::parallel_v2::Request,
        directory: Option<&Directory>,
        out: &async_channel::Sender<(u64, Event)>,
    ) {
        if generation != self.generation {
            return;
        }
        // An explicit refresh may restart a terminal actor only after its
        // actual close result and the same verified workspace. No replay/proof.
        if matches!(&request, enterprise_chat::parallel_v2::Request::Refresh)
            && self.actor.as_ref().is_some_and(|actor| actor.finished())
        {
            let eligible = directory.is_some_and(|d| {
                d.view.can_chat
                    && d.session.ensure_current().is_ok()
                    && d.collaboration
                        .as_ref()
                        .is_some_and(|s| s.ensure_current().is_ok())
                    && d.view.selected_slug.is_some()
            });
            if eligible
                && let Some(actor) = self.actor.as_mut()
                && actor.stop().await.is_ok()
            {
                self.actor = None;
                abort(&mut self.watch);
                abort(&mut self.reply);
                self.start(epoch, directory, out).await;
                return;
            }
            let _ = out
                .send((
                    epoch,
                    Event::GroupReply(
                        generation,
                        Err("群聊后台未能恢复，请重新选择工作区或重新登录。".into()),
                    ),
                ))
                .await;
            return;
        }
        // A UI reply waiter is separate from the actor; the identity thread
        // remains able to process logout/clear while a network or vault waits.
        if self.reply.as_ref().is_some_and(|job| !job.is_finished()) {
            let _ = out
                .send((
                    epoch,
                    Event::GroupReply(
                        generation,
                        Err("群聊上一项操作尚未完成，请稍后再试。".into()),
                    ),
                ))
                .await;
            return;
        }
        let result = self
            .actor
            .as_ref()
            .ok_or_else(|| "群聊状态未确认。".to_owned())
            .and_then(|actor| actor.enqueue(request));
        let out = out.clone();
        self.reply = Some(tokio::spawn(async move {
            let result = match result {
                Ok(rx) => rx
                    .await
                    .unwrap_or_else(|_| Err("群聊操作结果未确认。".into())),
                Err(e) => Err(e),
            };
            let _ = out
                .send((epoch, Event::GroupReply(generation, result)))
                .await;
        }));
    }
}

fn start(
    #[cfg(feature = "experimental-enterprise-meeting")] meeting: Option<
        Arc<crate::meeting_actor::Shared>,
    >,
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        feature = "experimental-native-roster-sfu"
    ))]
    roster: tokio::sync::watch::Sender<Option<crate::roster_actor::HostScope>>,
) -> (
    async_channel::Sender<Command>,
    async_channel::Receiver<(u64, Event)>,
) {
    // 只有本地按钮能生产命令；不让退出操作因短暂满队列而失败。
    let (tx, rx) = async_channel::unbounded();
    let (out, events) = async_channel::bounded(16);
    std::thread::spawn(move || {
        let Ok(rt) = tokio::runtime::Runtime::new() else {
            let _ = out.send_blocking((0, Event::Cleared("无法启动企业登录后台，请重试。".into())));
            return;
        };
        rt.block_on(async move {
            let (done, results) = async_channel::bounded::<(u64, Result<Directory, String>)>(2);
            let mut pending: Option<tokio::task::JoinHandle<()>> = None;
            let mut directory: Option<Directory> = None;
            let mut gate = CompletionGate::default();
            #[cfg(feature = "experimental-enterprise-meeting")]
            let mut meeting_generation: u64 = 0;
            #[cfg(feature = "experimental-enterprise-meeting")]
            let stop_meeting = |out: &async_channel::Sender<(u64, Event)>,
                                epoch: u64,
                                reason: crate::ui::meeting::UnavailableReason| {
                if let Some(shared) = &meeting {
                    crate::meeting_actor::stop(shared, out, epoch, reason);
                }
            };
            #[cfg(feature = "experimental-enterprise-signaling")]
            let mut chat_worker = enterprise_chat::Slot::default();
            #[cfg(feature = "experimental-enterprise-signaling")]
            let mut group_worker = GroupWorker::default();
            let mut expiry = tokio::time::interval(std::time::Duration::from_secs(1));
            loop {
                tokio::select! {
                    _ = expiry.tick() => {
                        if directory.as_ref().is_some_and(|entry| entry.session.ensure_current().is_err()) {
                            #[cfg(all(any(target_os = "linux", target_os = "android"), feature = "experimental-native-roster-sfu"))]
                            roster.send_replace(None);
                            #[cfg(feature = "experimental-enterprise-signaling")]
                            {
                                gate.invalidate(gate.epoch);
                                let _ = out.send((gate.epoch, Event::Cleared("登录已过期，正在断开团队会话…".into()))).await;
                            }
                            #[cfg(feature = "experimental-enterprise-signaling")]
                            let close = {
                                let group=group_worker.stop(gate.epoch,&out).await;
                                let chat=enterprise_chat::shutdown(&mut chat_worker).await;
                                group.and(chat)
                            };
                            #[cfg(feature = "experimental-enterprise-meeting")]
                            stop_meeting(
                                &out,
                                gate.epoch,
                                crate::ui::meeting::UnavailableReason::SignedOut,
                            );
                            directory.take();
                            abort(&mut pending);
                            gate.invalidate(gate.epoch);
                            let message = "登录已过期，请重新登录。".to_owned();
                            #[cfg(feature = "experimental-enterprise-signaling")]
                            let message = enterprise_chat::close_message(message, close);
                            let _ = out.send((gate.epoch, Event::Cleared(message))).await;
                        }
                    }
                    command = rx.recv() => {
                        let Ok(command) = command else { break; };
                        // 卸载关闭 Sender 后不再执行队列中尚未开始的邀请/发送操作。
                        if rx.is_closed() { break; }
                        #[cfg(feature = "experimental-enterprise-signaling")]
                        let command = match command {
                            Command::Chat(id, generation, action) => {
                                if id == gate.epoch && !gate.accepting {
                                    let clear=matches!(&action,enterprise_chat::Action::ClearLocal(_));
                                    if clear && let Err(error)=group_worker.stop(id,&out).await {
                                        let _=out.send((id,Event::Chat(generation,enterprise_chat::Update::Stopped(format!("群聊关闭未确认，未清除：{error}"),false)))).await;
                                        continue;
                                    }
                                    enterprise_chat::dispatch(id, generation, action, directory.as_ref(), &mut chat_worker, &out).await;
                                    if clear {group_worker.start(id,directory.as_ref(),&out).await;}
                                }
                                continue;
                            }
                            Command::Group(id,generation,action) => {
                                if id==gate.epoch && !gate.accepting && directory.as_ref().is_some_and(|d|d.session.ensure_current().is_ok()) {
                                    group_worker.request(id,generation,action,directory.as_ref(),&out).await;
                                }
                                continue;
                            }
                            other => other,
                        };
                        #[cfg(all(any(target_os = "linux", target_os = "android"), feature = "experimental-native-roster-sfu"))]
                        roster.send_replace(None);
                        abort(&mut pending);
                        #[cfg(feature = "experimental-enterprise-signaling")]
                        let close = {
                            let group=group_worker.stop(gate.epoch,&out).await;
                            let chat=enterprise_chat::shutdown(&mut chat_worker).await;
                            group.and(chat)
                        };
                        #[cfg(feature = "experimental-enterprise-signaling")]
                        let close_warning = close.as_ref().ok().cloned().flatten();
                        match command {
                            #[cfg(feature = "experimental-enterprise-signaling")]
                            Command::Chat(_, _, _) | Command::Group(_, _, _) => unreachable!(),
                            Command::Logout(id, reason) => {
                                #[cfg(feature = "experimental-enterprise-meeting")]
                                stop_meeting(
                                    &out,
                                    id,
                                    crate::ui::meeting::UnavailableReason::SignedOut,
                                );
                                directory.take();
                                gate.invalidate(id);
                                let message = reason.to_owned();
                                #[cfg(feature = "experimental-enterprise-signaling")]
                                let message = enterprise_chat::close_message(message, close);
                                let _ = out.send((id, Event::Cleared(message))).await;
                            }
                            Command::Login(id) => {
                                #[cfg(feature = "experimental-enterprise-meeting")]
                                stop_meeting(
                                    &out,
                                    id,
                                    crate::ui::meeting::UnavailableReason::SignedOut,
                                );
                                directory.take();
                                #[cfg(feature = "experimental-enterprise-signaling")]
                                if let Err(error) = close {
                                    gate.invalidate(id);
                                    let _ = out.send((id, Event::Cleared(format!("聊天关闭未确认，未开始新登录：{error}。请退出应用确认断开。")))).await;
                                    continue;
                                }
                                gate.start(id);
                                let done = done.clone();
                                let out = out.clone();
                                pending = Some(tokio::spawn(async move {
                                    let result = login_directory(id, out).await;
                                    #[cfg(feature = "experimental-enterprise-signaling")]
                                    let result = enterprise_chat::add_close_warning(result, close_warning);
                                    let _ = done.send((id, result)).await;
                                }));
                            }
                            Command::Switch(id, slug) => {
                                #[cfg(feature = "experimental-enterprise-signaling")]
                                if let Err(error) = close {
                                    gate.invalidate(id);
                                    let _ = out.send((id, Event::Failed(format!("聊天关闭未确认，未切换工作区：{error}。请退出应用确认断开。")))).await;
                                    continue;
                                }
                                let previous = directory.as_ref().filter(|entry| entry.session.ensure_current().is_ok());
                                let Some(previous) = previous else {
                                    directory.take();
                                    gate.invalidate(id);
                                    let _ = out.send((id, Event::Cleared("登录已失效，请重新登录后选择工作区。".into()))).await;
                                    continue;
                                };
                                gate.start(id);
                                #[cfg(feature = "experimental-enterprise-meeting")]
                                stop_meeting(
                                    &out,
                                    id,
                                    crate::ui::meeting::UnavailableReason::NoWorkspace,
                                );
                                let previous = previous.session.clone();
                                let done = done.clone();
                                pending = Some(tokio::spawn(async move {
                                    let result = switch_directory(previous, slug).await;
                                    #[cfg(feature = "experimental-enterprise-signaling")]
                                    let result = enterprise_chat::add_close_warning(result, close_warning);
                                    let _ = done.send((id, result)).await;
                                }));
                            }
                        }
                    }
                    result = results.recv() => {
                        let Ok((id, result)) = result else { break; };
                        if !gate.finish(id) { continue; }
                        pending.take();
                        match result {
                            Ok(next) if next.session.ensure_current().is_ok() => {
                                #[cfg(all(any(target_os = "linux", target_os = "android"), feature = "experimental-native-roster-sfu"))]
                                roster.send_replace(next.roster.clone());
                                let event = Event::Ready(next.view.clone(), next.message.clone());
                                #[cfg(feature = "experimental-enterprise-meeting")]
                                if let Some(shared) = &meeting {
                                    match next.collaboration.clone() {
                                        Some(session)
                                            if next.view.selected_slug.is_some() =>
                                        {
                                            meeting_generation += 1;
                                            if let Ok((client, database)) = configured() {
                                                let contacts = next
                                                    .view
                                                    .chat_members
                                                    .iter()
                                                    .filter(|member| !member.pending)
                                                    .map(|member| crate::ui::meeting::Contact {
                                                        member_id: member.id.clone(),
                                                        name: member.name.clone(),
                                                    })
                                                    .collect();
                                                crate::meeting_actor::start(
                                                    shared,
                                                    id,
                                                    meeting_generation,
                                                    client,
                                                    session,
                                                    database,
                                                    next.view.selected_slug.clone().unwrap_or_default(),
                                                    contacts,
                                                    out.clone(),
                                                );
                                            }
                                        }
                                        _ => crate::meeting_actor::stop(
                                            shared,
                                            &out,
                                            id,
                                            crate::ui::meeting::UnavailableReason::SignedOut,
                                        ),
                                    }
                                }
                                directory = Some(next);
                                let _ = out.send((id, event)).await;
                                #[cfg(feature = "experimental-enterprise-signaling")]
                                group_worker.start(id,directory.as_ref(),&out).await;
                            }
                            Ok(_) => {
                                #[cfg(feature = "experimental-enterprise-meeting")]
                                stop_meeting(
                                    &out,
                                    id,
                                    crate::ui::meeting::UnavailableReason::SignedOut,
                                );
                                directory.take();
                                let _ = out.send((id, Event::Cleared("登录已过期，请重新登录。".into()))).await;
                            }
                            Err(error) => {
                                if directory.as_ref().is_some_and(|entry| entry.session.ensure_current().is_err()) {
                                    #[cfg(feature = "experimental-enterprise-meeting")]
                                    stop_meeting(
                                        &out,
                                        id,
                                        crate::ui::meeting::UnavailableReason::SignedOut,
                                    );
                                    directory.take();
                                    let _ = out.send((id, Event::Cleared("登录已过期，请重新登录。".into()))).await;
                                } else {
                                    #[cfg(all(any(target_os = "linux", target_os = "android"), feature = "experimental-native-roster-sfu"))]
                                    roster.send_replace(directory.as_ref().and_then(|entry| entry.roster.clone()));
                                    let message = if directory.is_some() {
                                        format!("切换未完成：{error}。已保留原会话与成员；服务端最近选择可能已更新。")
                                    } else { format!("登录未完成：{error}") };
                                    let _ = out.send((id, Event::Failed(message))).await;
                                    #[cfg(feature = "experimental-enterprise-signaling")]
                                    group_worker.start(id,directory.as_ref(),&out).await;
                                }
                            }
                        }
                    }
                }
            }
            abort(&mut pending);
            #[cfg(feature = "experimental-enterprise-signaling")]
            {
                let _ = group_worker.stop(gate.epoch,&out).await;
                let _ = enterprise_chat::shutdown(&mut chat_worker).await;
            }
            #[cfg(feature = "experimental-enterprise-meeting")]
            stop_meeting(
                &out,
                0,
                crate::ui::meeting::UnavailableReason::SignedOut,
            );
            drop(directory);
        });
    });
    (tx, events)
}

/// 当前构建是否接入了企业原生登录（公开配置齐全且平台回调可用）。
pub fn identity_available() -> bool {
    configured().is_ok() && (!cfg!(target_os = "android") || cfg!(feature = "android-native-oauth"))
}

fn summary_of(state: &IdentityViewState, available: bool) -> crate::first_screen::IdentitySummary {
    let workspace = state.directory.selected_slug.as_deref().map(|slug| {
        state
            .directory
            .workspaces
            .iter()
            .find(|w| w.slug == slug)
            .map(|w| w.name.clone())
            .unwrap_or_else(|| slug.to_owned())
    });
    crate::first_screen::IdentitySummary {
        configured: available,
        signed_in: state.signed_in,
        loading: state.busy(),
        members: if state.signed_in && workspace.is_some() {
            state.directory.members.len()
        } else {
            0
        },
        workspace_slug: state
            .directory
            .selected_slug
            .clone()
            .filter(|_| state.signed_in),
        workspace: if state.signed_in { workspace } else { None },
    }
}

pub(crate) struct IdentityPanels {
    pub account: AnyElement,
    pub account_confirmation: AnyElement,
    pub directory: AnyElement,
    pub file_directory: AnyElement,
    pub chat: AnyElement,
    pub diagnostics: AnyElement,
}

/// Presentation-only navigation callbacks; no identity or business authority.
pub(crate) struct MessageNavigation<Visible, AllowSubmit, Navigate> {
    pub account_open: Signal<bool>,
    pub visible: Visible,
    pub allow_submit: AllowSubmit,
    pub navigate: Navigate,
}

#[cfg(feature = "experimental-enterprise-meeting")]
fn meeting_scope(
    current: &IdentityViewState,
    receipt: Option<(u64, u64)>,
    actor: &crate::ui::meeting::MeetingView,
) -> Option<crate::ui::meeting::MeetingUiScope> {
    use crate::ui::meeting::{Capability, MeetingUiScope};
    let (identity_epoch, actor_generation) = receipt?;
    if identity_epoch != current.epoch
        || !current.signed_in
        || current.phase != Phase::Ready
        || actor.capability != Capability::Available
    {
        return None;
    }
    Some(MeetingUiScope {
        identity_epoch,
        actor_generation,
        workspace: current.directory.selected_slug.clone()?,
        member_id: actor.local_member.clone().filter(|id| !id.is_empty())?,
    })
}

#[cfg(feature = "experimental-enterprise-meeting")]
fn apply_meeting_ui_event(
    bridge: &crate::meeting_actor::Bridge,
    receipt: Signal<Option<(u64, u64)>>,
    entry: crate::ui::meeting::EntryContext,
    epoch: u64,
    generation: u64,
    update: crate::ui::meeting::MeetingUpdate,
) -> bool {
    use crate::ui::meeting::{Capability, MeetingUpdate};
    let available = matches!(&update, MeetingUpdate::Capability(Capability::Available));
    let unavailable = matches!(
        &update,
        MeetingUpdate::Capability(Capability::Unavailable { .. })
    );
    let invitations = matches!(&update, MeetingUpdate::Invitations(_));
    let snapshot = match &update {
        MeetingUpdate::Snapshot(snapshot) => Some(snapshot.clone()),
        _ => None,
    };
    // Reuse the Bridge's original acceptance decision. Neither an old
    // generation's capability nor invitations may invalidate the current UI.
    if !bridge.apply(generation, update) {
        return false;
    }
    let current = (epoch, generation);
    if receipt
        .get_untracked()
        .is_some_and(|previous| previous != current)
    {
        // LocalMember is the new actor's first reply, before Available. It
        // must not temporarily pair an old receipt with the new identity.
        entry.room_receipt.set(None);
        entry.prejoin.set(None);
        entry.pending.set(None);
        entry.invites_ready.set(false);
        receipt.set(None);
    }
    if available && receipt.get_untracked() != Some(current) {
        bridge.state().0.update(|view| {
            view.invitations.clear();
            view.contacts.clear();
            view.recently_ended.clear();
            view.error = None;
            view.notice = None;
        });
        // A still-cached old room must not be displayed or addressed by this
        // new actor's scope. Leave the actual device/privacy state intact.
        entry.room_receipt.set(None);
        entry.prejoin.set(None);
        entry.pending.set(None);
        entry.invites_ready.set(false);
        receipt.set(Some(current));
    } else if unavailable {
        entry.invites_ready.set(false);
        entry.room_receipt.set(None);
        entry.pending.set(None);
        receipt.set(None);
    } else if invitations && receipt.get_untracked() == Some(current) {
        entry.invites_ready.set(true);
    }
    let actor = bridge.state().get();
    if !actor.active() {
        entry.room_receipt.set(None);
    } else if receipt.get_untracked() == Some(current)
        && let Some(snapshot) = snapshot.as_ref()
        && actor.room.as_ref() == Some(snapshot)
    {
        entry
            .room_receipt
            .set(crate::ui::meeting::RoomReceipt::from_snapshot(
                epoch, generation, snapshot, &actor,
            ));
    }
    true
}

// Presentation of the existing account card. Its command callbacks and
// verified state are identical for the App and the isolated layout fixture.
fn account_content(
    state: Signal<IdentityViewState>,
    available: bool,
    (login, logout, choose): (
        async_channel::Sender<Command>,
        async_channel::Sender<Command>,
        async_channel::Sender<Command>,
    ),
    #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))] browser_url: Signal<
        Option<String>,
    >,
    #[cfg(feature = "experimental-enterprise-files")]
    files: crate::enterprise_file_tools::FileTools,
    #[cfg(feature = "experimental-enterprise-media")] media: crate::enterprise_tools::MediaTools,
) -> View {
    let account = ui::card()
        .child(
            text(move || {
                if state.get().signed_in {
                    crate::lang::known("选择工作区")
                } else {
                    crate::lang::known("使用企业账号登录")
                }
            })
            .font_weight(FontWeight::BOLD),
        )
        .child(ui::note(move || state.get().display_status(crate::lang::english())))
        .child(
            view()
                .flex_row()
                .gap_2()
                .child(ui::action(
                    "在浏览器中登录",
                    move || !available || state.get().busy() || state.get().signed_in,
                    move || {
                        let mut next = state.get_untracked();
                        if !available || next.busy() {
                            return;
                        }
                        #[cfg(feature = "experimental-enterprise-files")]
                        files.invalidate();
                        #[cfg(feature = "experimental-enterprise-media")]
                        media.invalidate();
                        let id = next.begin_login();
                        #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
                        browser_url.set(None);
                        if login.try_send(Command::Login(id)).is_err() {
                            next.clear(id, "登录后台已关闭，请重新打开企业账号面板。".into());
                        }
                        state.set(next);
                    },
                ))
                .child(when(
                    move || state.get().phase == Phase::Login || state.get().signed_in,
                    move || {
                        let logout = logout.clone();
                        ui::reactive_action(
                            move || if state.get().signed_in {
                                crate::lang::known("退出登录")
                            } else {
                                crate::lang::known("取消登录")
                            },
                            || false,
                            move || {
                                let mut next = state.get_untracked();
                                let id = next.next_epoch();
                                #[cfg(feature = "experimental-enterprise-files")]
                                files.invalidate();
                                #[cfg(feature = "experimental-enterprise-media")]
                                media.invalidate();
                                let reason = if next.signed_in {
                                    #[cfg(not(target_os = "android"))]
                                    if let Some(issuer) = option_env!("SURREAL_CK_OIDC_ISSUER")
                                        .filter(|issuer| issuer.starts_with("https://"))
                                    {
                                        let url = format!("{}/logout", issuer.trim_end_matches('/'));
                                        spawn(async move {
                                            if !open_url(url).await {
                                                let mut latest = state.get_untracked();
                                                if latest.epoch == id {
                                                    latest.status = "本机已退出，无法打开浏览器。请到认证中心退出。 / Signed out locally. Open the identity service to finish signing out.".into();
                                                    state.set(latest);
                                                }
                                            }
                                        });
                                    }
                                    #[cfg(not(target_os = "android"))]
                                    let message = "本机已退出，请在浏览器确认退出认证中心。 / Signed out locally. Confirm sign-out in your browser.";
                                    #[cfg(target_os = "android")]
                                    let message = "已退出登录。";
                                    message
                                } else {
                                    "登录已取消。"
                                };
                                next.clear(id, reason.into());
                                #[cfg(not(all(
                                    target_os = "android",
                                    feature = "android-native-oauth"
                                )))]
                                browser_url.set(None);
                                let _ = logout.try_send(Command::Logout(id, reason));
                                state.set(next);
                            },
                        )
                    },
                )),
        );
    #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
    let account = account.child(when(
        move || state.get().phase == Phase::Login && browser_url.get().is_some(),
        move || {
            ui::secondary(
                "重新打开浏览器",
                || false,
                move || {
                    if let Some(url) = browser_url.get_untracked() {
                        spawn(async move {
                            let _ = open_url(url).await;
                        });
                    }
                },
            )
        },
    ));
    account.child(when(
        move || state.get().signed_in,
        move || {
            let choose = choose.clone();
            view()
                .gap_2()
                .child(when(
                    move || state.get().directory.workspaces.is_empty(),
                    || {
                        text(crate::lang::known_label(
                            "暂无可访问的工作区。请联系团队管理员。",
                        ))
                    },
                ))
                .child(
                    virtual_list(
                        move || state.get().directory.workspaces.len(),
                        move |at| {
                            let choose = choose.clone();
                            view()
                                .flex_row()
                                .gap_2()
                                .child(
                                    text(move || {
                                        let current = state.get();
                                        current
                                            .directory
                                            .workspaces
                                            .get(at.index())
                                            .map(|workspace| {
                                                format!(
                                                    "{} · {}{}",
                                                    workspace.name,
                                                    crate::lang::known(workspace.role),
                                                    if workspace.pending {
                                                        crate::lang::known(" · 待接受邀请")
                                                    } else if current
                                                        .directory
                                                        .selected_slug
                                                        .as_deref()
                                                        == Some(workspace.slug.as_str())
                                                    {
                                                        crate::lang::known(" · 当前")
                                                    } else {
                                                        ""
                                                    },
                                                )
                                            })
                                            .unwrap_or_default()
                                    })
                                    .flex_1(),
                                )
                                .child(ui::reactive_action(
                                    move || {
                                        if state
                                            .get()
                                            .directory
                                            .workspaces
                                            .get(at.index())
                                            .is_some_and(|w| w.pending)
                                        {
                                            crate::lang::known("接受邀请并进入")
                                        } else {
                                            crate::lang::known("进入此工作区")
                                        }
                                    },
                                    move || state.get().phase != Phase::Ready,
                                    move || {
                                        let mut next = state.get_untracked();
                                        let Some(target) =
                                            next.directory.workspaces.get(at.index()).cloned()
                                        else {
                                            return;
                                        };
                                        let Some(id) = next.begin_switch(&target.slug) else {
                                            return;
                                        };
                                        #[cfg(feature = "experimental-enterprise-files")]
                                        files.invalidate();
                                        #[cfg(feature = "experimental-enterprise-media")]
                                        media.invalidate();
                                        if choose
                                            .try_send(Command::Switch(id, target.slug))
                                            .is_err()
                                        {
                                            next.clear(
                                                id,
                                                "登录后台已关闭，请重新打开企业账号面板。".into(),
                                            );
                                        }
                                        state.set(next);
                                    },
                                ))
                        },
                    )
                    .estimated_item_size(px(54.0))
                    .h(px(150.0)),
                )
        },
    ))
}

pub(crate) fn enterprise_identity(
    summary: Signal<crate::first_screen::IdentitySummary>,
    page: Signal<crate::first_screen::Page>,
    directory_search: Signal<String>,
    message_navigation: MessageNavigation<
        impl Fn() -> bool + Copy + 'static,
        impl Fn() -> bool + Copy + 'static,
        impl Fn(crate::first_screen::Page) + Copy + 'static,
    >,
    files_visible: impl Fn() -> bool + Copy + 'static,
    #[cfg(feature = "experimental-enterprise-meeting")] meeting: &crate::meeting_actor::Bridge,
    #[cfg(feature = "experimental-enterprise-meeting")]
    meeting_entry: crate::ui::meeting::EntryContext,
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        feature = "experimental-native-roster-sfu"
    ))]
    roster: tokio::sync::watch::Sender<Option<crate::roster_actor::HostScope>>,
) -> IdentityPanels {
    let MessageNavigation {
        account_open,
        visible: message_visible,
        allow_submit,
        navigate,
    } = message_navigation;
    let available = identity_available();
    let state = signal(IdentityViewState::new(available));
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_receipt = signal(None::<(u64, u64)>);
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_view = meeting.state();
    #[cfg(feature = "experimental-enterprise-meeting")]
    effect(move || {
        let next = meeting_scope(&state.get(), meeting_receipt.get(), &meeting_view.get());
        if meeting_entry.scope.get_untracked() != next {
            meeting_entry.scope.set(next);
            // The existing actor is responsible for device cleanup. Only the
            // old presentation request is discarded here.
            meeting_entry.prejoin.set(None);
            meeting_entry.pending.set(None);
        }
    });
    #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
    let browser_url = signal(None::<String>);
    effect(move || {
        let next = summary_of(&state.get(), available);
        if summary.get_untracked() != next {
            summary.set(next);
        }
    });
    #[cfg(feature = "experimental-enterprise-files")]
    let files = crate::enterprise_file_tools::FileTools::new();
    #[cfg(feature = "experimental-enterprise-files")]
    cleanup(move || files.invalidate());
    #[cfg(feature = "experimental-enterprise-media")]
    let media = crate::enterprise_tools::MediaTools::new();
    #[cfg(feature = "experimental-enterprise-media")]
    cleanup(move || media.invalidate());
    let (commands, events) = start(
        #[cfg(feature = "experimental-enterprise-meeting")]
        Some(meeting.shared()),
        #[cfg(all(
            any(target_os = "linux", target_os = "android"),
            feature = "experimental-native-roster-sfu"
        ))]
        roster,
    );
    #[cfg(feature = "experimental-enterprise-signaling")]
    let group_ui = enterprise_chat::GroupController::new(state, commands.clone());
    let cleanup_commands = commands.clone();
    cleanup(move || {
        cleanup_commands.close();
    });
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_bridge = meeting.clone();
    spawn(async move {
        while let Ok((id, event)) = events.recv().await {
            #[cfg(feature = "experimental-enterprise-signaling")]
            let event = match event {
                Event::GroupScope(generation, ready) => {
                    group_ui.scope(id, generation, ready);
                    continue;
                }
                Event::GroupSnapshot(generation, snapshot) => {
                    group_ui.update(id, generation, snapshot);
                    continue;
                }
                Event::GroupClosed(generation) => {
                    group_ui.closed(id, generation);
                    continue;
                }
                Event::GroupReply(generation, result) => {
                    group_ui.reply(id, generation, result);
                    continue;
                }
                event => event,
            };
            #[cfg(feature = "experimental-enterprise-meeting")]
            if let Event::Meeting(generation, update) = event {
                if state.get_untracked().epoch == id {
                    apply_meeting_ui_event(
                        &meeting_bridge,
                        meeting_receipt,
                        meeting_entry,
                        id,
                        generation,
                        update,
                    );
                }
                continue;
            }
            #[cfg(feature = "experimental-enterprise-files")]
            let event = match event {
                Event::FileTools(generation, handle, notices) => {
                    let current = state.get_untracked();
                    if current.epoch == id
                        && current.chat.generation == generation
                        && handle.is_active()
                    {
                        if let Err(error) = files.bind(id, generation, handle, notices) {
                            state.update(|state| {
                                state.status = format!("企业文件界面未建立：{error}")
                            });
                        } else {
                            files.opened(id, generation);
                        }
                    } else {
                        handle.request_stop();
                    }
                    continue;
                }
                event => {
                    match &event {
                        Event::Chat(generation, enterprise_chat::Update::Open(_))
                            if state.get_untracked().epoch == id
                                && state.get_untracked().chat.generation == *generation =>
                        {
                            files.opened(id, *generation)
                        }
                        Event::Cleared(_) if state.get_untracked().epoch == id => {
                            files.invalidate()
                        }
                        Event::Chat(
                            generation,
                            enterprise_chat::Update::Stopped(_, _)
                            | enterprise_chat::Update::Cleared,
                        ) if state.get_untracked().epoch == id
                            && state.get_untracked().chat.generation == *generation =>
                        {
                            files.invalidate();
                            let current = state.get_untracked();
                            if current.signed_in && current.phase == Phase::Ready {
                                files.retain_identity(id);
                            }
                        }
                        _ => {}
                    }
                    event
                }
            };
            #[cfg(feature = "experimental-enterprise-media")]
            let event = match event {
                Event::MediaTools(generation, lease, handle, states) => {
                    let current = state.get_untracked();
                    if current.epoch == id
                        && current.chat.generation == generation
                        && lease.is_active()
                    {
                        media.bind(id, generation, lease, handle, states);
                        media.opened(id, generation);
                    } else {
                        handle.request_stop();
                    }
                    continue;
                }
                Event::Media(generation, notice) => {
                    let current = state.get_untracked();
                    if current.epoch == id && current.chat.generation == generation {
                        media.event(id, generation, notice);
                    }
                    continue;
                }
                event => {
                    match &event {
                        Event::Chat(generation, enterprise_chat::Update::Open(_))
                            if state.get_untracked().epoch == id
                                && state.get_untracked().chat.generation == *generation =>
                        {
                            media.opened(id, *generation)
                        }
                        Event::Cleared(_) if state.get_untracked().epoch == id => {
                            media.invalidate()
                        }
                        Event::Chat(
                            generation,
                            enterprise_chat::Update::Stopped(_, _)
                            | enterprise_chat::Update::Cleared,
                        ) if state.get_untracked().epoch == id
                            && state.get_untracked().chat.generation == *generation =>
                        {
                            media.invalidate()
                        }
                        _ => {}
                    }
                    event
                }
            };
            let mut next = state.get_untracked();
            let browser = next.apply(id, event);
            state.set(next);
            if let Some(url) = browser {
                #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
                browser_url.set(Some(url.clone()));
                let opened = open_url(url).await;
                let mut latest = state.get_untracked();
                if !opened && latest.epoch == id && latest.phase == Phase::Login {
                    latest.status = "无法打开浏览器。请重新打开或取消后重试。".into();
                    state.set(latest);
                }
            }
        }
    });
    let login = commands.clone();
    let logout = commands.clone();
    let choose = commands.clone();
    let member_dialog = signal(None::<directory_screen::Selection>);
    effect(move || {
        let current = state.get();
        if member_dialog.get().is_some()
            && (page.get() != crate::first_screen::Page::Members
                || directory_screen::selected_member(&current, member_dialog.get()).is_none())
        {
            member_dialog.set(None);
        }
    });
    #[cfg(feature = "experimental-enterprise-signaling")]
    let contact_commands = commands.clone();
    #[cfg(feature = "experimental-enterprise-signaling")]
    let contact_chat = signal(None::<(u64, directory_screen::Selection)>);
    #[cfg(feature = "experimental-enterprise-signaling")]
    effect(move || {
        if let Some((generation, target)) = contact_chat.get() {
            let current = state.get();
            let member = target.member(&current);
            if member.is_none()
                || current.chat.generation != generation
                || !current.directory.can_chat
                || current.chat.contact_request_failed()
            {
                contact_chat.set(None);
            } else if current.chat.can_choose() {
                contact_chat.set(None);
                if let Some(member) = member
                    && member_dialog_screen::can_invite_now(&current, &member.id)
                {
                    enterprise_chat::send_action(
                        state,
                        &contact_commands,
                        enterprise_chat::Action::Invite(member.id),
                    );
                }
            }
        }
    });
    #[cfg(feature = "experimental-enterprise-signaling")]
    let contact_start = commands.clone();
    #[cfg(feature = "experimental-enterprise-signaling")]
    let clear_controls =
        enterprise_chat::local_clear::controls(state, account_open, commands.clone(), move || {
            #[cfg(feature = "experimental-enterprise-files")]
            files.invalidate();
            #[cfg(feature = "experimental-enterprise-media")]
            media.invalidate();
        });
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_state = meeting.state();
    #[cfg(not(feature = "experimental-enterprise-signaling"))]
    let _ = (account_open, message_visible, allow_submit, navigate);
    #[cfg(feature = "experimental-enterprise-files")]
    let file_commands = commands.clone();
    #[cfg(feature = "experimental-enterprise-signaling")]
    let chat_panel = enterprise_chat::formal_panel_with_groups(
        state,
        commands,
        account_open,
        move || message_visible() && !group_ui.active(),
        navigate,
        move || {
            #[cfg(feature = "experimental-enterprise-files")]
            files.invalidate();
            #[cfg(feature = "experimental-enterprise-media")]
            media.invalidate();
        },
        (
            move || allow_submit() && member_dialog.get_untracked().is_none(),
            group_ui,
        ),
    );
    #[cfg(not(feature = "experimental-enterprise-signaling"))]
    let chat_panel = view();
    let account = account_content(
        state,
        available,
        (login, logout, choose),
        #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
        browser_url,
        #[cfg(feature = "experimental-enterprise-files")]
        files,
        #[cfg(feature = "experimental-enterprise-media")]
        media,
    );
    #[cfg(feature = "experimental-enterprise-signaling")]
    let (account, account_confirmation) =
        (account.child(clear_controls.body), clear_controls.footer);
    #[cfg(not(feature = "experimental-enterprise-signaling"))]
    let account_confirmation = view().into_element();
    #[cfg(feature = "experimental-enterprise-meeting")]
    let member_meeting_allowed = move |member: &DirectoryMember| {
        let meeting = meeting_state.get();
        let Some(local) = meeting.local_member.as_deref() else {
            return false;
        };
        let local = local.strip_prefix("user:").unwrap_or(local);
        let target = member.id.strip_prefix("user:").unwrap_or(&member.id);
        meeting_entry
            .scope
            .get()
            .is_some_and(|scope| scope.matches(&meeting))
            && meeting_entry.pending.get().is_none()
            && meeting.can_enter()
            && !member.pending
            && local != target
    };
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let member_meeting_allowed = |_: &DirectoryMember| false;
    let profile_visible = move || page.get() == crate::first_screen::Page::Members;
    let profile_action = std::rc::Rc::new(move |target: directory_screen::Selection, action| {
        use crate::collaboration_member_dialogs::model::Action;
        let current = state.get_untracked();
        let Some(member) = target.member(&current) else {
            return;
        };
        match action {
            Action::Close => member_dialog.set(None),
            Action::Account
                if member_dialog_screen::scope(&current)
                    .and_then(|scope| scope.local)
                    .as_ref()
                    == Some(&member.id) =>
            {
                member_dialog.set(None);
                account_open.set(true);
            }
            #[cfg(feature = "experimental-enterprise-signaling")]
            Action::Invite(id)
                if id == member.id && member_dialog_screen::can_contact(&current, &member.id) =>
            {
                member_dialog.set(None);
                page.set(crate::first_screen::Page::Messages);
                if member_dialog_screen::can_invite_now(&current, &member.id) {
                    enterprise_chat::send_action(
                        state,
                        &contact_start,
                        enterprise_chat::Action::Invite(member.id),
                    );
                } else {
                    // Preserve the existing connect-first flow. The deferred
                    // UI selection rechecks the authenticated local member and
                    // exact chat generation before sending any invitation.
                    enterprise_chat::send_action(
                        state,
                        &contact_start,
                        enterprise_chat::Action::Enable,
                    );
                    contact_chat.set(Some((state.get_untracked().chat.generation, target)));
                }
            }
            #[cfg(feature = "experimental-enterprise-meeting")]
            Action::Meeting(id) if id == member.id && member_meeting_allowed(&member) => {
                let Some(scope) = meeting_entry.scope.get_untracked().filter(|scope| {
                    scope.identity_epoch == current.epoch
                        && current.directory.selected_slug.as_ref() == Some(&scope.workspace)
                        && scope.matches(&meeting_state.get())
                }) else {
                    return;
                };
                member_dialog.set(None);
                page.set(crate::first_screen::Page::Meeting);
                meeting_entry
                    .prejoin
                    .set(Some(crate::ui::meeting::PrejoinRequest::new(
                        scope,
                        &meeting_state.get(),
                        crate::ui::meeting::MeetingCommand::CreateFor {
                            member_id: member.id,
                        },
                    )));
            }
            _ => {}
        }
    });
    let directory = view()
        .flex_1()
        .min_h(px(0.))
        .child(directory_screen::formal_panel(
            state,
            directory_search,
            account_open,
            profile_visible,
            navigate,
            move |target| member_dialog.set(Some(target)),
        ))
        .child(member_dialog_screen::profile_surface(
            state,
            member_dialog,
            profile_visible,
            false,
            member_meeting_allowed,
            profile_action,
        ));
    #[cfg(feature = "experimental-enterprise-files")]
    let channel = move |current: &IdentityViewState| {
        if current.directory.can_chat {
            files.presentation_channel(current.epoch, current.chat.generation)
        } else {
            crate::collaboration_files::model::TransferState::Unavailable
        }
    };
    #[cfg(not(feature = "experimental-enterprise-files"))]
    let channel =
        |_: &IdentityViewState| crate::collaboration_files::model::TransferState::Unavailable;
    #[cfg(feature = "experimental-enterprise-files")]
    let file_directory = file_screen::formal_panel_with_index(
        state,
        account_open,
        files_visible,
        navigate,
        channel,
        file_commands,
    );
    #[cfg(not(feature = "experimental-enterprise-files"))]
    let file_directory =
        file_screen::formal_panel(state, account_open, files_visible, navigate, channel);
    let diagnostics = view().gap_2();
    #[cfg(feature = "experimental-enterprise-media")]
    let diagnostics = diagnostics.child(media.view());
    #[cfg(feature = "experimental-enterprise-files")]
    // Keep the existing file surface mounted. Hiding it while the keyboard is
    // shown does not dispose the active file binding or change file actions.
    let chat_panel = message_with_file_transfer(chat_panel, files.view());
    #[cfg(feature = "experimental-enterprise-signaling")]
    let chat_panel = view()
        .flex_1()
        .min_h(px(0.))
        .min_w(px(0.))
        // Keep the old message/file renderer and its actual binding mounted.
        // Opening group/2 neither stops a private transfer nor displays its
        // private file controls inside the new group.
        .child(
            view()
                .flex_1()
                .min_h(px(0.))
                .style_when(move || group_ui.active(), |s| s.hidden())
                .child(chat_panel),
        )
        .child(when(
            move || group_ui.active(),
            move || {
                group_ui.screen(
                    message_visible,
                    move || allow_submit() && member_dialog.get_untracked().is_none(),
                    navigate,
                    account_open,
                )
            },
        ));
    IdentityPanels {
        account: account.into_element(),
        account_confirmation,
        directory: directory.into_element(),
        file_directory: file_directory.into_element(),
        chat: chat_panel.into_element(),
        diagnostics: diagnostics.into_element(),
    }
}

// Keep the active file binding mounted and bound its viewport, not the file
// operation itself. A short desktop reserves a smaller scrollable portion so
// the message header, composer and navigation retain a real layout region.
#[cfg(feature = "experimental-enterprise-files")]
fn message_with_file_transfer(chat: impl IntoElement, files: impl IntoElement) -> impl IntoElement {
    let layout = view().flex_1().min_h(px(0.)).min_w(px(0.)).child(chat);
    if cfg!(all(feature = "desktop", not(target_os = "android"))) {
        // Keep the legacy outer scroll only as a fallback below the desktop
        // minimum (e.g. embedded previews). At supported sizes it has no overflow.
        layout
            .child(
                crate::low_window_probe!("file-viewport", scroll())
                    .flex_shrink_0()
                    .max_h(|| {
                        let h = window().height.0;
                        px(if h < 260. {
                            28.
                        } else if h < 500. {
                            h * 0.24
                        } else {
                            310.
                        })
                    })
                    .child(view().flex_shrink_0().child(files)),
            )
            .into_element()
    } else {
        layout
            .child(
                scroll()
                    .min_h(px(0.))
                    .flex_shrink_0()
                    .keyboard_taps(KeyboardTaps::Handled)
                    .max_h(px(220.))
                    .style_when(
                        || crate::shell::narrow() && keyboard_height().0 > 0.,
                        |s| s.hidden(),
                    )
                    .child(files),
            )
            .into_element()
    }
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
pub(crate) fn file_controls_preview_fixture() -> impl IntoElement {
    enterprise_chat::file_controls_fixture::fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
pub(crate) fn low_window_preview_fixture() -> impl IntoElement {
    enterprise_chat::low_window_fixture::fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
pub(crate) fn local_time_preview_fixture() -> impl IntoElement {
    enterprise_chat::local_time_preview_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn account_layout_witness_enabled(label: &str) -> bool {
    enterprise_chat::account_fixture::witness_enabled(label)
}
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn account_layout_measure(label: &'static str, reference: ElementRef) {
    enterprise_chat::account_fixture::measure(label, reference);
}
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn account_layout_fixture() -> impl IntoElement {
    enterprise_chat::account_fixture::fixture()
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(crate) fn files_formal_fixture() -> impl IntoElement {
    file_screen::formal_fixture()
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(crate) fn contacts_formal_fixture() -> impl IntoElement {
    directory_screen::formal_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn activity_parallel_fixture() -> impl IntoElement {
    enterprise_chat::activity_parallel_fixture(std::env::args().any(|a| a == "--parallel"))
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn assistant_dialog_formal_fixture() -> impl IntoElement {
    enterprise_chat::assistant_dialog_formal_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn message_formal_fixture() -> impl IntoElement {
    enterprise_chat::formal_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn meeting_navigation_fixture(
    page: Signal<crate::first_screen::Page>,
) -> impl IntoElement {
    enterprise_chat::meeting_navigation_fixture(page)
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn panels_formal_fixture() -> impl IntoElement {
    enterprise_chat::panels_formal_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
pub(crate) fn confirmed_file_index_fixture() -> impl IntoElement {
    enterprise_chat::file_index_preview_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn member_dialogs_formal_fixture() -> impl IntoElement {
    if std::env::args().any(|arg| arg == "--new") {
        enterprise_chat::member_new_formal_fixture().into_element()
    } else {
        member_dialog_screen::formal_fixture().into_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "experimental-enterprise-signaling")]
    #[tokio::test]
    async fn group_watch_reports_terminal_even_without_initial_identity_and_keeps_generation() {
        use enterprise_chat::parallel_v2::{Availability, Snapshot};
        let (tx, rx) = tokio::sync::watch::channel(Snapshot::default());
        let (out, events) = async_channel::unbounded();
        let owner = tokio::spawn(GroupWorker::forward_updates(42, 7, rx, out));
        assert!(
            matches!(events.recv().await.unwrap(),(42,Event::GroupSnapshot(7,s)) if s.local.is_empty()&&s.availability==Availability::Checking)
        );
        // An unexpected sender drop, without sending a default at all.
        drop(tx);
        assert!(matches!(
            events.recv().await.unwrap(),
            (42, Event::GroupClosed(7))
        ));
        owner.await.unwrap();
        assert!(events.recv().await.is_err());
    }
    fn verified_view(slug: &str) -> DirectoryView {
        DirectoryView {
            workspaces: vec![
                WorkspaceChoice {
                    pending: false,
                    slug: "old".into(),
                    name: "原工作区".into(),
                    role: "成员",
                },
                WorkspaceChoice {
                    pending: false,
                    slug: "new".into(),
                    name: "新工作区".into(),
                    role: "管理员",
                },
            ],
            selected_slug: Some(slug.into()),
            member_read_failed: false,
            members: vec![DirectoryMember {
                id: slug.into(),
                name: format!("{slug}-已验证成员"),
                email: "member@example.com".into(),
                pending: false,
                admin: false,
            }],
            #[cfg(feature = "experimental-enterprise-signaling")]
            chat_members: Vec::new(),
            #[cfg(feature = "experimental-enterprise-signaling")]
            can_chat: false,
        }
    }
    fn signed_in() -> IdentityViewState {
        let mut state = IdentityViewState::new(true);
        let id = state.begin_login();
        state.apply(id, Event::Ready(verified_view("old"), "已验证登录".into()));
        state
    }
    #[cfg(feature = "experimental-enterprise-meeting")]
    #[component]
    fn MeetingReceiptFixture() -> impl IntoElement {
        use crate::ui::meeting::{
            Capability, Contact, DeviceState, EdgeStatus, EntryContext, Invitation, MeetingCommand,
            MeetingUpdate, MemberView, PrejoinRequest, RoomSnapshot, RoomState, Source,
            UnavailableReason,
        };
        let bridge = crate::meeting_actor::Bridge::new();
        bridge.set_isolated_ui_test_generation(5);
        let current = signed_in();
        let epoch = current.epoch;
        let receipt = signal(None);
        let entry = EntryContext {
            scope: signal(None),
            prejoin: signal(None),
            pending: signal(None),
            room_receipt: signal(None),
            invites_ready: signal(false),
            marker: false,
        };
        let accept = |generation, update| {
            apply_meeting_ui_event(&bridge, receipt, entry, epoch, generation, update)
        };
        assert!(accept(
            5,
            MeetingUpdate::LocalMember("fixture-current-member".into())
        ));
        assert!(accept(5, MeetingUpdate::Capability(Capability::Available)));
        assert!(!entry.invites_ready.get());
        // A stale invitation may not claim the current list is ready.
        assert!(!accept(4, MeetingUpdate::Invitations(vec![])));
        assert!(!entry.invites_ready.get());
        let invitation = Invitation {
            room_code: "TESTINV1".into(),
            host_name: "fixture".into(),
            invited_at: "fixture".into(),
            expires_in_seconds: None,
        };
        let contact = Contact {
            member_id: "fixture-contact".into(),
            name: "fixture".into(),
        };
        assert!(accept(
            5,
            MeetingUpdate::Invitations(vec![invitation.clone()])
        ));
        assert!(accept(5, MeetingUpdate::Contacts(vec![contact.clone()])));
        let scope = meeting_scope(&current, receipt.get(), &bridge.state().get()).unwrap();
        entry.scope.set(Some(scope.clone()));
        let pending =
            PrejoinRequest::new(scope.clone(), &bridge.state().get(), MeetingCommand::Create);
        entry.prejoin.set(Some(pending.clone()));
        bridge
            .state()
            .0
            .update(|view| view.recently_ended.push("TESTOLD1".into()));
        let room = |room_id: &str, member_id: &str| RoomSnapshot {
            room_id: room_id.into(),
            room_code: "TESTROOM1".into(),
            version: 1,
            state: RoomState::Active,
            host: member_id.into(),
            local_join_id: Some("fixture-join".into()),
            members: vec![MemberView {
                member_id: member_id.into(),
                display_name: "fixture".into(),
                name_fallback: None,
                join_id: "fixture-join".into(),
                is_host: true,
                is_local: true,
                mic: DeviceState::Off,
                camera: DeviceState::Off,
                sharing: false,
                edge: EdgeStatus::Unknown,
            }],
        };
        let old_room = room("old-room", "fixture-current-member");
        assert!(accept(5, MeetingUpdate::Snapshot(old_room.clone())));
        assert!(entry.active_room(&bridge.state().get()));
        let before = bridge.state().get();
        assert!(!accept(4, MeetingUpdate::Capability(Capability::Available)));
        assert!(!accept(
            4,
            MeetingUpdate::Capability(Capability::Unavailable {
                reason: UnavailableReason::SignedOut,
            })
        ));
        assert!(!accept(4, MeetingUpdate::Invitations(vec![])));
        assert!(!accept(
            4,
            MeetingUpdate::Snapshot(room("late-room", "fixture-current-member"))
        ));
        assert_eq!(bridge.state().get(), before);
        assert_eq!(receipt.get(), Some((epoch, 5)));
        assert!(entry.invites_ready.get());
        assert_eq!(entry.scope.get(), Some(scope.clone()));
        assert_eq!(entry.prejoin.get(), Some(pending));
        assert_eq!(
            meeting_scope(&current, receipt.get(), &bridge.state().get()),
            Some(scope)
        );
        assert_eq!(bridge.state().get().invitations, vec![invitation]);
        assert_eq!(bridge.state().get().contacts, vec![contact]);
        let mut changed = current;
        let next_epoch = changed.begin_switch("new").unwrap();
        assert!(meeting_scope(&changed, receipt.get(), &bridge.state().get()).is_none());
        entry.scope.set(None);
        assert!(!entry.active_room(&bridge.state().get()));
        changed.apply(
            next_epoch,
            Event::Ready(verified_view("new"), "已切换".into()),
        );
        // Do not send an Unavailable event: model the actual bounded old
        // event being absent while the old RoomSnapshot is still cached.
        bridge.set_isolated_ui_test_generation(6);
        bridge.state().apply(MeetingUpdate::Device {
            source: Source::Mic,
            state: DeviceState::StopUnconfirmed,
        });
        let next = |generation, update| {
            apply_meeting_ui_event(&bridge, receipt, entry, next_epoch, generation, update)
        };
        assert!(next(
            6,
            MeetingUpdate::LocalMember("fixture-new-member".into())
        ));
        assert_eq!(receipt.get(), None);
        assert!(!entry.active_room(&bridge.state().get()));
        assert!(next(6, MeetingUpdate::Capability(Capability::Available)));
        entry.scope.set(meeting_scope(
            &changed,
            receipt.get(),
            &bridge.state().get(),
        ));
        assert_eq!(bridge.state().get().room, Some(old_room.clone()));
        assert!(!entry.active_room(&bridge.state().get()));
        assert!(!bridge.state().get().can_enter());
        assert_eq!(
            bridge.state().get().device(Source::Mic),
            DeviceState::StopUnconfirmed
        );
        assert!(!next(5, MeetingUpdate::Snapshot(old_room)));
        assert!(!entry.active_room(&bridge.state().get()));
        assert!(next(
            6,
            MeetingUpdate::Snapshot(room("wrong-member-room", "fixture-current-member"))
        ));
        assert!(!entry.active_room(&bridge.state().get()));
        assert!(next(
            6,
            MeetingUpdate::Snapshot(room("new-room", "fixture-new-member"))
        ));
        assert!(entry.active_room(&bridge.state().get()));
        text("meeting-generation-receipt-ok")
    }

    #[cfg(feature = "experimental-enterprise-meeting")]
    #[test]
    fn formal_meeting_current_generation_rejects_three_stale_receipts() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app =
            nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<MeetingReceiptFixture>()))
                .map_err(|e| e.to_string())?;
        app.wait_for("meeting-generation-receipt-ok")?;
        Ok(())
    }

    #[test]
    fn missing_configuration_has_no_fake_workspace_or_session() {
        let state = IdentityViewState::new(false);
        assert!(!state.signed_in);
        assert!(state.directory.workspaces.is_empty());
        assert!(state.directory.members.is_empty());
        assert!(state.status.contains("此版本暂不支持企业登录"));
    }
    #[test]
    fn switch_requires_explicit_known_selection_and_blocks_repeated_clicks() {
        let mut state = signed_in();
        let before = state.clone();
        assert_eq!(state.begin_switch("not-listed"), None);
        assert_eq!(state, before);
        assert!(state.begin_switch("new").is_some());
        assert_eq!(state.directory, before.directory);
        assert_eq!(state.begin_switch("old"), None);
    }
    #[test]
    fn failed_switch_keeps_verified_members_and_selection() {
        let mut state = signed_in();
        let previous = state.directory.clone();
        let id = state.begin_switch("new").unwrap();
        state.apply(id, Event::Failed("切换失败".into()));
        assert_eq!(state.directory, previous);
        assert!(state.signed_in);
        assert_eq!(state.phase, Phase::Ready);
        assert_eq!(state.status, "切换失败");
    }
    #[test]
    fn successful_switch_replaces_members_only_when_complete() {
        let mut state = signed_in();
        let id = state.begin_switch("new").unwrap();
        assert_eq!(state.directory.selected_slug.as_deref(), Some("old"));
        state.apply(id, Event::Ready(verified_view("new"), "切换完成".into()));
        assert_eq!(state.directory.selected_slug.as_deref(), Some("new"));
        assert_eq!(state.directory.members[0].name, "new-已验证成员");
    }
    #[test]
    fn logout_expiry_and_new_login_prevent_late_results_from_restoring_directory() {
        let mut state = signed_in();
        let old = state.begin_switch("new").unwrap();
        state.clear(state.next_epoch(), "已退出".into());
        state.apply(old, Event::Ready(verified_view("new"), "迟到".into()));
        assert!(!state.signed_in);
        assert!(state.directory.members.is_empty());
        let id = state.begin_login();
        state.apply(id, Event::Cleared("过期".into()));
        state.apply(id, Event::Ready(verified_view("new"), "同代迟到".into()));
        assert!(!state.signed_in);
        assert_eq!(state.status, "过期");
        let newer = state.begin_login();
        state.apply(id, Event::Failed("旧失败".into()));
        assert_eq!(state.epoch, newer);
        assert_eq!(state.phase, Phase::Login);
    }
    #[test]
    fn backend_gate_rejects_superseded_expired_and_duplicate_completions() {
        let mut gate = CompletionGate::default();
        gate.start(1);
        gate.start(2);
        assert!(!gate.finish(1));
        assert!(gate.finish(2));
        assert!(!gate.finish(2));
        gate.start(3);
        gate.invalidate(3);
        assert!(!gate.finish(3));
    }
    #[test]
    fn empty_real_workspace_list_does_not_invent_a_selection() {
        let mut state = IdentityViewState::new(true);
        let id = state.begin_login();
        state.apply(
            id,
            Event::Ready(DirectoryView::default(), "尚无工作区".into()),
        );
        assert!(state.signed_in);
        assert!(state.directory.selected_slug.is_none());
        assert!(state.directory.workspaces.is_empty());
        assert_eq!(state.begin_switch("default"), None);
    }
}

/// 实验功能全部在同一文件内隔离；默认构建不创建信令网络或聊天控件。
#[cfg(feature = "experimental-enterprise-signaling")]
mod enterprise_chat {
    #[allow(dead_code)] // Commands are exposed to the collaboration UI in a separate PR.
    pub(super) mod parallel;
    pub(super) mod parallel_v2;
    #[allow(dead_code)] // Separate UI integration.
    pub(super) mod search;
    use super::*;
    #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
    pub(super) mod account_fixture;
    #[cfg(all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-files"
    ))]
    pub(super) mod file_controls_fixture;
    #[cfg(feature = "experimental-enterprise-files")]
    pub(super) mod files;
    pub(super) mod local_clear;
    #[cfg(all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-files"
    ))]
    pub(super) mod low_window_fixture;
    mod message_screen;
    use crate::collaboration::{
        Activity, Change, ConversationId, Direct,
        history::{self, Archive},
    };
    use crate::enterprise_peer::{EnterprisePeer, LeaseObserver};
    use crate::first_screen::{self, Delivery, Message};
    use crate::reliable::{Effect, Link, MAGIC};
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::activity_parallel_fixture;
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::assistant_dialog_formal_fixture;
    #[cfg(all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-files"
    ))]
    pub(super) use message_screen::file_index_preview_fixture;
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::formal_fixture;
    pub(super) use message_screen::formal_panel_with_groups;
    pub(super) use message_screen::group_screen::Controller as GroupController;
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::group_screen::fixture as group_preview_fixture;
    #[cfg(all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-files"
    ))]
    pub(super) use message_screen::local_time_preview_fixture;
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::meeting_navigation_fixture;
    #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
    pub(super) use message_screen::member_fixture_source;
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::member_new_formal_fixture;
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    pub(super) use message_screen::panels_formal_fixture;
    use std::collections::BTreeMap;
    use surreal_ck_native_identity::SignalConnection;
    use surreal_ck_native_signaling::Signaling;
    use surreal_ck_peer_transport::chat::{Event as PeerEvent, MAX_TEXT_BYTES};
    use tokio::{sync::oneshot, task::JoinHandle, time::Duration};

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(super) struct MemberChoice {
        pub id: String,
        pub name: String,
        pub pending: bool,
    }
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(crate) struct Invitation {
        id: String,
        sender: String,
        name: String,
    }
    pub(super) enum Action {
        ClearLocal(history::ClearTarget),
        #[allow(dead_code)]
        Search(search::Query, search::Reply),
        Parallel(parallel::Port),
        Change(ConversationId, Change),
        GroupFrame(Vec<u8>),
        #[cfg(feature = "experimental-enterprise-files")]
        #[allow(dead_code)]
        Files(files::Query, files::Reply),
        Enable,
        EnableRelay,
        Invite(String),
        Accept(String),
        Reject(String),
        Send(u64, Message),
        Stop,
    }
    pub(crate) enum Update {
        Cleared,
        SupportsGroup,
        GroupFrame(Vec<u8>),
        Listening(String),
        Inbox(Vec<Invitation>),
        AcceptRetry(&'static str),
        Negotiating(String),
        Recovering,
        Open(LeaseObserver),
        Text(String, LeaseObserver),
        Bound(Direct, Vec<Message>, LeaseObserver),
        Activity(ConversationId, Activity, LeaseObserver),
        Incoming(Message, Activity, LeaseObserver, oneshot::Sender<()>),
        Queued(u64, Message, LeaseObserver),
        Rejected,
        Stopped(String, bool),
    }
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    enum ChatPhase {
        #[default]
        Off,
        Starting,
        Listening,
        Negotiating,
        Connected,
        Stopping,
        CloseFailed,
    }
    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    pub(super) struct ViewState {
        pub(super) generation: u64,
        operation: u64,
        phase: ChatPhase,
        busy: bool,
        member_id: String,
        status: String,
        invitations: Vec<Invitation>,
        selected_invitation: Option<Invitation>,
        messages: Vec<Message>,
        draft: String,
        peer: Option<MemberChoice>,
        drafts: BTreeMap<String, String>,
        history: BTreeMap<String, Vec<Message>>,
        direct: Option<Direct>,
        activity: Option<Activity>,
        sequence: u64,
    }
    impl ViewState {
        pub(super) fn invalidate(&mut self) {
            let generation = self.generation.wrapping_add(1);
            *self = Self {
                generation,
                ..Self::default()
            };
        }
        fn enable(&mut self) -> Option<u64> {
            if self.phase != ChatPhase::Off {
                return None;
            }
            self.generation = self.generation.wrapping_add(1);
            self.busy = false;
            self.phase = ChatPhase::Starting;
            self.status = "正在连接…".into();
            Some(self.generation)
        }
        fn stop(&mut self) -> u64 {
            self.generation = self.generation.wrapping_add(1);
            first_screen::failed(&mut self.messages);
            self.archive_conversation();
            self.busy = false;
            self.invitations.clear();
            self.selected_invitation = None;
            self.phase = ChatPhase::Stopping;
            self.status = "正在断开聊天…".into();
            self.generation
        }
        pub(super) fn can_choose(&self) -> bool {
            self.phase == ChatPhase::Listening && !self.busy
        }
        pub(super) fn can_contact(&self) -> bool {
            self.phase == ChatPhase::Off || self.can_choose()
        }
        pub(super) fn is_local(&self, member_id: &str) -> bool {
            self.member_id == member_id
        }
        pub(super) fn contact_request_failed(&self) -> bool {
            matches!(
                self.phase,
                ChatPhase::Off | ChatPhase::Stopping | ChatPhase::CloseFailed
            )
        }
        pub(super) fn clear_conversation_target(&self) -> Option<history::ClearTarget> {
            self.direct.as_ref().map(|d| {
                history::ClearTarget::Conversation(d.conversation.clone(), d.local.clone())
            })
        }
        pub(super) fn activity(&self) -> Option<&Activity> {
            if self.phase != ChatPhase::Connected || self.direct.is_none() {
                return None;
            }
            self.activity.as_ref()
        }
        pub(super) fn conversation_id(&self) -> Option<&ConversationId> {
            self.direct.as_ref().map(|d| &d.conversation)
        }
        fn prepare_send(&mut self, retry: Option<usize>) -> Option<Action> {
            if self.phase != ChatPhase::Connected || self.busy {
                return None;
            }
            let direct = self.direct.as_ref()?;
            let sequence = self.sequence.checked_add(1)?;
            let operation = self.operation.checked_add(1)?;
            let text = match retry {
                Some(index) => self
                    .messages
                    .get(index)
                    .filter(|m| m.mine && m.delivery == Delivery::Failed)?
                    .text
                    .clone(),
                None if !self.draft.trim().is_empty() && self.draft.len() <= MAX_TEXT_BYTES => {
                    std::mem::take(&mut self.draft)
                }
                None => return None,
            };
            let row = Message {
                id: direct.message_id(true, sequence),
                mine: true,
                text,
                delivery: Delivery::Sending,
                at: std::time::SystemTime::now(),
            };
            self.sequence = sequence;
            self.operation = operation;
            if let Some(index) = retry {
                self.messages[index] = row.clone();
            } else {
                first_screen::record(&mut self.messages, row.clone());
            }
            Some(Action::Send(operation, row))
        }
        fn archive_conversation(&mut self) {
            self.activity = None;
            self.direct = None;
            let draft = std::mem::take(&mut self.draft);
            let messages = std::mem::take(&mut self.messages);
            if let Some(peer) = self.peer.take() {
                if !draft.is_empty() {
                    self.drafts.insert(peer.id.clone(), draft);
                }
                if !messages.is_empty() {
                    self.history.insert(peer.id, messages);
                }
            }
        }
        fn select_peer(&mut self, peer: MemberChoice) {
            if self.peer.as_ref().is_none_or(|active| active.id != peer.id) {
                self.archive_conversation();
                self.draft = self.drafts.remove(&peer.id).unwrap_or_default();
                self.messages = self.history.remove(&peer.id).unwrap_or_default();
            }
            self.peer = Some(peer);
        }
        pub(super) fn apply(&mut self, generation: u64, update: Update) {
            if generation != self.generation {
                return;
            }
            match update {
                Update::Open(lease)
                | Update::Text(_, lease)
                | Update::Queued(_, _, lease)
                | Update::Bound(_, _, lease)
                | Update::Activity(_, _, lease)
                | Update::Incoming(_, _, lease, _)
                    if matches!(self.phase, ChatPhase::Negotiating | ChatPhase::Connected)
                        && !lease.is_active() =>
                {
                    self.phase = ChatPhase::Stopping;
                    self.busy = false;
                    self.messages.clear();
                    self.draft.clear();
                    self.drafts.clear();
                    self.history.clear();
                    self.direct = None;
                    self.peer = None;
                    self.status = "成员有效性已失效，正在等待聊天关闭确认…".into();
                }
                Update::Cleared => {
                    self.invalidate();
                    self.status = "所选本机聊天记录已清除。".into();
                }
                Update::Listening(id) if self.phase == ChatPhase::Starting => {
                    self.member_id = id;
                    self.phase = ChatPhase::Listening;
                    self.status = "选择一位成员，或接受收到的邀请。".into();
                }
                Update::Inbox(invitations) if self.phase == ChatPhase::Listening => {
                    if self.selected_invitation.as_ref().is_some_and(|selected| {
                        !invitations
                            .iter()
                            .any(|item| item.id == selected.id && item.sender == selected.sender)
                    }) {
                        self.selected_invitation = None;
                    }
                    self.invitations = invitations
                }
                Update::AcceptRetry(reason) if self.phase == ChatPhase::Listening && self.busy => {
                    self.archive_conversation();
                    self.busy = false;
                    self.status = format!(
                        "{reason}。尚未提交接受，请检查网络，邀请仍在列表时可再次点击接受。"
                    );
                }
                Update::Negotiating(message)
                    if matches!(self.phase, ChatPhase::Listening | ChatPhase::Negotiating) =>
                {
                    self.phase = ChatPhase::Negotiating;
                    self.busy = false;
                    self.invitations.clear();
                    self.selected_invitation = None;
                    self.status = message;
                }
                Update::Recovering if self.phase == ChatPhase::Connected => {
                    self.status =
                        "网络中断，正在自动重连。未确认消息将在重连后重发，请勿关闭会话。".into();
                }
                Update::Bound(direct, rows, _)
                    if self.phase == ChatPhase::Negotiating
                        && self.member_id == direct.local
                        && self
                            .peer
                            .as_ref()
                            .is_some_and(|peer| peer.id == direct.peer) =>
                {
                    if self
                        .conversation_id()
                        .is_some_and(|id| id != &direct.conversation)
                    {
                        self.messages.clear();
                    }
                    self.activity = None;
                    self.direct = Some(direct);
                    self.sequence = 0;
                    history::merge(&mut self.messages, rows);
                }
                Update::Open(_)
                    if matches!(self.phase, ChatPhase::Negotiating | ChatPhase::Connected) =>
                {
                    self.phase = ChatPhase::Connected;
                    self.status.clear();
                }
                Update::Activity(id, state, lease)
                    if self.conversation_id() == Some(&id)
                        && lease.is_active()
                        && matches!(self.phase, ChatPhase::Connected | ChatPhase::Negotiating) =>
                {
                    self.activity = Some(state);
                }
                Update::Incoming(message, activity, lease, accepted)
                    if self.phase == ChatPhase::Connected && lease.is_active() =>
                {
                    self.activity = Some(activity);
                    first_screen::record(&mut self.messages, message);
                    let _ = accepted.send(());
                }
                Update::Text(message, _) if self.phase == ChatPhase::Connected => {
                    first_screen::received(&mut self.messages, message);
                }
                Update::Queued(operation, message, _)
                    if self.phase == ChatPhase::Connected && self.operation == operation =>
                {
                    self.busy = false;
                    first_screen::record(&mut self.messages, message);
                }
                Update::Rejected if self.phase == ChatPhase::Listening => {
                    self.busy = false;
                    self.invitations.clear();
                    self.selected_invitation = None;
                    self.status = "已拒绝邀请。".into();
                }
                Update::Stopped(message, confirmed) => {
                    first_screen::failed(&mut self.messages);
                    self.busy = false;
                    self.phase = if confirmed {
                        ChatPhase::Off
                    } else {
                        ChatPhase::CloseFailed
                    };
                    self.member_id.clear();
                    self.invitations.clear();
                    self.selected_invitation = None;
                    self.status = message;
                }
                _ => {}
            }
        }
    }

    pub(super) struct Worker {
        generation: u64,
        commands: async_channel::Sender<Action>,
        stop: oneshot::Sender<()>,
        task: JoinHandle<Result<Option<String>, String>>,
    }
    #[derive(Default)]
    pub(super) struct Slot {
        lookup: Option<JoinHandle<()>>,
        worker: Option<Worker>,
        // 只有本地关闭未确认会锁住新连接；远端 end 失败只提示，不阻止切换。
        close_error: Option<String>,
        #[cfg(feature = "experimental-enterprise-files")]
        file_query: Option<JoinHandle<()>>,
    }
    pub(super) async fn shutdown(slot: &mut Slot) -> Result<Option<String>, String> {
        abort(&mut slot.lookup);
        let mut remote_warning = None;
        #[cfg(feature = "experimental-enterprise-files")]
        abort(&mut slot.file_query);
        if let Some(worker) = slot.worker.take() {
            let _ = worker.stop.send(());
            let result = worker
                .task
                .await
                .unwrap_or_else(|_| Err("聊天后台意外结束，关闭未确认".into()));
            match result {
                Err(error) => slot.close_error = Some(error),
                Ok(warning) => remote_warning = warning,
            }
        }
        slot.close_error.clone().map_or(Ok(remote_warning), Err)
    }
    pub(super) fn add_close_warning(
        result: Result<Directory, String>,
        warning: Option<String>,
    ) -> Result<Directory, String> {
        let Some(warning) = warning else {
            return result;
        };
        match result {
            Ok(mut directory) => {
                directory
                    .message
                    .push_str(&format!(" 本地旧聊天已关闭；远端结束状态未确认：{warning}"));
                Ok(directory)
            }
            Err(error) => Err(format!(
                "{error}。本地旧聊天已关闭；远端结束状态未确认：{warning}"
            )),
        }
    }
    pub(super) fn close_message(message: String, result: Result<Option<String>, String>) -> String {
        match result {
            Ok(None) => message,
            Ok(Some(warning)) => format!("{message} 本地通道已关闭；远端结束状态未确认：{warning}"),
            Err(error) => {
                format!("本地登录已清除，但聊天关闭未确认：{error}。请退出应用确认断开。")
            }
        }
    }
    pub(super) async fn dispatch(
        epoch: u64,
        generation: u64,
        action: Action,
        directory: Option<&Directory>,
        slot: &mut Slot,
        out: &async_channel::Sender<(u64, Event)>,
    ) {
        if let Action::Search(query, reply) = action {
            abort(&mut slot.lookup);
            slot.lookup = search::start(directory, query, reply);
            return;
        }
        if let Action::ClearLocal(target) = action {
            let Some(directory) = directory.filter(|d| d.session.ensure_current().is_ok()) else {
                let _ = out
                    .send((
                        epoch,
                        Event::Chat(
                            generation,
                            Update::Stopped("登录已过期，未清除。".into(), false),
                        ),
                    ))
                    .await;
                return;
            };
            let owner = directory.session.subject().to_owned();
            let update = match shutdown(slot).await {
                Err(_) => Update::Stopped("聊天关闭未确认，未清除。".into(), false),
                Ok(_) => {
                    let result = tokio::task::spawn_blocking(move || {
                        let root = crate::startup::private_data_dir()
                            .ok_or(std::io::ErrorKind::NotFound)?;
                        history::clear(&root, &owner, target)
                    })
                    .await;
                    if matches!(result, Ok(Ok(()))) {
                        Update::Cleared
                    } else {
                        Update::Stopped("本机记录清除未完成，请重试。".into(), true)
                    }
                }
            };
            let _ = out.send((epoch, Event::Chat(generation, update))).await;
            return;
        }
        #[cfg(feature = "experimental-enterprise-files")]
        if let Action::Files(query, reply) = action {
            abort(&mut slot.file_query);
            slot.file_query = files::start(directory, query, reply);
            return;
        }
        if matches!(action, Action::Stop) {
            let result = shutdown(slot).await;
            let confirmed = result.is_ok();
            let message = match result {
                Ok(None) => "团队会话已断开。".into(),
                Ok(Some(warning)) => format!("本地聊天已停止；远端结束状态未确认：{warning}"),
                Err(error) => format!("聊天关闭未确认：{error}。请退出应用确认断开。"),
            };
            let _ = out
                .send((
                    epoch,
                    Event::Chat(generation, Update::Stopped(message, confirmed)),
                ))
                .await;
            return;
        }
        let Some(directory) = directory.filter(|d| {
            d.session.ensure_current().is_ok()
                && d.view.can_chat
                && d.collaboration
                    .as_ref()
                    .is_some_and(|c| c.ensure_current().is_ok())
        }) else {
            let _ = out
                .send((
                    epoch,
                    Event::Chat(
                        generation,
                        Update::Stopped(
                            "需要当前工作区的真人 participant 会话；管理员 system 身份不可代用。"
                                .into(),
                            true,
                        ),
                    ),
                ))
                .await;
            return;
        };
        if matches!(
            action,
            Action::Enable | Action::EnableRelay | Action::Parallel(_)
        ) {
            if let Err(error) = shutdown(slot).await {
                let _ = out
                    .send((
                        epoch,
                        Event::Chat(
                            generation,
                            Update::Stopped(
                                format!("关闭未确认：{error}。请退出应用确认断开。"),
                                false,
                            ),
                        ),
                    ))
                    .await;
                return;
            }
            let Some(slug) = directory.view.selected_slug.clone() else {
                return;
            };
            let Some(session) = directory.collaboration.clone() else {
                return;
            };
            let members = directory.view.chat_members.clone();
            let (commands, requests) = async_channel::bounded(8);
            let (stop, stopped) = oneshot::channel();
            let output = out.clone();
            if let Action::Parallel(port) = action {
                let task = tokio::spawn(async move {
                    let result = parallel::serve(port, session, slug, members, stopped).await;
                    emit(
                        &output,
                        epoch,
                        generation,
                        Update::Stopped(
                            result
                                .clone()
                                .err()
                                .unwrap_or_else(|| "并行会话已关闭".into()),
                            result.is_ok(),
                        ),
                    );
                    result
                });
                slot.worker = Some(Worker {
                    generation,
                    commands,
                    stop,
                    task,
                });
                return;
            }
            let task = tokio::spawn(run(
                epoch,
                generation,
                session,
                slug,
                members,
                output,
                requests,
                stopped,
                matches!(action, Action::EnableRelay),
                false,
            ));
            slot.worker = Some(Worker {
                generation,
                commands,
                stop,
                task,
            });
        } else if let Some(worker) = slot.worker.as_ref().filter(|w| w.generation == generation)
            && worker.commands.try_send(action).is_err()
        {
            let result = shutdown(slot).await;
            let confirmed = result.is_ok();
            let message = match result {
                Ok(None) => "聊天后台不可用，已完成停止；可明确重新启用。".to_owned(),
                Ok(Some(warning)) => format!("本地聊天已停止；远端结束未确认：{warning}"),
                Err(_) => "聊天后台不可用且关闭未确认，请退出应用确认断开。".to_owned(),
            };
            let _ = out
                .send((
                    epoch,
                    Event::Chat(generation, Update::Stopped(message, confirmed)),
                ))
                .await;
        }
    }
    use surreal_ck_peer_transport::Route as ChatRoute;

    async fn chat_route(
        session: &Session,
        relay: bool,
    ) -> Result<(ChatRoute, Vec<String>), String> {
        let (client, _) = configured()?;
        let ice = client.meeting_ice_servers(session).await;
        if !relay {
            // A local direct connection must still work when the ICE service is unavailable.
            let stun = ice
                .into_iter()
                .flat_map(|config| config.ice_servers)
                .filter(|server| server.username.is_none())
                .flat_map(|server| server.urls)
                .collect();
            return Ok((ChatRoute::Direct, stun));
        }
        let unavailable = "会议中继不可用，请检查网络后重试。";
        for server in ice.map_err(|_| unavailable)?.ice_servers {
            if let (Some(user), Some(password)) = (server.username, server.credential) {
                return Ok((
                    ChatRoute::RelayFallback {
                        urls: server.urls,
                        username: user.as_str().to_owned(),
                        credential: password.as_str().to_owned(),
                    },
                    Vec::new(),
                ));
            }
        }
        Err(unavailable.into())
    }

    // Only before accept_via. Never replay an ambiguous write.
    fn accept_preflight<T>(result: Result<T, IdentityError>) -> Result<Option<T>, String> {
        match result {
            Ok(connection) => Ok(Some(connection)),
            Err(IdentityError::Network | IdentityError::Http(408 | 502..=504)) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }
    async fn connection(session: Arc<Session>, slug: &str) -> Result<SignalConnection, String> {
        let (client, database) = configured()?;
        SignalConnection::connect(&client, session, &database, slug)
            .await
            .map_err(|error| error.to_string())
    }
    fn emit(
        out: &async_channel::Sender<(u64, Event)>,
        epoch: u64,
        generation: u64,
        update: Update,
    ) -> bool {
        // UI 不消费/缓冲已满时 fail closed，不能让停机卡在一条显示消息上。
        out.try_send((epoch, Event::Chat(generation, update)))
            .is_ok()
    }
    async fn resume(
        session: Arc<Session>,
        slug: &str,
        local: &str,
        link: &Link,
        relay: bool,
    ) -> Result<(EnterprisePeer, tokio::sync::mpsc::Receiver<PeerEvent>), String> {
        let key = link.key.as_ref().ok_or("未建立续连密钥")?;
        let mut conn = connection(session.clone(), slug).await?;
        if conn.member_id() != local {
            return Err("身份已变化".into());
        }
        conn.revalidate_peer(&link.target)
            .await
            .map_err(|e| e.to_string())?;
        if link.caller {
            EnterprisePeer::invite_bound(
                conn,
                &link.target,
                chat_route(&session, relay).await?,
                Some(key),
            )
            .await
        } else {
            let rows = Signaling::new(conn)
                .inbox()
                .await
                .map_err(|e| e.to_string())?;
            for row in rows.into_iter().filter(|r| r.sender == link.target).take(8) {
                let conn = connection(session.clone(), slug).await?;
                if conn.member_id() != local {
                    return Err("身份已变化".into());
                }
                if let Ok(pair) = EnterprisePeer::accept_bound(
                    conn,
                    &row.id,
                    chat_route(&session, relay).await?,
                    Some((&link.target, key)),
                )
                .await
                {
                    return Ok(pair);
                }
            }
            Err("等待原会话".into())
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run(
        epoch: u64,
        generation: u64,
        session: Arc<Session>,
        slug: String,
        members: Vec<MemberChoice>,
        out: async_channel::Sender<(u64, Event)>,
        commands: async_channel::Receiver<Action>,
        mut stop: oneshot::Receiver<()>,
        relay: bool,
        parallel: bool,
    ) -> Result<Option<String>, String> {
        let connected = tokio::select! {
            biased;
            _ = &mut stop => return Ok(None),
            result = connection(session.clone(), &slug) => result,
        };
        let db_connection = match connected {
            Ok(connection) => connection,
            Err(error) => {
                emit(
                    &out,
                    epoch,
                    generation,
                    Update::Stopped(format!("信令未启用：{error}"), true),
                );
                return Ok(None);
            }
        };
        let mut inbox = Signaling::new(db_connection);
        let member_id = inbox.member_id().to_owned();
        if !emit(
            &out,
            epoch,
            generation,
            Update::Listening(member_id.clone()),
        ) {
            return Ok(None);
        }
        let mut peer: Option<EnterprisePeer> = None;
        let mut events: Option<tokio::sync::mpsc::Receiver<PeerEvent>> = None;
        #[cfg(feature = "experimental-enterprise-media")]
        let mut media_events: Option<async_channel::Receiver<crate::call_bridge::Notice>> = None;
        #[cfg(feature = "experimental-enterprise-files")]
        let mut files_attached = false;
        let mut invitations = Vec::<Invitation>::new();
        let mut link = Link::default();
        let mut group_capable = false;
        let mut archive: Option<Archive> = None;
        let mut outgoing: Option<Message> = None;
        let mut retry = false;
        let mut resuming = false;
        let mut retry_at = tokio::time::Instant::now();
        let mut timeout_at = None;
        let mut opened = false;
        use crate::reliable::{Introduction, Next, UPGRADE};
        let mut intro = Introduction::default();
        let mut handshake = crate::reliable::EarlyHello::default();
        let mut awaiting_answer = false;
        let mut ticker = tokio::time::interval(Duration::from_secs(4));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut expiry = tokio::time::interval(Duration::from_secs(1));
        let reason = loop {
            if retry {
                if !link.established {
                    break "未完成回执协商，请升级吉吉客户端后重新邀请。".into();
                }
                if !emit(&out, epoch, generation, Update::Recovering) {
                    break "聊天界面已关闭。".into();
                }
                drop(events.take());
                #[cfg(feature = "experimental-enterprise-files")]
                {
                    files_attached = false;
                }
                #[cfg(feature = "experimental-enterprise-media")]
                {
                    media_events = None;
                }
                if let Some(old) = peer.take() {
                    match old.close().await {
                        Ok(result) if result.local_closed => {
                            #[cfg(feature = "experimental-enterprise-files")]
                            if result.file_closure.as_ref().is_some_and(|c| !c.confirmed()) {
                                emit(
                                    &out,
                                    epoch,
                                    generation,
                                    Update::Stopped("文件关闭未确认，已停止重连。".into(), false),
                                );
                                return Err("文件关闭未确认".into());
                            }
                        }
                        _ => {
                            let msg = "本地连接关闭未确认，已停止重连。".to_string();
                            emit(&out, epoch, generation, Update::Stopped(msg.clone(), false));
                            return Err(msg);
                        }
                    }
                }
                opened = false;
                handshake = crate::reliable::EarlyHello::default();
                link.ready = false;
                awaiting_answer = false;
                retry = false;
                resuming = true;
                retry_at = tokio::time::Instant::now() + Duration::from_secs(4);
                timeout_at = None;
            }
            #[cfg(feature = "experimental-enterprise-files")]
            if !files_attached
                && link.ready
                && let Some(peer) = peer.as_mut()
            {
                match peer.attach_files(generation).await {
                    Ok((handle, notices)) => {
                        let Some(store) = archive.clone() else {
                            break "文件索引未就绪".into();
                        };
                        if !handle.bind_archive(store) {
                            break "文件索引会话不匹配".into();
                        }
                        if out
                            .try_send((epoch, Event::FileTools(generation, handle, notices)))
                            .is_err()
                        {
                            break "文件界面未接收会话，正在停止。".into();
                        }
                        files_attached = true;
                    }
                    Err(error) => break format!("文件通道未建立：{error}"),
                }
            }
            #[cfg(feature = "experimental-enterprise-media")]
            if media_events.is_none()
                && link.ready
                && let Some(peer) = peer.as_mut()
                && let (Some(handle), Some(states)) =
                    (peer.media_handle(), peer.media_capture_state())
            {
                if out
                    .try_send((
                        epoch,
                        Event::MediaTools(generation, peer.lease_observer(), handle, states),
                    ))
                    .is_err()
                {
                    break "媒体界面未接收会话，已停止。".into();
                }
                media_events = peer.take_media_events();
            }
            if !link.established {
                match intro.next(std::time::Instant::now()) {
                    Next::Wait => {}
                    Next::Expired => {
                        break "对方未响应新版消息回执，请升级吉吉客户端后重新邀请。".into();
                    }
                    Next::Announce => {
                        let Some(active) = peer.as_ref() else {
                            break "成员会话已失效。".into();
                        };
                        if active.send_text(UPGRADE).await.is_err() {
                            retry = true;
                        }
                        continue;
                    }
                    Next::Challenge => {
                        let Some(active) = peer.as_ref() else {
                            break "成员会话已失效。".into();
                        };
                        opened = true;
                        let Some(frame) = link.open() else {
                            break "无法创建安全会话".into();
                        };
                        if active.send_frame(&frame).await.is_err() {
                            retry = true;
                            continue;
                        }
                        if let Some(bytes) = handshake.take() {
                            let Some(Effect::Reply(reply)) = link.input(&bytes) else {
                                retry = true;
                                continue;
                            };
                            if active.send_frame(&reply).await.is_err() {
                                retry = true;
                                continue;
                            }
                        }
                    }
                }
            }
            tokio::select! {
                biased;
                _ = &mut stop => {
                    if let Some(active)=peer.as_ref().filter(|_|link.ready){
                        let _=tokio::time::timeout(Duration::from_millis(500),active.send_frame(&link.bye())).await;
                    }
                    break "聊天停止请求已处理。".to_owned()
                }
                _ = tokio::time::sleep_until(retry_at), if resuming && peer.is_none()=>{
                    if session.ensure_current().is_err(){break "登录已过期。".into()}
                    match resume(session.clone(),&slug,&member_id,&link,relay).await {
                        Ok((next,rx))=>{
                            events=Some(rx); peer=Some(next);
                            awaiting_answer=link.caller;
                            timeout_at=Some(tokio::time::Instant::now()+Duration::from_secs(55));
                        }
                        Err(_)=>retry_at=tokio::time::Instant::now()+Duration::from_secs(6),
                    }
                }
                notice = async {
                    #[cfg(feature = "experimental-enterprise-media")]
                    if let Some(events) = media_events.as_ref() { return events.recv().await.ok(); }
                    std::future::pending::<Option<crate::call_bridge::Notice>>().await
                } => {
                    #[cfg(feature = "experimental-enterprise-media")]
                    if let Some(notice) = notice {
                        if out.try_send((epoch, Event::Media(generation, notice))).is_err() { break "媒体界面缓冲已满，已请求停止。".into(); }
                    } else { retry=true;continue; }
                    #[cfg(not(feature = "experimental-enterprise-media"))]
                    let _ = notice;
                }
                _ = expiry.tick() => {
                    if session.ensure_current().is_err() { break "登录已过期，聊天已停止接收新操作。".into(); }
                    if peer.as_ref().is_some_and(|peer| !peer.lease_active()) || timeout_at.is_some_and(|t|tokio::time::Instant::now()>=t) || (opened && link.stalled()) {retry=true;continue;}
                    if let (Some(active),Some(frame))=(peer.as_ref(),link.tick()) && active.send_frame(&frame).await.is_err() {retry=true;continue;}
                }
                event = async {
                    match events.as_mut() {
                        Some(events) => events.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match event {
                        Some(PeerEvent::Binary(bytes)) if !opened && bytes.starts_with(MAGIC)=>{
                            if !handshake.hold(bytes){retry=true;}
                        }
                        Some(PeerEvent::Text(text)) if !opened && !link.established && text==UPGRADE => intro.notice(),
                        Some(PeerEvent::Open) if !opened => {
                            let Some(peer) = peer.as_ref().filter(|p| p.lease_active()) else { break "成员会话已失效。".into(); };
                            if !link.established {intro.opened(std::time::Instant::now());continue;}
                            opened = true;
                            let Some(frame)=link.open() else {break "无法创建安全会话".into()};
                            if peer.send_frame(&frame).await.is_err(){retry=true;continue;}
                            if let Some(bytes)=handshake.take(){
                                let Some(Effect::Reply(reply))=link.input(&bytes) else {retry=true;continue;};
                                if peer.send_frame(&reply).await.is_err(){retry=true;}
                            }
                        }
                        Some(PeerEvent::Binary(bytes)) if opened && bytes.starts_with(MAGIC)=>{
                            let Some(active)=peer.as_ref().filter(|p|p.lease_active()) else {retry=true;continue};
                            if parallel && link.ready && bytes==parallel::PROBE {
                                group_capable=true;
                                if !emit(&out,epoch,generation,Update::SupportsGroup){break "会话已关闭".into()}
                            }
                            if parallel && group_capable && link.ready && bytes.starts_with(parallel::PREFIX){
                                if bytes.len()>MAX_TEXT_BYTES || !emit(&out,epoch,generation,Update::GroupFrame(bytes)){break "群聊数据不可用".into()}
                                continue;
                            }
                            let frame=match link.input(&bytes){
                                Some(Effect::Ready)=>{
                                    if archive.is_none() {
                                        let Some(invitation) = active.invitation_id().await else { break "无法核对会话邀请".into() };
                                        let Some(direct) = Direct::new(inbox.database(), &member_id, &link.target, &invitation) else { break "无法核对会话成员".into() };
                                        let Some(root) = crate::startup::private_data_dir() else { break "本机聊天记录目录不可用".into() };
                                        let store = Archive::new(&root, session.subject(), direct.clone());
                                        let restored=tokio::select!{
                                            biased;
                                            _=&mut stop=>break "聊天停止请求已处理。".into(),
                                            result=store.restore()=>result,
                                        };
                                        let rows=match restored{
                                            Ok(rows)=>rows,
                                            Err(e)=>break history::restore_error(&e),
                                        };
                                        if !active.lease_active() || session.ensure_current().is_err() { break "成员会话已失效".into() }
                                        if !emit(&out,epoch,generation,Update::Bound(direct,rows,active.lease_observer())){break "聊天界面已关闭".into()}
                                        let Ok(activity)=store.activity().await else {break "会话状态无法读取，原文件已保留".into()};
                                        if !emit(&out,epoch,generation,Update::Activity(store.direct.conversation.clone(),activity,active.lease_observer())){break "聊天界面已关闭".into()}
                                        archive=Some(store);
                                    }
                                    if parallel && active.send_frame(parallel::PROBE).await.is_err(){retry=true;continue}
                                    resuming=false;
                                    timeout_at=None;
                                    if !emit(&out,epoch,generation,Update::Open(active.lease_observer())){break "聊天界面已关闭".into()}
                                    link.tick()
                                }
                                Some(Effect::Incoming(id,text))=>{
                                    let Some(store)=&archive else {break "聊天记录尚未就绪".into()};
                                    let row=Message {id:store.direct.message_id(false,id),mine:false,text,delivery:Delivery::Sent,at:std::time::SystemTime::now()};
                                    let Ok((message,activity))=store.record(row).await else {break "聊天记录保存失败，未发送回执".into()};
                                    let (accepted,receipt)=oneshot::channel();
                                    if !emit(&out,epoch,generation,Update::Incoming(message,activity,active.lease_observer(),accepted)){break "聊天缓冲已满".into()}
                                    tokio::select! {
                                        _=&mut stop=>break "聊天停止请求已处理。".into(),
                                        accepted=receipt=>if accepted.is_err(){retry=true;continue;}
                                    }
                                    Some(link.accepted(id))
                                }
                                Some(Effect::Delivered(op,body))=>{
                                    let (Some(store),Some(mut row))=(&archive,outgoing.take()) else {break "消息回执与当前会话不符".into()};
                                    if row.text!=body {break "发送内容与原操作不符".into()}
                                    row.delivery=Delivery::Sent;
                                    let saved=store.save(row.clone()).await;
                                    if !emit(&out,epoch,generation,Update::Queued(op,row,active.lease_observer())){break "聊天界面已关闭".into()}
                                    if saved.is_err(){break "对方已接收，本机记录保存失败".into()}
                                    None
                                }
                                Some(Effect::Reply(bytes))=>Some(bytes),
                                Some(Effect::Ignore)=>None,
                                Some(Effect::End)=>break "对端已结束会话。".into(),
                                None if resuming=>{retry=true;continue;}
                                None=>break "无法核实原会话，已停止。".into()
                            };
                            if let Some(frame)=frame && active.send_frame(&frame).await.is_err() {retry=true;}

                        }
                        Some(PeerEvent::Text(text)) if link.ready => {
                            let Some(peer) = peer.as_ref().filter(|p| p.lease_active()) else { break "成员会话已失效，旧消息已丢弃。".into(); };
                            if !emit(&out, epoch, generation, Update::Text(text, peer.lease_observer())) { break "聊天界面消息缓冲已满。".into(); }
                        }
                        #[cfg(feature = "experimental-enterprise-files")]
                        Some(PeerEvent::Binary(bytes)) if link.ready => {
                            let Some(peer) = peer.as_ref() else { break "文件通道未建立。".into(); };
                            if let Err(error) = peer.file_binary(bytes) { peer.transport_closed(); break format!("文件数据未接收：{error}"); }
                        }
                        Some(PeerEvent::Closed) | None => { if let Some(peer) = peer.as_ref() { peer.transport_closed(); } retry=true;continue; },
                        Some(PeerEvent::State(state)) if matches!(state.as_str(), "failed" | "disconnected" | "closed") => { if let Some(peer) = peer.as_ref() { peer.transport_closed(); } retry=true;continue; },
                        _ => {}
                    }
                }
                request = commands.recv() => {
                    let Ok(request) = request else { break "聊天面板已关闭。".into(); };
                    if session.ensure_current().is_err() { break "登录已过期。".into(); }
                    match request {
                        Action::Invite(recipient) if peer.is_none() => {
                            if recipient == member_id || !members.iter().any(|m| m.id == recipient && !m.pending) { break "接收者不在已验证的可用成员列表中。".into(); }
                            link.target=recipient.clone();
                            link.caller=true;
                            let result = async {
                                let connection = connection(session.clone(), &slug).await?;
                                EnterprisePeer::invite_via(connection, &recipient, chat_route(&session, relay).await?).await
                            }.await;
                            match result {
                                Ok((next, next_events)) => { peer = Some(next); events = Some(next_events); awaiting_answer = true; invitations.clear(); if !emit(&out, epoch, generation, Update::Negotiating("邀请已提交，等待对方明确接受；尚未连通。".into())) { break "聊天界面已关闭。".into(); } }
                                Err(error) => break format!("邀请未完成：{error}。不会自动重复发送。"),
                            }
                        }
                        Action::Accept(id) if peer.is_none() => {
                            if !invitations.iter().any(|invitation| invitation.id == id) { break "该邀请不在最近真实列表中，请重新启用并检查。".into(); }
                            let (client, database) = match configured() {
                                Ok(config) => config,
                                Err(error) => break error,
                            };
                            let connection = match accept_preflight(SignalConnection::connect(&client, session.clone(), &database, &slug).await) {
                                Ok(Some(connection)) => connection,
                                Ok(None) => {
                                    if !emit(&out, epoch, generation, Update::AcceptRetry("工作区或连接校验超时或网络不可用")) { break "聊天界面已关闭。".into(); }
                                    continue;
                                }
                                Err(error) => break format!("接受前校验失败，尚未提交：{error}"),
                            };
                            let Ok(route) = chat_route(&session, relay).await else {
                                if !emit(&out, epoch, generation, Update::AcceptRetry("聊天连接配置不可用")) { break "聊天界面已关闭。".into(); }
                                continue;
                            };
                            link.target=invitations.iter().find(|r|r.id==id).unwrap().sender.clone();
                            let result = EnterprisePeer::accept_via(connection, &id, route).await;
                            match result {
                                Ok((next, next_events)) => { peer = Some(next); events = Some(next_events); invitations.clear(); if !emit(&out, epoch, generation, Update::Negotiating("已接受并提交应答，等待真实聊天通道连通。".into())) { break "聊天界面已关闭。".into(); } }
                                Err(error) => break format!("接受结果未确认：{error}。不会自动重复提交，请重新连接后核对邀请状态。"),
                            }
                        }
                        Action::Reject(id) if peer.is_none() => {
                            if !invitations.iter().any(|invitation| invitation.id == id) { break "该邀请不在最近真实列表中。".into(); }
                            match inbox.reject(&id).await {
                                Ok(()) => { invitations.retain(|i| i.id != id); if !emit(&out, epoch, generation, Update::Rejected) { break "聊天界面已关闭。".into(); } }
                                Err(error) => break format!("拒绝未确认：{error}。不会自动重复提交。"),
                            }
                        }
                        Action::GroupFrame(frame) if parallel && group_capable && link.ready=>{
                            let Some(active)=peer.as_ref() else {break "群聊通道已断开".into()};
                            if active.send_frame(&frame).await.is_err(){retry=true;continue}
                        }
                        Action::Change(id,change)=>{
                            let Some(store)=archive.as_ref().filter(|s|s.direct.conversation==id) else{continue};
                            let Some(active)=peer.as_ref().filter(|p|p.lease_active())else{continue};
                            let Ok(state)=store.change(change).await else{break "会话状态保存失败，请重新连接".into()};
                            if !emit(&out,epoch,generation,Update::Activity(id,state,active.lease_observer())){break "聊天界面已关闭".into()}
                        }
                        Action::Send(operation,row) if link.established=>{
                            let (Some(store),Some(seq))=(&archive,link.next_sequence()) else {break "聊天记录尚未就绪".into()};
                            if row.id!=store.direct.message_id(true,seq) {break "发送操作与当前会话不符".into()}
                            let text=row.text.clone();
                            if text.trim().is_empty() || text.len()>MAX_TEXT_BYTES || !link.queue(operation,text){break "无法加入待发送队列".into()}
                            outgoing=Some(row);
                            if let (Some(active),Some(frame))=(peer.as_ref(),link.tick()) && active.send_frame(&frame).await.is_err() {retry=true;}
                        }
                        _ => break "聊天操作已过期或与当前状态不符。".into(),
                    }
                }
                _ = ticker.tick() => {
                    if let Some(peer) = peer.as_mut() {
                        if awaiting_answer {
                            match peer.poll_answer().await {
                                Ok(true) => { awaiting_answer = false; if !emit(&out, epoch, generation, Update::Negotiating("应答已验证，等待真实聊天通道连通。".into())) { break "聊天界面已关闭。".into(); } }
                                Ok(false) => {}
                                Err(_) if resuming=>{retry=true;continue;}
                                Err(error) => break format!("邀请协商已停止：{error}"),
                            }
                        }
                    } else {
                        if resuming{continue;}
                        match inbox.inbox().await {
                            Ok(rows) => {
                                invitations = rows.into_iter().map(|row| Invitation {
                                    name: members.iter().find(|m| m.id == row.sender).map(|m| m.name.clone()).unwrap_or_else(|| row.sender.clone()),
                                    id: row.id, sender: row.sender,
                                }).collect();
                                if !emit(&out, epoch, generation, Update::Inbox(invitations.clone())) { break "聊天界面已关闭。".into(); }
                            }
                            Err(error) => break format!("邀请列表不可用：{error}"),
                        }
                    }
                }
            }
        };
        // 先解除 on_close 的有界事件队列背压，再等待通道确认；不 abort 已创建的 Peer。
        drop(events.take());
        let closed = match peer.take() {
            Some(peer) => match peer.close().await {
                Ok(outcome) => {
                    let locally_closed = outcome.local_closed;
                    #[cfg(feature = "experimental-enterprise-files")]
                    let locally_closed = locally_closed
                        && outcome
                            .file_closure
                            .as_ref()
                            .is_none_or(crate::enterprise_files::FileClosure::confirmed);
                    // 文件回执由独立FileTools原身份archive保存；关闭失败不能被聊天成功掩盖。
                    if locally_closed {
                        Ok(outcome.remote_end_error)
                    } else {
                        Err(outcome
                            .local_close_error
                            .unwrap_or_else(|| "本地通道或文件清理未确认关闭".into()))
                    }
                }
                Err(error) => Err(error),
            },
            None => Ok(None),
        };
        let message = match &closed {
            Ok(None) => reason,
            Ok(Some(warning)) => format!("{reason} 本地通道已关闭；远端结束状态未确认：{warning}"),
            Err(error) => format!("{reason} 聊天关闭未确认：{error}。请退出应用确认断开。"),
        };
        let message = if closed.is_ok() {
            let retry = if relay {
                "请重新连接并邀请对方。"
            } else {
                "若直连失败，请双方选择“使用会议中继”后重新邀请。"
            };
            format!("{message} {retry} 未确认送达的消息请与对方核实后重发。")
        } else {
            message
        };
        emit(
            &out,
            epoch,
            generation,
            Update::Stopped(message, closed.is_ok()),
        );
        closed
    }

    pub(super) fn send_action(
        state: Signal<IdentityViewState>,
        sender: &async_channel::Sender<Command>,
        action: Action,
    ) {
        let mut next = state.get_untracked();
        if next.phase != Phase::Ready || !next.signed_in || !next.directory.can_chat {
            return;
        }
        let generation = match &action {
            Action::Enable | Action::EnableRelay | Action::Parallel(_) => {
                match next.chat.enable() {
                    Some(value) => value,
                    None => return,
                }
            }
            Action::Stop | Action::ClearLocal(_) => next.chat.stop(),
            Action::Search(..) => next.chat.generation,
            Action::Change(id, _) => {
                if next.chat.conversation_id() != Some(id) || next.chat.activity().is_none() {
                    return;
                }
                next.chat.generation
            }
            #[cfg(feature = "experimental-enterprise-files")]
            Action::Files(..) => next.chat.generation,
            Action::Send(_, _) => {
                if next.chat.phase != ChatPhase::Connected || next.chat.busy {
                    return;
                }
                next.chat.busy = true;
                next.chat.generation
            }
            _ => {
                if !next.chat.can_choose() {
                    return;
                }
                let peer = match &action {
                    Action::Invite(id) => next
                        .directory
                        .chat_members
                        .iter()
                        .find(|member| {
                            &member.id == id && !member.pending && member.id != next.chat.member_id
                        })
                        .cloned(),
                    Action::Accept(id) => next
                        .chat
                        .invitations
                        .iter()
                        .find(|invitation| &invitation.id == id)
                        .map(|invitation| MemberChoice {
                            id: invitation.sender.clone(),
                            name: invitation.name.clone(),
                            pending: false,
                        }),
                    _ => None,
                };
                if matches!(action, Action::Invite(_) | Action::Accept(_)) {
                    let Some(peer) = peer else {
                        return;
                    };
                    next.chat.select_peer(peer);
                }
                next.chat.busy = true;
                next.chat.status = "正在处理邀请…".into();
                next.chat.generation
            }
        };
        if sender
            .try_send(Command::Chat(next.epoch, generation, action))
            .is_err()
        {
            next.chat.apply(
                generation,
                Update::Stopped("企业聊天后台不可用，关闭未确认。".into(), false),
            );
        }
        state.set(next);
    }

    fn submit_message(
        state: Signal<IdentityViewState>,
        sender: &async_channel::Sender<Command>,
        retry: Option<usize>,
    ) {
        let mut next = state.get_untracked();
        if !next.signed_in
            || next.phase != Phase::Ready
            || !next.directory.can_chat
            || next.chat.phase != ChatPhase::Connected
            || next.chat.busy
        {
            return;
        }
        let Some(action) = next.chat.prepare_send(retry) else {
            return;
        };
        state.set(next);
        send_action(state, sender, action);
    }

    pub(super) fn panel(
        state: Signal<IdentityViewState>,
        commands: async_channel::Sender<Command>,
        stop_tools: impl Fn() + Copy + 'static,
    ) -> impl IntoElement {
        let enable = commands.clone();
        let relay = commands.clone();
        let stop = commands.clone();
        let invite = commands.clone();
        let accept = commands.clone();
        let reject = commands.clone();
        let typing = || crate::shell::narrow() && keyboard_height().0 > 0.;
        let card = ui::card();
        #[cfg(target_os = "macos")]
        let card = card.child(when(
            move || {
                state.get().directory.can_chat && state.get().chat.phase != ChatPhase::Connected
            },
            || {
                ui::note(|| {
                    crate::lang::display_status(
                        crate::lang::english(),
                        crate::collaboration::history::keychain_notice(),
                    )
                })
            },
        ));
        card.child(when(move || !typing(), || ui::page_title("团队会话")))
            .child(ui::note(move || {
                if !state.get().directory.can_chat {
                    crate::lang::known("当前工作区暂不可用。").to_owned()
                } else {
                    crate::lang::display_status(crate::lang::english(), &state.get().chat.status)
                }
            }))
            .child(
                view()
                    .flex_row()
                    .flex_wrap()
                    .style_when(typing, |style| style.hidden())
                    .gap_2()
                    .child(ui::action(
                        "连接团队会话",
                        move || {
                            let s = state.get();
                            s.phase != Phase::Ready
                                || !s.directory.can_chat
                                || s.chat.phase != ChatPhase::Off
                        },
                        move || send_action(state, &enable, Action::Enable),
                    ))
                    .child(ui::secondary(
                        "使用会议中继",
                        move || {
                            let s = state.get();
                            s.phase != Phase::Ready
                                || !s.directory.can_chat
                                || s.chat.phase != ChatPhase::Off
                        },
                        move || send_action(state, &relay, Action::EnableRelay),
                    ))
                    .child(ui::secondary(
                        "断开会话",
                        move || {
                            matches!(
                                state.get().chat.phase,
                                ChatPhase::Off | ChatPhase::Stopping | ChatPhase::CloseFailed
                            )
                        },
                        move || {
                            stop_tools();
                            send_action(state, &stop, Action::Stop);
                        },
                    )),
            )
            .child(when(
                move || state.get().chat.phase == ChatPhase::Listening,
                move || {
                    let invite = invite.clone();
                    let accept = accept.clone();
                    let reject = reject.clone();
                    view()
                        .gap_2()
                        .child(ui::section_label("发起会话"))
                        .child(
                            virtual_list(
                                move || state.get().directory.chat_members.len(),
                                move |at| {
                                    let invite = invite.clone();
                                    view()
                                        .flex_row()
                                        .gap_2()
                                        .child(
                                            text(move || {
                                                state
                                                    .get()
                                                    .directory
                                                    .chat_members
                                                    .get(at.index())
                                                    .map(|m| {
                                                        if m.pending {
                                                            if crate::lang::english() {
                                                                format!(
                                                                    "{} (pending membership)",
                                                                    m.name
                                                                )
                                                            } else {
                                                                format!("{}（待加入）", m.name)
                                                            }
                                                        } else {
                                                            m.name.clone()
                                                        }
                                                    })
                                                    .unwrap_or_default()
                                            })
                                            .flex_1(),
                                        )
                                        .child(ui::action(
                                            "邀请此成员",
                                            move || {
                                                let s = state.get();
                                                !s.chat.can_choose()
                                                    || s.directory
                                                        .chat_members
                                                        .get(at.index())
                                                        .is_none_or(|m| {
                                                            m.pending || m.id == s.chat.member_id
                                                        })
                                            },
                                            move || {
                                                let s = state.get_untracked();
                                                if let Some(member) =
                                                    s.directory.chat_members.get(at.index()).filter(
                                                        |m| !m.pending && m.id != s.chat.member_id,
                                                    )
                                                {
                                                    send_action(
                                                        state,
                                                        &invite,
                                                        Action::Invite(member.id.clone()),
                                                    );
                                                }
                                            },
                                        ))
                                },
                            )
                            .estimated_item_size(px(54.0))
                            .h(px(130.0)),
                        )
                        .child(ui::section_label("收到的邀请"))
                        .child(when(
                            move || state.get().chat.invitations.is_empty(),
                            || text(crate::lang::known_label("暂无会话邀请。")),
                        ))
                        .child(
                            virtual_list(
                                move || state.get().chat.invitations.len(),
                                move |at| {
                                    view()
                                        .gap_2()
                                        .child(text(move || {
                                            state
                                                .get()
                                                .chat
                                                .invitations
                                                .get(at.index())
                                                .map(|i| format!("{} · {}", i.name, i.sender))
                                                .unwrap_or_default()
                                        }))
                                        .child(ui::action(
                                            "查看邀请详情",
                                            move || !state.get().chat.can_choose(),
                                            move || {
                                                state.update(|s| {
                                                    if s.chat.can_choose() {
                                                        s.chat.selected_invitation = s
                                                            .chat
                                                            .invitations
                                                            .get(at.index())
                                                            .cloned();
                                                    }
                                                });
                                            },
                                        ))
                                },
                            )
                            .estimated_item_size(px(85.0))
                            .h(px(180.0)),
                        )
                        .child(when(
                            move || state.get().chat.selected_invitation.is_some(),
                            move || {
                                let accept = accept.clone();
                                let reject = reject.clone();
                                view()
                                    .gap_2()
                                    .child(text(move || {
                                        state
                                            .get()
                                            .chat
                                            .selected_invitation
                                            .as_ref()
                                            .map(|i| {
                                                format!(
                                                    "确认这次邀请：{} · {} · {}",
                                                    i.name, i.sender, i.id
                                                )
                                            })
                                            .unwrap_or_default()
                                    }))
                                    .child(
                                        view()
                                            .flex_row()
                                            .gap_2()
                                            .child(ui::action(
                                                "接受已选邀请",
                                                move || !state.get().chat.can_choose(),
                                                move || {
                                                    if let Some(i) = state
                                                        .get_untracked()
                                                        .chat
                                                        .selected_invitation
                                                    {
                                                        send_action(
                                                            state,
                                                            &accept,
                                                            Action::Accept(i.id),
                                                        );
                                                    }
                                                },
                                            ))
                                            .child(ui::action(
                                                "拒绝已选邀请",
                                                move || !state.get().chat.can_choose(),
                                                move || {
                                                    if let Some(i) = state
                                                        .get_untracked()
                                                        .chat
                                                        .selected_invitation
                                                    {
                                                        send_action(
                                                            state,
                                                            &reject,
                                                            Action::Reject(i.id),
                                                        );
                                                    }
                                                },
                                            )),
                                    )
                            },
                        ))
                },
            ))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[component]
        fn StopToolsFixture() -> impl IntoElement {
            let mut fixture = IdentityViewState::new(true);
            fixture.phase = Phase::Ready;
            fixture.signed_in = true;
            fixture.directory.can_chat = true;
            fixture.chat.phase = ChatPhase::Connected;
            fixture.chat.generation = 7;
            let state = signal(fixture);
            let stopped_before_generation_change = signal(false);
            let (commands, receiver) = async_channel::unbounded();
            let _receiver = stored(receiver);
            view()
                .child(panel(state, commands, move || {
                    stopped_before_generation_change
                        .set(state.get_untracked().chat.generation == 7);
                }))
                .child(text(move || {
                    format!(
                        "local-stop-first:{} generation:{}",
                        stopped_before_generation_change.get(),
                        state.get().chat.generation
                    )
                }))
        }
        #[test]
        fn stop_button_invalidates_tools_before_advancing_generation() -> Result<(), String> {
            use nsh_engine::Root;
            let mut app =
                nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<StopToolsFixture>()))
                    .unwrap();
            app.wait_for("断开会话")?;
            app.press("断开会话")?;
            app.wait_for("text:local-stop-first:true generation:8")?;
            Ok(())
        }

        #[test]
        fn same_body_is_not_an_ack_key() {
            let mut state = listening();
            let peer = MemberChoice {
                id: "user:peer".into(),
                name: "Peer".into(),
                pending: false,
            };
            state.select_peer(peer);
            state.apply(state.generation, Update::Negotiating(String::new()));
            let direct = Direct::new("db", "user:fixture", "user:peer", "one").unwrap();
            state.apply(
                state.generation,
                Update::Bound(direct.clone(), vec![], LeaseObserver::test_only(true)),
            );
            state.apply(
                state.generation,
                Update::Open(LeaseObserver::test_only(true)),
            );
            for seq in 1..=2 {
                state.draft = "same".into();
                let Some(Action::Send(op, mut row)) = state.prepare_send(None) else {
                    panic!()
                };
                assert_eq!(row.id, direct.message_id(true, seq));
                row.delivery = Delivery::Sent;
                state.apply(
                    state.generation,
                    Update::Queued(op, row, LeaseObserver::test_only(true)),
                );
            }
            assert_eq!(state.messages.len(), 2);
            assert_ne!(state.messages[0].id, state.messages[1].id);
            assert!(
                state
                    .messages
                    .iter()
                    .all(|row| row.delivery == Delivery::Sent)
            );
            state.invalidate();
            assert!(state.conversation_id().is_none() && state.messages.is_empty());
        }
        fn sent(text: &str) -> Message {
            Message {
                id: crate::collaboration::MessageId::local(),
                mine: true,
                text: text.into(),
                delivery: Delivery::Sent,
                at: std::time::SystemTime::now(),
            }
        }
        fn listening() -> ViewState {
            let mut state = ViewState::default();
            let generation = state.enable().unwrap();
            state.apply(generation, Update::Listening("user:fixture".into()));
            state
        }
        #[test]
        fn enterprise_chat_never_calls_authentication_or_offer_connected() {
            let mut state = listening();
            assert_eq!(state.phase, ChatPhase::Listening);
            state.apply(
                state.generation,
                Update::Open(LeaseObserver::test_only(true)),
            );
            assert_eq!(state.phase, ChatPhase::Listening);
            state.apply(state.generation, Update::Negotiating("等待应答".into()));
            assert_eq!(state.phase, ChatPhase::Negotiating);
            state.apply(
                state.generation,
                Update::Open(LeaseObserver::test_only(true)),
            );
            assert_eq!(state.phase, ChatPhase::Connected);
        }
        #[test]
        fn enterprise_chat_stop_invalidates_old_generation_and_clears_private_text() {
            let mut state = listening();
            let old = state.generation;
            state.draft = "未发送".into();
            first_screen::received(&mut state.messages, "旧会话".into());
            let next = state.stop();
            assert!(state.draft.is_empty());
            assert!(state.messages.is_empty());
            state.apply(old, Update::Open(LeaseObserver::test_only(true)));
            state.apply(
                old,
                Update::Inbox(vec![Invitation {
                    id: "old".into(),
                    sender: "user:a".into(),
                    name: "旧邀请".into(),
                }]),
            );
            assert_eq!(state.phase, ChatPhase::Stopping);
            assert!(state.invitations.is_empty());
            state.apply(next, Update::Stopped("未确认".into(), false));
            assert_eq!(state.phase, ChatPhase::CloseFailed);
            assert_eq!(state.enable(), None);
        }
        #[test]
        fn accept_timeout_keeps_the_invitation_and_releases_the_peer() {
            assert_eq!(
                accept_preflight::<()>(Err(IdentityError::Network)),
                Ok(None)
            );
            assert_eq!(
                accept_preflight::<()>(Err(IdentityError::Http(504))),
                Ok(None)
            );
            assert!(accept_preflight::<()>(Err(IdentityError::Forbidden)).is_err());
            assert_eq!(accept_preflight(Ok(42)), Ok(Some(42)));
            let mut state = listening();
            let invite = Invitation {
                id: "one".into(),
                sender: "user:a".into(),
                name: "A".into(),
            };
            state.apply(state.generation, Update::Inbox(vec![invite.clone()]));
            state.selected_invitation = Some(invite.clone());
            state.select_peer(MemberChoice {
                id: invite.sender.clone(),
                name: invite.name.clone(),
                pending: false,
            });
            state.busy = true;
            state.apply(
                state.generation.wrapping_add(1),
                Update::AcceptRetry("工作区或连接校验超时或网络不可用"),
            );
            assert!(state.busy);
            state.apply(
                state.generation,
                Update::AcceptRetry("工作区或连接校验超时或网络不可用"),
            );
            assert!(state.can_choose() && state.peer.is_none());
            assert!(state.status.contains("尚未提交"));
            assert_eq!(state.invitations, vec![invite.clone()]);
            assert_eq!(state.selected_invitation, Some(invite));
            state.apply(state.generation, Update::Inbox(vec![]));
            assert!(state.selected_invitation.is_none() && state.invitations.is_empty());
        }
        #[test]
        fn enterprise_chat_invitation_refresh_never_substitutes_confirmed_target() {
            let mut state = listening();
            let first = Invitation {
                id: "first".into(),
                sender: "user:a".into(),
                name: "A".into(),
            };
            let second = Invitation {
                id: "second".into(),
                sender: "user:b".into(),
                name: "B".into(),
            };
            state.selected_invitation = Some(first.clone());
            state.apply(
                state.generation,
                Update::Inbox(vec![second.clone(), first.clone()]),
            );
            assert_eq!(state.selected_invitation, Some(first));
            state.apply(state.generation, Update::Inbox(vec![second]));
            assert!(state.selected_invitation.is_none());
        }
        #[tokio::test]
        async fn enterprise_chat_drop_receiver_releases_close_callback_backpressure() {
            let (sender, receiver) = tokio::sync::mpsc::channel::<PeerEvent>(1);
            sender.send(PeerEvent::Open).await.unwrap();
            let callback = tokio::spawn(async move { sender.send(PeerEvent::Closed).await });
            tokio::task::yield_now().await;
            assert!(!callback.is_finished());
            drop(receiver);
            assert!(
                tokio::time::timeout(Duration::from_secs(1), callback)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_err()
            );
        }
        #[test]
        fn enterprise_chat_send_ack_does_not_clear_newer_draft_or_operation() {
            let mut state = listening();
            state.apply(state.generation, Update::Negotiating("协商".into()));
            state.apply(
                state.generation,
                Update::Open(LeaseObserver::test_only(true)),
            );
            state.operation = 2;
            state.busy = true;
            state.draft = "新草稿".into();
            state.apply(
                state.generation,
                Update::Queued(1, sent("旧消息"), LeaseObserver::test_only(true)),
            );
            assert!(state.busy);
            assert!(state.messages.is_empty());
            state.apply(
                state.generation,
                Update::Queued(2, sent("已发送"), LeaseObserver::test_only(true)),
            );
            assert!(!state.busy);
            assert_eq!(state.draft, "新草稿");
            assert_eq!(state.messages.len(), 1);
            assert_eq!(state.messages[0].text, "已发送");
            assert_eq!(state.messages[0].delivery, Delivery::Sent);
        }
        #[test]
        fn enterprise_chat_identity_epoch_and_expiry_reject_late_open() {
            let mut state = IdentityViewState::new(true);
            let id = state.begin_login();
            state.apply(id, Event::Ready(DirectoryView::default(), "已验证".into()));
            state.chat = listening();
            state
                .chat
                .apply(state.chat.generation, Update::Negotiating("协商".into()));
            let generation = state.chat.generation;
            state.clear(state.next_epoch(), "已退出".into());
            state.apply(
                id,
                Event::Chat(generation, Update::Open(LeaseObserver::test_only(true))),
            );
            assert!(!state.signed_in);
            assert_eq!(state.chat.phase, ChatPhase::Off);
            assert!(state.chat.member_id.is_empty());
        }
        #[test]
        fn enterprise_chat_revoked_observer_rejects_queued_open_text_and_send_ack() {
            for event in [
                Update::Open(LeaseObserver::test_only(false)),
                Update::Text("不应显示".into(), LeaseObserver::test_only(false)),
                Update::Queued(1, sent("不应显示"), LeaseObserver::test_only(false)),
            ] {
                let mut state = listening();
                state.apply(state.generation, Update::Negotiating("协商".into()));
                state.apply(
                    state.generation,
                    Update::Open(LeaseObserver::test_only(true)),
                );
                first_screen::received(&mut state.messages, "旧消息".into());
                state.draft = "旧草稿".into();
                state.operation = 1;
                state.apply(state.generation, event);
                assert_eq!(state.phase, ChatPhase::Stopping);
                assert!(state.messages.is_empty());
                assert!(state.draft.is_empty());
            }
        }
        #[tokio::test]
        async fn enterprise_chat_remote_end_warning_does_not_lock_confirmed_local_close() {
            let (commands, _requests) = async_channel::bounded(1);
            let (stop, stopped) = oneshot::channel();
            let task = tokio::spawn(async move {
                let _ = stopped.await;
                Ok(Some("远端邀请已过期".into()))
            });
            let mut slot = Slot {
                worker: Some(Worker {
                    generation: 1,
                    commands,
                    stop,
                    task,
                }),
                ..Slot::default()
            };
            let result = shutdown(&mut slot).await;
            assert_eq!(result, Ok(Some("远端邀请已过期".into())));
            assert!(close_message("切换已完成".into(), result).contains("本地通道已关闭"));
            assert!(slot.close_error.is_none());
            assert_eq!(shutdown(&mut slot).await, Ok(None));
        }
        #[test]
        fn enterprise_chat_owner_directory_does_not_enable_record_identity() {
            let workspace = Workspace {
                slug: "fixture".into(),
                name: "夹具".into(),
                db_name: "ws_fixture".into(),
                role: WorkspaceRole::Admin,
                pending: false,
                last_selected_at: None,
            };
            let mut view = DirectoryView::default();
            view.select(
                &workspace,
                vec![Member {
                    id: "user:fixture".into(),
                    display_name: None,
                    email: "fixture@invalid.local".into(),
                    is_admin: true,
                    pending: false,
                }],
                false,
            );
            assert!(!view.can_chat);
            assert_eq!(view.chat_members.len(), 1);
            // 管理员工作区只有在后台持有降级所得的 participant RECORD 会话时才启用聊天。
            let mut downgraded = DirectoryView::default();
            downgraded.select(&workspace, vec![], true);
            assert!(downgraded.can_chat);
        }
        #[tokio::test]
        async fn enterprise_chat_shutdown_awaits_cleanup_and_latches_uncertain_close() {
            use std::sync::atomic::{AtomicBool, Ordering};
            let cleaned = Arc::new(AtomicBool::new(false));
            let observed = cleaned.clone();
            let (commands, _requests) = async_channel::bounded(1);
            let (stop, stopped) = oneshot::channel();
            let task = tokio::spawn(async move {
                let _ = stopped.await;
                tokio::task::yield_now().await;
                observed.store(true, Ordering::SeqCst);
                Err("仅测试的关闭未确认".into())
            });
            let mut slot = Slot {
                worker: Some(Worker {
                    generation: 1,
                    commands,
                    stop,
                    task,
                }),
                ..Slot::default()
            };
            assert!(shutdown(&mut slot).await.is_err());
            assert!(cleaned.load(Ordering::SeqCst));
            assert!(slot.worker.is_none());
            assert!(shutdown(&mut slot).await.is_err());
            assert!(
                close_message("已退出".into(), Err("关闭未确认".into()))
                    .contains("请退出应用确认断开")
            );
        }
    }
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(crate) fn group_control_preview_fixture() -> impl IntoElement {
    enterprise_chat::group_preview_fixture()
}
