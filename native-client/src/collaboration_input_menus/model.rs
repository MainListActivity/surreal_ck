//! Presentation-only, stable scoped input-menu model.
use crate::collaboration_message::model::{Person, ScreenScope};

pub const FACES: [&str; 6] = [
    "(＾▽＾)",
    "( •̀ᴗ•́ )و",
    "( ˘͈ ᵕ ˘͈ )",
    "(=^･ω･^=)",
    "(￣▽￣)ノ",
    "(⊙_⊙)",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Menu {
    Faces,
    Mention,
    SendMode,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MenuData {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub menu: Menu,
    pub members: Vec<Person>,
    pub can_insert: bool,
    pub send_on_enter: Option<bool>,
}
impl MenuData {
    pub fn valid_for(&self, scope: &ScreenScope, conversation: &str) -> bool {
        self.scope == *scope && self.conversation_id == conversation
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    InsertFace(usize),
    InsertMention(String),
    ChooseSendMode(bool),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub action: Intent,
}
