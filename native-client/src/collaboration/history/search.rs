//! Literal search of authenticated rows, including messages outside the UI window.
use super::*;
use crate::collaboration::{ConversationId, MessageId};
use std::{collections::BTreeMap, time::SystemTime};

type Position = (SystemTime, MessageId);

#[derive(Clone)]
pub(crate) struct Cursor {
    generation: Vec<u8>,
    query: String,
    position: Position,
}

pub(crate) struct Hit {
    pub sender: String,
    pub row: Message,
}
pub(crate) struct Page {
    pub conversation: ConversationId,
    pub hits: Vec<Hit>,
    pub next: Option<Cursor>,
}

impl Archive {
    pub(crate) async fn search(
        &self,
        members: Option<Vec<String>>,
        text: String,
        before: Option<Cursor>,
        limit: usize,
    ) -> io::Result<Page> {
        let direct = self.direct.clone();
        if !(1..=100).contains(&limit) || text.trim().is_empty() || text.len() > 8192 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let needle = text.trim().to_lowercase();
        let query = key(&[direct.conversation.as_str(), &direct.local, &needle]);
        if before.as_ref().is_some_and(|c| c.query != query) {
            return Err(invalid());
        }
        let end = before.as_ref().map(|c| c.position.clone());
        let (mut found, generation) = self
            .scan(move |rows: &mut BTreeMap<Position, Hit>, mut row| {
                let position = (row.at, row.id.clone());
                let sender = if let Some(ids) = &members {
                    let (sender, body): (String, String) = serde_json::from_str(&row.text)?;
                    if !ids.contains(&sender) || row.mine != (sender == direct.local) {
                        return Err(invalid());
                    }
                    row.text = body;
                    sender
                } else if row.mine {
                    direct.local.clone()
                } else {
                    direct.peer.clone()
                };
                if end.as_ref().is_none_or(|p| &position < p)
                    && row.text.to_lowercase().contains(&needle)
                {
                    rows.insert(position, Hit { sender, row });
                    if rows.len() > limit + 1 {
                        rows.pop_first();
                    }
                }
                Ok(())
            })
            .await?;
        if before.is_some_and(|c| c.generation != generation) {
            return Err(invalid());
        }
        let next = if found.len() > limit {
            found.pop_first();
            Some(Cursor {
                generation,
                query,
                position: found.first_key_value().ok_or_else(invalid)?.0.clone(),
            })
        } else {
            None
        };
        Ok(Page {
            conversation: self.direct.conversation.clone(),
            hits: found.into_values().rev().collect(),
            next,
        })
    }
}
