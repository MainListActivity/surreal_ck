use crate::collaboration_files::model::*;

fn example_ref(message: u32, attachment: u32) -> FileRef {
    FileRef {
        conversation_id: Id::Example(0),
        message_id: Id::Example(message),
        attachment_id: Id::Example(attachment),
    }
}

pub fn data() -> ScreenData {
    let design = |id, name: &str, size: &str, kind| FileEntry {
        id,
        conversation_name: Some("产品设计组".into()),
        file_name: name.into(),
        size_label: Some(size.into()),
        kind,
        availability: Availability::Available,
        can_preview: true,
        can_download: true,
    };
    ScreenData {
        scope: Scope {
            account_id: Id::Example(3),
            workspace_id: "local-design-example-only".into(),
            generation: 1,
            provenance: Provenance::Example,
        },
        account: Account {
            id: Id::Example(3),
            name: "陆远".into(),
            picture: Some("person3".into()),
        },
        phase: ReadPhase::Ready,
        has_snapshot: true,
        entries: vec![
            design(
                example_ref(0, 0),
                "吉吉协作主视觉.webp",
                "940 × 529",
                FileKind::Image,
            ),
            design(
                example_ref(2, 1),
                "吉吉协作 · 视觉设计方案.pdf",
                "196 KB",
                FileKind::Pdf,
            ),
        ],
        query: String::new(),
        unread_total: Some(6),
        account_online: Some(true),
        notice: None,
        current_transfer: None,
    }
}

/// In-memory example only: no actual file content, read, save, chooser, or network.
pub fn handle(data: &mut ScreenData, intent: ScopedIntent) {
    if intent.scope != data.scope
        || data.scope.provenance != Provenance::Example
        || !data.valid_for(&intent.scope)
    {
        return;
    }
    match intent.action {
        Intent::Search(text) => data.query = text,
        Intent::ReadAgain => data.notice = Some("仅为本地示例，未发起真实读取。".into()),
        Intent::Preview(id) => {
            if data.can_open(&id, false) {
                data.notice = Some("仅为示例 · 未读取文件，文件详情弹窗尚未接入。".into());
            }
        }
        Intent::Download(id) => {
            if data.can_open(&id, true) {
                data.notice = Some("仅为示例 · 未下载、未保存任何文件。".into());
            }
        }
        Intent::OpenProfile(id) => {
            if id == data.account.id {
                data.notice = Some("仅为示例 · 未连接真实成员资料。".into());
            }
        }
        Intent::OpenAccount => {
            data.notice = Some("仅为示例 · 未打开真实账号。".into());
        }
        Intent::Navigate(Destination::Files) => {
            data.query.clear();
            data.notice = None;
        }
        Intent::Navigate(_) => data.notice = Some("此入口仅用于设计预览，未连接正式界面。".into()),
        Intent::DismissNotice => data.notice = None,
    }
}

/// The only asset is the committed local synthetic navigation avatar.
pub fn asset(key: &str) -> Option<String> {
    if key != "person3" {
        return None;
    }
    let bytes = include_bytes!("../../../web/src/collaboration/assets/person3.webp");
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::from("data:image/webp;base64,");
    for chunk in bytes.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or_default() as usize;
        let c = chunk.get(2).copied().unwrap_or_default() as usize;
        encoded.push(ALPHABET[a >> 2] as char);
        encoded.push(ALPHABET[((a & 3) << 4) | (b >> 4)] as char);
        encoded.push(if chunk.len() > 1 {
            ALPHABET[((b & 15) << 2) | (c >> 6)] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            ALPHABET[c & 63] as char
        } else {
            '='
        });
    }
    Some(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn example_search_stable_reference_and_no_real_success() {
        let mut sample = data();
        let scope = sample.scope.clone();
        sample.entries[1].file_name = sample.entries[0].file_name.clone();
        let wrap = |action| ScopedIntent {
            scope: scope.clone(),
            action,
        };
        handle(&mut sample, wrap(Intent::Search(" WEBP ".into())));
        let visible = sample.visible();
        assert_eq!(visible.len(), 2);
        assert_ne!(visible[0].id, visible[1].id);
        handle(&mut sample, wrap(Intent::Preview(visible[1].id.clone())));
        assert!(sample.notice.as_ref().unwrap().contains("未读取文件"));
        handle(&mut sample, wrap(Intent::Download(visible[0].id.clone())));
        assert!(sample.notice.as_ref().unwrap().contains("未下载、未保存"));
        let before = sample.clone();
        let mut old = scope.clone();
        old.generation += 1;
        handle(
            &mut sample,
            ScopedIntent {
                scope: old,
                action: Intent::Search("wrong".into()),
            },
        );
        assert_eq!(sample, before);
        assert!(asset("person3").is_some());
        assert!(asset("design.pdf").is_none());
        assert!(asset("banner").is_none());
        assert!(asset("outside_whitelist").is_none());
    }

    #[test]
    fn read_failure_and_unknown_file_do_not_replay_or_claim_success() {
        let mut sample = data();
        let target = sample.entries[0].id.clone();
        assert!(sample.can_open(&target, true));
        sample.entries[0].availability = Availability::Unknown;
        assert!(!sample.can_open(&target, false));
        assert!(!sample.can_open(&target, true));
        let before = sample.clone();
        let scope = sample.scope.clone();
        handle(
            &mut sample,
            ScopedIntent {
                scope,
                action: Intent::Download(target),
            },
        );
        assert_eq!(sample, before);
        sample.phase = ReadPhase::Failed;
        sample.has_snapshot = false;
        assert!(sample.visible().is_empty());
        assert_eq!(sample.empty_label(), "未能读取文件列表，请重试。");
        sample.has_snapshot = true;
        assert!(sample.has_old_data());
        assert_eq!(sample.visible().len(), 2);
        assert!(!sample.can_open(&sample.entries[1].id, true));
        sample.phase = ReadPhase::Ready;
        sample.entries.clear();
        assert_eq!(sample.empty_label(), "暂无文件");
    }
}
