//! Synthetic data only. All handlers are memory-only, with no service clients,
//! network, file picker, storage, media device or AI calls.
use crate::collaboration_message::model::*;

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

fn person(index: usize) -> Person {
    Person {
        id: format!("example-person-{index}"),
        name: NAMES[index].into(),
        picture: Some(format!("person{index}")),
    }
}

fn message(sender: usize, index: usize, body: &str, time: &str) -> Message {
    Message {
        id: MessageId::Example(format!("example-message-{index}")),
        sender: person(sender),
        sequence: None,
        time_label: time.into(),
        time_at: None,
        day_label: "今天".into(),
        body: body.into(),
        attachment: None,
        delivery: Delivery::ExampleHistory,
        reactions: None,
    }
}

fn conversation(
    index: usize,
    title: &str,
    picture: &str,
    group: bool,
    summary: &str,
    time: &str,
    unread: u32,
) -> Conversation {
    Conversation {
        id: format!("example-conversation-{index}"),
        title: title.into(),
        picture: Some(picture.into()),
        kind: if group {
            ConversationKind::Group
        } else {
            ConversationKind::Direct
        },
        members: if group {
            (0..8).map(person).collect()
        } else {
            vec![person(3)]
        },
        member_count: Some(if group { 8 } else { 2 }),
        summary: summary.into(),
        time_label: time.into(),
        time_at: None,
        unread: Some(unread),
        pinned: Some(index < 2),
        muted: Some(matches!(index, 4 | 6)),
        activity_writable: false,
        text_only: false,
        draft_writable: true,
        latest_received: None,
        connection_note: None,
        announcement: None,
        messages: Vec::new(),
        thread_phase: ReadPhase::Ready,
        draft: String::new(),
        can_compose: true,
    }
}

pub fn data(mobile_thread: bool) -> ScreenData {
    let mut conversations = vec![
        conversation(
            0,
            "产品设计组",
            "group0",
            true,
            "陈宇：[文件] 吉吉协作 · 视觉设计方案.pdf",
            "10:28",
            0,
        ),
        conversation(
            1,
            "吉吉全员群",
            "group1",
            true,
            "林小满：下午三点全员会，记得准时参加",
            "10:20",
            3,
        ),
        conversation(
            2,
            "林小满",
            "person0",
            false,
            "好的，等我整理好发你～",
            "10:12",
            2,
        ),
        conversation(
            3,
            "陈宇",
            "person1",
            false,
            "需求文档我更新好了",
            "09:56",
            0,
        ),
        conversation(
            4,
            "研发协作群",
            "group2",
            true,
            "林小满：新版本已经部署到测试环境",
            "09:41",
            0,
        ),
        conversation(
            5,
            "许知夏",
            "person2",
            false,
            "这个配色我也很喜欢",
            "09:25",
            1,
        ),
        conversation(
            6,
            "增长项目组",
            "group3",
            true,
            "林小满：本周的数据报告已同步",
            "昨天",
            0,
        ),
        conversation(
            7,
            "周子航",
            "person5",
            false,
            "明天一起过一下细节吧",
            "昨天",
            0,
        ),
        conversation(8, "苏晴", "person4", false, "收到，谢谢！", "周一", 0),
        conversation(9, "方圆", "person6", false, "调研的时间定下来了", "周一", 0),
    ];
    conversations[0].announcement =
        Some("本周五 15:00 进行新版设计评审，请大家提前准备好设计稿。".into());
    let mut first = message(
        0,
        0,
        "新版的品牌主视觉出炉啦，大家看看感觉怎么样？",
        "10:24",
    );
    first.reactions = Some(3);
    first.attachment = Some(Attachment {
        id: "example-cover".into(),
        name: "吉吉协作主视觉.webp".into(),
        size_label: "940 × 529".into(),
        kind: AttachmentKind::Image,
        picture: Some("banner".into()),
        can_open: true,
    });
    let second = message(3, 1, "好喜欢这只小黑猫！黄色也很有活力。", "10:26");
    let mut third = message(
        1,
        2,
        "整体感觉很棒，我把完整的设计方案也发到群里了。",
        "10:28",
    );
    third.attachment = Some(Attachment {
        id: "example-pdf".into(),
        name: "吉吉协作 · 视觉设计方案.pdf".into(),
        size_label: "196 KB".into(),
        kind: AttachmentKind::Pdf,
        picture: None,
        can_open: true,
    });
    conversations[0].messages = vec![first, second, third];
    for (index, entry) in conversations.iter_mut().enumerate().skip(1) {
        entry
            .messages
            .push(message(0, index + 10, &entry.summary, &entry.time_label));
    }
    ScreenData {
        scope: ScreenScope {
            provenance: Provenance::Example,
            workspace_id: "example-workspace".into(),
            account_id: person(3).id,
            generation: 1,
        },
        account: person(3),
        selected_id: Some(conversations[0].id.clone()),
        conversations,
        list_phase: ReadPhase::Ready,
        parallel_mode: false,
        list_status: None,
        query: String::new(),
        filter: Filter::All,
        mobile_thread,
        expanded_composer: false,
        notice: None,
    }
}

