//! Workspace and local member identity come from the active participant session.
use super::*;
pub(crate) use history::files::{Page, Query};
pub(crate) type Reply = oneshot::Sender<Result<Page, String>>;

pub(super) fn start(
    directory: Option<&Directory>,
    query: Query,
    reply: Reply,
) -> Option<JoinHandle<()>> {
    let Some((session, slug)) = directory.and_then(|d| {
        d.session.ensure_current().ok()?;
        Some((d.collaboration.clone()?, d.view.selected_slug.clone()?))
    }) else {
        let _ = reply.send(Err("暂未开通".into()));
        return None;
    };
    Some(tokio::spawn(async move {
        let result = run(session, slug, query).await;
        let _ = reply.send(result);
    }))
}
async fn run(session: Arc<Session>, slug: String, query: Query) -> Result<Page, String> {
    if !(1..=100).contains(&query.limit) || query.text.len() > 4096 {
        return Err("请检查文件名和每页条数".into());
    }
    let (client, db) = configured()?;
    let connection = connection(session.clone(), &slug).await?;
    let members = load_members(&client, &session, &db, &slug)
        .await
        .map_err(|_| "无法核对当前工作区成员")?;
    let peers = members
        .into_iter()
        .filter(|m| !m.pending && m.id != connection.member_id())
        .map(|m| m.id)
        .collect();
    let root = crate::startup::private_data_dir().ok_or("本机记录目录不可用")?;
    let page = history::files::list(
        root,
        session.subject().to_owned(),
        connection.member_id().to_owned(),
        connection.database().to_owned(),
        peers,
        query,
    )
    .await
    .map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => "文件索引不可访问，请检查会话权限或解锁系统密钥库",
        _ => "无法读取文件索引，请重新查询。原文件已保留。",
    })?;
    connection.ensure_current().map_err(|_| "登录已过期")?;
    Ok(page)
}
