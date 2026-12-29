//! Presentation contract for one scoped assistant dialog. No AI client or transport.
use crate::collaboration_message::model::{Provenance, ScreenScope};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Prompt {
    Recap,
    Tasks,
    Reply,
}
impl Prompt {
    pub fn label(self) -> &'static str {
        match self {
            Self::Recap => "回顾最近的消息",
            Self::Tasks => "提取评审待办",
            Self::Reply => "帮我起草回复",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    Example(String),
    Provided(String),
}
impl Answer {
    pub fn text_for(&self, provenance: Provenance) -> Option<&str> {
        match (self, provenance) {
            (Self::Example(text), Provenance::Example)
            | (Self::Provided(text), Provenance::Live) => Some(text),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DialogData {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub can_request: bool,
    pub can_insert: bool,
    pub answer: Option<Answer>,
}
impl DialogData {
    pub fn valid_for(&self, scope: &ScreenScope, conversation: &str) -> bool {
        self.scope == *scope && self.conversation_id == conversation
    }
    pub fn current_answer(&self) -> Option<&str> {
        self.answer.as_ref()?.text_for(self.scope.provenance)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    Choose(Prompt),
    InsertIntoDraft,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub action: Intent,
}