pub fn handle(data: &mut ScreenData, intent: ScopedIntent) {
    // This controller never services a live model or an old mount/identity.
    if data.scope != intent.scope || data.scope.provenance != Provenance::Example {
        return;
    }
    match intent.action {
        Intent::Search(value) => data.query = value,
        Intent::SelectFilter(value) => data.filter = value,
        Intent::OpenConversation(id) => {
            if data.conversations.iter().any(|entry| entry.id == id) {
                data.selected_id = Some(id);
                data.mobile_thread = true;
            }
        }
        Intent::BackToList => data.mobile_thread = false,
        Intent::ChangeDraft { conversation, text } => {
            if let Some(entry) = data
                .conversations
                .iter_mut()
                .find(|item| item.id == conversation)
            {
                entry.draft = text;
            }
        }
        Intent::SubmitDraft { conversation } => {
            let sender = data.account.clone();
            if let Some(entry) = data
                .conversations
                .iter_mut()
                .find(|item| item.id == conversation)
                && !entry.draft.trim().is_empty()
            {
                let body = std::mem::take(&mut entry.draft);
                entry.messages.push(Message {
                    id: MessageId::Example(format!("{}-draft-{}", entry.id, entry.messages.len())),
                    sender,
                    sequence: None,
                    time_label: "本地演示".into(),
                    time_at: None,
                    day_label: "今天".into(),
                    body,
                    attachment: None,
                    delivery: Delivery::ExampleOnly,
                    reactions: None,
                });
                data.notice = Some("仅更新示例画面，未发送或保存到服务器。".into());
            }
        }
        Intent::ToggleComposer => data.expanded_composer = !data.expanded_composer,
        Intent::OpenTool(tool) => {
            let label = match tool {
                Tool::NewConversation => "新建会话",
                Tool::ParallelMode => "在线群聊",
                Tool::SearchHistory => "查找历史记录",
                Tool::Phone | Tool::Video => "会议邀请",
                Tool::Details => "会话详情",
                Tool::Announcement => "群公告",
                Tool::Emoji => "表情",
                Tool::Mention => "提及",
                Tool::Picture | Tool::Attach => "附件",
                Tool::Ask => "问问吉吉",
                Tool::SendMode => "发送方式",
                Tool::Meetings => "会议",
                Tool::Contacts => "通讯录",
                Tool::Files => "文件",
                Tool::Settings => "设置",
                Tool::Profile => "成员资料",
            };
            data.notice = Some(format!("{label} · 独立示例，功能未接入真实服务。"));
        }
        Intent::OpenAttachment { .. } => {
            data.notice = Some("示例附件卡，未下载、读取用户文件或传输文件。".into());
        }
        Intent::RetryMessage { .. } => data.notice = Some("示例不重发真实消息。".into()),
        Intent::ReadThrough { .. } => {}
        Intent::RetryRead(_) => data.notice = Some("示例只在本地运行，未发起读取请求。".into()),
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

/// Exactly the committed synthetic design images; no arbitrary path/URL input.
pub fn asset(key: &str) -> Option<String> {
    let bytes: &[u8] = match key {
        "banner" => include_bytes!("../../../web/src/collaboration/assets/banner.webp"),
        "group0" => include_bytes!("../../../web/src/collaboration/assets/group0.webp"),
        "group1" => include_bytes!("../../../web/src/collaboration/assets/group1.webp"),
        "group2" => include_bytes!("../../../web/src/collaboration/assets/group2.webp"),
        "group3" => include_bytes!("../../../web/src/collaboration/assets/group3.webp"),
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
    fn local_example_submit_and_scope() {
        let mut example = data(true);
        let id = example.selected_id.clone().unwrap();
        let scope = example.scope.clone();
        let wrap = |action| ScopedIntent {
            scope: scope.clone(),
            action,
        };
        handle(
            &mut example,
            wrap(Intent::ChangeDraft {
                conversation: id.clone(),
                text: "示例草稿".into(),
            }),
        );
        handle(
            &mut example,
            wrap(Intent::SubmitDraft {
                conversation: id.clone(),
            }),
        );
        handle(&mut example, wrap(Intent::SubmitDraft { conversation: id }));
        let messages = &example.selected().unwrap().messages;
        assert_eq!(messages.len(), 4);
        assert_eq!(messages.last().unwrap().delivery, Delivery::ExampleOnly);
        assert!(messages.last().unwrap().sequence.is_none());
        assert!(example.selected().unwrap().draft.is_empty());
        let mut live = data(true);
        live.scope.provenance = Provenance::Live;
        let before = live.clone();
        handle(&mut live, wrap(Intent::OpenTool(Tool::Video)));
        assert_eq!(live, before);
        example.scope.generation += 1;
        let stale_before = example.clone();
        handle(&mut example, wrap(Intent::OpenTool(Tool::Video)));
        assert_eq!(example, stale_before);
        assert!(asset("not-a-design-asset").is_none());
    }
}
