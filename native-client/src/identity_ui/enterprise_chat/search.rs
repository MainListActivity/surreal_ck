//! Resolve the local member through the current workspace, never from UI input.
use super::*;
pub(crate) use history::search::{Cursor, Page};
pub(crate) enum Target {
    Peer(String),
    Group(Vec<String>),
}
pub(crate) struct Query {
    pub target: Target,
    pub text: String,
    pub before: Option<Cursor>,
    pub limit: usize,
}
pub(crate) type Reply = oneshot::Sender<Result<Page, String>>;

pub(super) fn start(
    directory: Option<&Directory>,
    query: Query,
    reply: Reply,
) -> Option<JoinHandle<()>> {
    let Some((session, slug, members)) = directory.and_then(|d| {
        d.session.ensure_current().ok()?;
        Some((
            d.collaboration.clone()?,
            d.view.selected_slug.clone()?,
            d.view.chat_members.clone(),
        ))
    }) else {
        let _ = reply.send(Err("暂未开通".into()));
        return None;
    };
    Some(tokio::spawn(async move {
        let result = run(session, slug, members, query).await;
        let _ = reply.send(result);
    }))
}
async fn run(
    session: Arc<Session>,
    slug: String,
    members: Vec<MemberChoice>,
    query: Query,
) -> Result<Page, String> {
    if query.text.trim().is_empty() || query.text.len() > 8192 || !(1..=100).contains(&query.limit)
    {
        return Err("请检查搜索词和每页条数".into());
    }
    let mut conn = connection(session.clone(), &slug).await?;
    let local = conn.member_id().to_owned();
    let (direct, group) = match query.target {
        Target::Peer(id) => {
            if !members.iter().any(|m| !m.pending && m.id == id) {
                return Err("成员不可用".into());
            }
            conn.revalidate_peer(&id).await.map_err(|_| "成员不可用")?;
            // Invitation is excluded from conversation identity. Lookup never creates messages.
            (
                Direct::new(conn.database(), &local, &id, "lookup").ok_or("会话不可用")?,
                None,
            )
        }
        Target::Group(ids) => {
            let ids = parallel::roster(ids, &local, &local, &members)?;
            for id in ids.iter().filter(|id| **id != local) {
                conn.revalidate_peer(id).await.map_err(|_| "群成员不可用")?;
            }
            (Direct::group(conn.database(), &local, &ids), Some(ids))
        }
    };
    let root = crate::startup::private_data_dir().ok_or("本机聊天记录目录不可用")?;
    let page = Archive::new(&root, session.subject(), direct)
        .search(group, query.text, query.before, query.limit)
        .await
        .map_err(|_| "无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。")?;
    conn.ensure_current().map_err(|_| "登录已过期")?;
    Ok(page)
}
