use crate::collaboration_meeting::model::*;

pub fn data() -> ScreenData {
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
        start_capability: EntryCapability::Available,
        join_capability: EntryCapability::Available,
        draft: String::new(),
        code_editing: false,
        validation: CodeValidation {
            for_draft: String::new(),
            eligibility: CodeEligibility::Invalid,
        },
        unread_total: Some(6),
        account_online: Some(true),
        notice: None,
    }
}

fn sample_validation(draft: &str) -> CodeValidation {
    CodeValidation {
        for_draft: draft.to_owned(),
        eligibility: if draft.len() == 9 && draft.bytes().all(|b| b.is_ascii_digit()) {
            CodeEligibility::Valid
        } else {
            CodeEligibility::Invalid
        },
    }
}

/// Local synthetic interaction only: never creates a room or reads a device.
pub fn handle(data: &mut ScreenData, intent: ScopedIntent) {
    if intent.scope != data.scope
        || data.scope.provenance != Provenance::Example
        || !data.valid_for(&intent.scope)
    {
        return;
    }
    match intent.action {
        Intent::ChangeCode(text) => {
            data.draft = text.chars().take(9).collect();
            data.code_editing = true;
            data.validation = sample_validation(&data.draft);
        }
        Intent::RequestCreatePrejoin => {
            if data.can_start() {
                data.notice = Some("仅为示例 · 未发起会议、未启用麦克风或摄像头。".into());
            }
        }
        Intent::RequestJoinPrejoin { draft } => {
            if data.can_join() && data.draft == draft {
                data.notice = Some("仅为示例 · 未加入任何真实会议，未读取媒体设备。".into());
            }
        }
        Intent::OpenProfile(id) => {
            if id == data.account.id {
                data.notice = Some("仅为示例 · 未连接真实成员资料。".into());
            }
        }
        Intent::Navigate(Destination::Meetings) => {
            data.draft.clear();
            data.code_editing = false;
            data.validation = sample_validation("");
            data.notice = None;
        }
        Intent::Navigate(_) => {
            data.notice = Some("此入口仅用于设计预览，未连接正式界面。".into());
        }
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
    fn example_code_formats_and_entry_actions_stay_local() {
        let mut sample = data();
        let scope = sample.scope.clone();
        let wrap = |action| ScopedIntent {
            scope: scope.clone(),
            action,
        };
        assert!(!sample.can_join());
        handle(&mut sample, wrap(Intent::ChangeCode("123".into())));
        assert_eq!(sample.draft, "123");
        assert!(sample.code_editing);
        assert!(!sample.can_join());
        handle(
            &mut sample,
            wrap(Intent::RequestJoinPrejoin {
                draft: "123".into(),
            }),
        );
        assert!(sample.notice.is_none());
        handle(
            &mut sample,
            wrap(Intent::ChangeCode("１２３４５６７８９".into())),
        );
        assert!(!sample.can_join());
        handle(&mut sample, wrap(Intent::ChangeCode("12345678A".into())));
        assert!(!sample.can_join());
        handle(&mut sample, wrap(Intent::ChangeCode("123456789".into())));
        assert!(sample.can_join());
        handle(
            &mut sample,
            wrap(Intent::RequestJoinPrejoin {
                draft: "999999999".into(),
            }),
        );
        assert!(sample.notice.is_none());
        handle(
            &mut sample,
            wrap(Intent::RequestJoinPrejoin {
                draft: "123456789".into(),
            }),
        );
        assert!(
            sample
                .notice
                .as_ref()
                .unwrap()
                .contains("未加入任何真实会议")
        );
        handle(&mut sample, wrap(Intent::RequestCreatePrejoin));
        assert!(
            sample
                .notice
                .as_ref()
                .unwrap()
                .contains("未启用麦克风或摄像头")
        );
        assert!(asset("person3").is_some());
        assert!(asset("outside_whitelist").is_none());
    }

    #[test]
    fn stale_scope_and_validation_do_not_enable_entry() {
        let mut sample = data();
        let mut stale = sample.scope.clone();
        stale.generation += 1;
        let before = sample.clone();
        handle(
            &mut sample,
            ScopedIntent {
                scope: stale,
                action: Intent::ChangeCode("123456789".into()),
            },
        );
        assert_eq!(sample, before);
        sample.validation = sample_validation("123456789");
        sample.draft = "987654321".into();
        assert!(!sample.can_join());
        sample.validation = sample_validation(&sample.draft);
        assert!(sample.can_join());
        sample.join_capability = EntryCapability::Unknown;
        assert!(!sample.can_join());
        sample.start_capability = EntryCapability::Unavailable;
        assert!(!sample.can_start());
        assert!(sample.capability_label().is_some());
    }
}
