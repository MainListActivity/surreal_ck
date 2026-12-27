//! 协同界面的线框图标，随控件着色；不是示例内容。
use nsh_core::{element::ImageSrc, prelude::*};

#[derive(Clone, Copy, Debug)]
pub enum Icon {
    Chat,
    Video,
    People,
    Search,
    Link,
    Warning,
}

impl Icon {
    pub fn markup(self, stroke: &str) -> String {
        let body = match self {
            Icon::Chat => {
                return include_str!("../../preview/assets/message-circle-more.svg")
                    .replace("#484c55", stroke);
            }
            Icon::Video => {
                return include_str!("../../preview/assets/video.svg").replace("#484c55", stroke);
            }
            Icon::People => {
                return include_str!("../../preview/assets/users.svg").replace("#484c55", stroke);
            }
            Icon::Search => {
                return include_str!("../../preview/assets/search.svg").replace("#484c55", stroke);
            }
            Icon::Link => {
                r#"<path d="M10.5 13.5a3.6 3.6 0 0 0 5.2.3l2.6-2.6a3.6 3.6 0 0 0-5.1-5.1l-1.2 1.2"/><path d="M13.5 10.5a3.6 3.6 0 0 0-5.2-.3l-2.6 2.6a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2"/>"#
            }
            Icon::Warning => {
                r#"<path d="M12 5.2 20.2 19H3.8L12 5.2Z"/><path d="M12 10v4.2M12 16.6h.1"/>"#
            }
        };
        format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="{stroke}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">{body}</svg>"##
        )
    }

    pub fn src(self, stroke: &str) -> ImageSrc {
        ImageSrc::svg_markup(&self.markup(stroke))
    }

    pub fn view(self, stroke: &'static str, size: f32) -> impl IntoElement {
        image(self.src(stroke)).w(px(size)).h(px(size))
    }
}

/// 深色线条：用于金色底或浅色卡片上的图标。
pub const INK: &str = "#161513";
/// 中性灰线条：未选中的导航与说明图标，在明暗背景上都可辨认。
pub const MUTED: &str = "#8F8A82";
/// 警示金线条：在浅色 accent 与深色 accent 底上都清晰。
pub const WARN: &str = "#B8860B";
