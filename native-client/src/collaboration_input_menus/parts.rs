// Check geometry from @lucide/svelte 1.17.0, matching the locked design package.
// ISC License — Copyright (c) 2026 Lucide Icons and Contributors
// Permission to use, copy, modify, and/or distribute this software for any
// purpose with or without fee is hereby granted, provided that the above
// copyright notice and this permission notice appear in all copies.
// THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
// WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
// MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
// ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
// WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
// ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
// OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
//
// MIT License (the Check icon is derived from Feather)
// Copyright (c) 2013-present Cole Bemis
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

use nsh_core::{element::ImageSrc, prelude::*};

pub const INK: u32 = 0x202127;
pub const SURFACE: u32 = 0xf5f6f8;
pub const MUTED: u32 = 0x92959d;
pub type AssetResolver = fn(&str) -> Option<String>;

pub fn check() -> impl IntoElement {
    image(ImageSrc::svg_markup(r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#202127" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>"##)).w(px(15.)).h(px(15.))
}

pub fn avatar(name: String, picture: Option<String>, resolve: AssetResolver) -> impl IntoElement {
    let image_source = picture.and_then(|key| resolve(&key));
    let has = image_source.is_some();
    view()
        .w(px(24.))
        .h(px(24.))
        .rounded(px(8.))
        .bg(rgb(0xfff6d3))
        .items_center()
        .justify_center()
        .child(when(
            move || has,
            move || {
                image(image_source.clone().unwrap_or_default())
                    .w(px(24.))
                    .h(px(24.))
                    .rounded(px(8.))
            },
        ))
        .child(when(
            move || !has,
            move || {
                text(name.chars().take(1).collect::<String>())
                    .text_color(rgb(INK))
                    .text_size(px(12.))
            },
        ))
}
