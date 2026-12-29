use nsh_core::{element::ImageSrc,prelude::*};

pub const INK:u32=0x202127;
pub const SURFACE:u32=0xf5f6f8;
pub const MUTED:u32=0x92959d;
pub type AssetResolver=fn(&str)->Option<String>;

pub fn check()->impl IntoElement {
    image(ImageSrc::svg_markup(r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#202127" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>"##)).w(px(15.)).h(px(15.))
}

pub fn avatar(name:String,picture:Option<String>,resolve:AssetResolver)->impl IntoElement {
    let image_source=picture.and_then(|key|resolve(&key));
    let has=image_source.is_some();
    view().w(px(24.)).h(px(24.)).rounded(px(8.)).bg(rgb(0xfff6d3))
        .items_center().justify_center()
        .child(when(move || has,move || image(image_source.clone().unwrap_or_default()).w(px(24.)).h(px(24.)).rounded(px(8.))))
        .child(when(move || !has,move || text(name.chars().take(1).collect::<String>()).text_color(rgb(INK)).text_size(px(12.))))
}
