//! 原生会议的独立视图契约；不持有信令、身份或媒体句柄。
#![allow(dead_code)]

#[cfg(test)]
mod mock;
mod formal;
#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
mod fixture;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub use fixture::formal_fixture;
mod model;
mod page;
#[cfg(all(
    feature = "experimental-enterprise-meeting",
    any(target_os = "linux", target_os = "macos", target_os = "windows")
))]
mod prejoin;
pub use formal::{EntryContext, MeetingUiScope, PrejoinRequest};
pub(crate) use formal::{page_padding, page_width, rail as formal_rail, ready_shell, web_only_entry};
pub use model::*;
#[allow(unused_imports)]
pub use page::{
    VideoSlot, meeting_page_in_shell, mini_bar, placeholder_video, privacy_controls,
};

#[cfg(test)]
pub use page::meeting_page;
#[cfg(test)]
mod tests;
