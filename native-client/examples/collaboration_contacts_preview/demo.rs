use crate::collaboration_contacts::model::*;

const NAMES: [&str; 9] = [
    "林小满",
    "陈宇",
    "许知夏",
    "陆远",
    "苏晴",
    "周子航",
    "方圆",
    "沈言",
    "顾念",
];
const JOBS: [&str; 9] = [
    "视觉设计师",
    "产品经理",
    "交互设计师",
    "设计负责人",
    "品牌设计师",
    "前端工程师",
    "用户研究员",
    "研发工程师",
    "运营经理",
];

pub fn data() -> ScreenData {
    let contacts: Vec<_> = NAMES
        .iter()
        .enumerate()
        .map(|(i, name)| Contact {
            id: MemberId::Example(i as u32),
            name: (*name).to_owned(),
            job: Some(JOBS[i].to_owned()),
            email: None,
            pending: false,
            picture: Some(format!("person{i}")),
        })
        .collect();
    ScreenData {
        scope: Scope {
            account_id: MemberId::Example(3),
            workspace_id: "local-design-example-only".into(),
            generation: 1,
            provenance: Provenance::Example,
        },
        account: contacts[3].clone(),
        phase: ReadPhase::Ready,
        has_snapshot: true,
        contacts,
        query: String::new(),
        unread_total: Some(6),
        account_online: Some(true),
        notice: None,
        workspace_label: None,
        empty_detail: None,
    }
}

/// One in-memory synthetic instance; no network or real contact/member action.
pub fn handle(data: &mut ScreenData, intent: ScopedIntent) {
    if intent.scope != data.scope
        || data.scope.provenance != Provenance::Example
        || !data.valid_for(&intent.scope)
    {
        return;
    }
    match intent.action {
        Intent::Search(text) => data.query = text,
        Intent::ReadAgain => data.notice = Some("示例仅为本地数据，未发起真实读取。".into()),
        Intent::OpenProfile(id) => {
            if let Some(person) = data.contacts.iter().find(|p| p.id == id) {
                data.notice = Some(format!(
                    "示例成员：{}。成员资料弹窗将在独立界面接入。",
                    person.name
                ));
            }
        }
        Intent::OpenAccount => {
            data.notice = Some("此入口仅为示例资料，不连接真实账号。".into());
        }
        Intent::Navigate(Destination::Contacts) => {
            data.query.clear();
            data.notice = None;
        }
        Intent::Navigate(_) => data.notice = Some("此入口仅用于设计预览，未连接正式界面。".into()),
        Intent::DismissNotice => data.notice = None,
    }
}

fn data_uri(bytes: &[u8]) -> String {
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
    encoded
}

/// Closed mapping of the nine committed synthetic design identities.
pub fn asset(key: &str) -> Option<String> {
    let bytes: &[u8] = match key {
        "person0" => include_bytes!("../../../web/src/collaboration/assets/person0.webp"),
        "person1" => include_bytes!("../../../web/src/collaboration/assets/person1.webp"),
        "person2" => include_bytes!("../../../web/src/collaboration/assets/person2.webp"),
        "person3" => include_bytes!("../../../web/src/collaboration/assets/person3.webp"),
        "person4" => include_bytes!("../../../web/src/collaboration/assets/person4.webp"),
        "person5" => include_bytes!("../../../web/src/collaboration/assets/person5.webp"),
        "person6" => include_bytes!("../../../web/src/collaboration/assets/person6.webp"),
        "person7" => include_bytes!("../../../web/src/collaboration/assets/person7.webp"),
        "person8" => include_bytes!("../../../web/src/collaboration/assets/person8.webp"),
        _ => return None,
    };
    Some(data_uri(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn example_identity_and_search_are_isolated() {
        let mut example = data();
        let scope = example.scope.clone();
        example.contacts[1].name = example.contacts[0].name.clone();
        handle(
            &mut example,
            ScopedIntent {
                scope: scope.clone(),
                action: Intent::Search(" 林小满 ".into()),
            },
        );
        let selected = example.visible();
        assert_eq!(selected.len(), 2);
        assert_ne!(selected[0].id, selected[1].id);
        handle(
            &mut example,
            ScopedIntent {
                scope: scope.clone(),
                action: Intent::OpenProfile(MemberId::Example(1)),
            },
        );
        assert!(example.notice.as_ref().unwrap().starts_with("示例成员"));
        let snapshot = example.clone();
        let mut stale = scope.clone();
        stale.generation += 1;
        handle(
            &mut example,
            ScopedIntent {
                scope: stale,
                action: Intent::Search("wrong".into()),
            },
        );
        assert_eq!(example, snapshot);
        let mut live = scope;
        live.provenance = Provenance::Live;
        handle(
            &mut example,
            ScopedIntent {
                scope: live.clone(),
                action: Intent::Search("wrong".into()),
            },
        );
        assert_eq!(example, snapshot);
        assert!(!example.valid_for(&live));
        assert!(asset("person8").is_some());
        assert!(asset("outside_whitelist").is_none());
    }

    #[test]
    fn failure_is_not_empty_and_old_snapshot_is_distinct() {
        let mut example = data();
        example.phase = ReadPhase::Failed;
        example.has_snapshot = false;
        assert!(example.visible().is_empty());
        assert_eq!(example.empty_label(), "未能读取通讯录，请重试。");
        assert!(example.can_retry());
        example.has_snapshot = true;
        assert!(example.has_old_data());
        assert_eq!(example.visible().len(), 9);
        example.phase = ReadPhase::Ready;
        example.contacts.clear();
        assert_eq!(example.empty_label(), "暂无成员");
        assert!(!example.has_old_data());
        assert!(!example.can_retry());
    }
}
