//! 独立 NSH 预览，不创建生产会话。TODO: 用企业信令、成员目录和传输回执替换夹具。
use nsh_base::{button, input};
use nsh_core::{element::ImageSrc, prelude::*};
#[native_module("jiji-preview/native")]
fn native(registry: &mut Registry) {
    registry.register::<App>();
}
const GOLD: u32 = 0xffda46ff;
const GRAY: u32 = 0xf5f6f8ff;
const LINE: u32 = 0xeaeaecff;
const MUTED: u32 = 0x888c95ff;
const INK: u32 = 0x202127ff;
const WHITE: u32 = 0xffffffff;
#[path = "../../src/motion.rs"]
mod motion;
use motion::cat;
const PEOPLE: [&str; 9] = [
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
const JOB: [&str; 9] = [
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
const NAMES: [&str; 12] = [
    "产品设计组",
    "吉吉全员群",
    "林小满",
    "陈宇",
    "研发协作群",
    "许知夏",
    "增长项目组",
    "周子航",
    "苏晴",
    "方圆",
    "沈言",
    "顾念",
];
const FACES: [usize; 12] = [9, 10, 0, 1, 11, 2, 12, 5, 4, 6, 7, 8];
const NOTICE: &str = "本周五 15:00 进行新版设计评审，请大家提前准备好设计稿。";
const PDF: &str = "吉吉协作 · 视觉设计方案.pdf";
const PHOTO: &str = "吉吉协作主视觉.webp";
const INITIAL: [&str; 12] = [
    "新版的品牌主视觉出炉啦，大家看看感觉怎么样？",
    "下午三点全员会，记得准时参加",
    "好的，等我整理好发你～",
    "需求文档我更新好了",
    "新版本已经部署到测试环境",
    "这个配色我也很喜欢",
    "本周的数据报告已同步",
    "明天一起过一下细节吧",
    "收到，谢谢！",
    "调研的时间定下来了",
    "",
    "",
];
const TIMES: [&str; 12] = [
    "10:24", "10:20", "10:12", "09:56", "09:41", "09:25", "昨天", "昨天", "周一", "周一", "", "",
];
macro_rules! icon {
    ($name:literal) => {
        include_str!(concat!("../assets/", $name, ".svg"))
    };
}
macro_rules! uri {
    ($name:literal) => {
        include_str!(concat!("../assets/", $name, ".uri")).trim()
    };
}
fn svg(s: &'static str, size: f32) -> impl IntoElement {
    image(ImageSrc::svg_markup(s)).w(px(size)).h(px(size))
}
fn face(i: usize, size: f32) -> impl IntoElement {
    let list = [
        uri!("person0"),
        uri!("person1"),
        uri!("person2"),
        uri!("person3"),
        uri!("person4"),
        uri!("person5"),
        uri!("person6"),
        uri!("person7"),
        uri!("person8"),
        uri!("group0"),
        uri!("group1"),
        uri!("group2"),
        uri!("group3"),
    ];
    view()
        .w(px(size))
        .h(px(size))
        .rounded(px(size * 0.32))
        .overflow_hidden()
        .child(image(list[i]).w(px(size)).h(px(size)))
}
fn label(s: &'static str, size: f32) -> impl IntoElement {
    text(s)
        .text_size(px(size))
        .font_weight(FontWeight::SEMIBOLD)
}
fn muted(s: &'static str) -> impl IntoElement {
    text(s).text_color(rgba(MUTED).to_hsla()).text_size(px(13.))
}
fn tool(name: &'static str, asset: &'static str, press: impl Fn() + 'static) -> impl IntoElement {
    button()
        .accessibility_label(name)
        .on_press(press)
        .w(px(34.))
        .h(px(34.))
        .items_center()
        .justify_center()
        .rounded(px(9.))
        .hover(|s| s.bg(rgba(GRAY).to_hsla()))
        .transition()
        .duration(|| motion::duration(150.))
        .active(|s| s.scale(if reduce_motion() { 1. } else { 0.975 }))
        .child(svg(asset, 20.))
}
fn action(name: &'static str, press: impl Fn() + 'static) -> impl IntoElement {
    button()
        .accessibility_label(name)
        .on_press(press)
        .bg(rgba(GOLD).to_hsla())
        .rounded(px(11.))
        .items_center()
        .px_4()
        .py_2()
        .hover(|s| s.opacity(0.85))
        .child(label(name, 14.))
}
fn search(q: Signal<String>, hint: &'static str) -> impl IntoElement {
    search_field(q, element_ref(), hint)
}
fn search_field(q: Signal<String>, target: ElementRef, hint: &'static str) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .gap_2()
        .px_3()
        .h(px(39.))
        .rounded(px(11.))
        .bg(rgba(GRAY).to_hsla())
        .child(svg(icon!("search"), 17.))
        .child(
            input()
                .element_ref(&target)
                .placeholder(hint)
                .value(move || q.get())
                .on_change(move |v: &str| q.set(v.into()))
                .flex_1(),
        )
}
#[derive(Clone, Default, PartialEq)]
struct Message {
    by: usize,
    body: String,
    at: &'static str,
    file: &'static str,
    likes: u8,
    liked: bool,
}
#[derive(Clone, Default, PartialEq)]
struct Chat {
    messages: Vec<Message>,
    draft: String,
    file: &'static str,
    unread: u8,
    pinned: bool,
    muted: bool,
}
fn fixture(i: usize) -> Chat {
    let mut c = Chat {
        pinned: i < 2,
        muted: i == 4 || i == 6,
        unread: match i {
            1 => 3,
            2 => 2,
            5 => 1,
            _ => 0,
        },
        ..Default::default()
    };
    if i < 10 {
        c.messages.push(Message {
            by: if FACES[i] < 9 { FACES[i] } else { 0 },
            body: INITIAL[i].into(),
            at: TIMES[i],
            ..Default::default()
        });
    }
    if i == 0 {
        c.messages[0].file = PHOTO;
        c.messages[0].likes = 3;
        c.messages.push(Message {
            by: 3,
            body: "好喜欢这只小黑猫！黄色也很有活力。".into(),
            at: "10:26",
            ..Default::default()
        });
        c.messages.push(Message {
            by: 1,
            body: "整体感觉很棒，我把完整的设计方案也发到群里了。".into(),
            at: "10:28",
            file: PDF,
            ..Default::default()
        });
    }
    c
}
#[derive(Clone, Copy)]
struct Ui {
    history: ElementRef,
    offsets: Signal<Vec<Points>>,
    find: ElementRef,
    chats: Signal<Vec<Chat>>,
    current: Signal<usize>,
    page: Signal<&'static str>,
    filter: Signal<&'static str>,
    query: Signal<String>,
    term: Signal<String>,
    modal: Signal<&'static str>,
    person: Signal<usize>,
    mobile: Signal<bool>,
    compact: Signal<bool>,
    expanded: Signal<bool>,
    expansion: Signal<f32>,
    resize_generation: Signal<u64>,
    enter: Signal<bool>,
    mic: Signal<bool>,
    camera: Signal<bool>,
    meeting: Signal<String>,
    answer: Signal<String>,
}
impl Ui {
    fn resize_draft(self, expanded: bool) {
        self.expanded.set(expanded);
        self.resize_generation.update(|v| *v += 1);
        let id = self.resize_generation.get_untracked();
        let from = self.expansion.get_untracked();
        let to = if expanded { 1. } else { 0. };
        if from == to {
            return;
        }
        motion::tween(260., move |t| {
            if self.resize_generation.get_untracked() != id {
                return false;
            }
            self.expansion
                .set(from + (to - from) * t * t * (3. - 2. * t));
            true
        });
    }

    fn edit(self, f: impl FnOnce(&mut Chat)) {
        let i = self.current.get_untracked();
        self.chats.update(|all| f(&mut all[i]));
    }
    fn open(self, m: &'static str) {
        self.term.set(String::new());
        self.answer.set(String::new());
        self.modal.set(m);
    }
    fn go(self, p: &'static str) {
        self.page.set(p);
        self.mobile.set(false);
        self.query.set(String::new());
        self.filter.set("全部");
        self.open("");
    }
    fn select(self, i: usize) {
        self.current.set(i);
        self.mobile.set(true);
        self.edit(|c| c.unread = 0);
        self.open("");
    }
    fn send(self) {
        self.edit(|c| {
            if !c.draft.trim().is_empty() || !c.file.is_empty() {
                c.messages.push(Message {
                    by: 3,
                    body: std::mem::take(&mut c.draft),
                    file: std::mem::take(&mut c.file),
                    at: "刚刚",
                    ..Default::default()
                })
            }
        });
        self.resize_draft(false);
        after_answer(move || self.history.scroll_to_end(!reduce_motion()));
    }
    fn insert(self, t: &str) {
        self.edit(|c| c.draft.push_str(t));
        self.open("");
    }
    fn meet(self, title: String, video: bool) {
        self.mic.set(false);
        self.camera.set(video);
        self.meeting.set(title);
        self.open("会前检查");
    }
    fn list(self) -> Vec<usize> {
        let all = self.chats.get();
        let q = self.query.get();
        let mut ids: Vec<_> = (0..12)
            .filter(|&i| {
                let c = &all[i];
                (i < 10 || !c.messages.is_empty() || i == self.current.get())
                    && (NAMES[i].contains(&q) || c.messages.iter().any(|m| m.body.contains(&q)))
                    && match self.filter.get() {
                        "未读" => c.unread > 0,
                        "群聊" => FACES[i] >= 9,
                        _ => true,
                    }
            })
            .collect();
        ids.sort_by_key(|&i| !all[i].pinned);
        ids
    }
}
fn narrow() -> bool {
    window().width <= px(820.)
}
fn rail(u: Ui) -> impl IntoElement {
    let mut bar = view()
        .items_center()
        .gap_3()
        .py_4()
        .w(px(84.))
        .style_when(narrow, |s| s.flex_row().w_full().justify_around().py_1())
        .bg(rgba(GRAY).to_hsla())
        .child(when(
            || !narrow(),
            move || {
                button()
                    .on_press(move || u.go("消息"))
                    .mb_4()
                    .child(cat(46.))
            },
        ));
    for (name, asset) in [
        ("消息", icon!("message-circle-more")),
        ("会议", icon!("video")),
        ("通讯录", icon!("users")),
        ("文件", icon!("folder-closed")),
    ] {
        bar = bar.child(
            button()
                .accessibility_label(name)
                .on_press(move || u.go(name))
                .w(px(58.))
                .h(px(61.))
                .items_center()
                .justify_center()
                .gap_1()
                .rounded(px(16.))
                .style_when(move || u.page.get() == name, |s| s.bg(rgba(GOLD).to_hsla()))
                .hover(|s| s.opacity(0.85))
                .active(|s| s.scale(if reduce_motion() { 1. } else { 0.975 }))
                .transition()
                .duration(|| motion::duration(150.))
                .child(svg(asset, 24.))
                .child(text(name).text_size(px(12.)))
                .child(when(
                    move || name == "消息" && u.chats.get().iter().any(|c| c.unread > 0),
                    move || {
                        view()
                            .absolute()
                            .top(px(-3.))
                            .right(px(-2.))
                            .rounded_full()
                            .px_1()
                            .bg(rgba(0xfa5c57ff).to_hsla())
                            .child(
                                text(move || {
                                    u.chats
                                        .get()
                                        .iter()
                                        .map(|c| c.unread)
                                        .sum::<u8>()
                                        .to_string()
                                })
                                .text_color(rgba(WHITE).to_hsla())
                                .text_size(px(12.)),
                            )
                    },
                )),
        );
    }
    bar.child(when(|| !narrow(), || view().flex_1()))
        .child(tool("设置", icon!("settings"), move || u.open("设置")))
        .child(when(
            || !narrow(),
            move || {
                button()
                    .on_press(move || {
                        u.person.set(3);
                        u.open("成员资料")
                    })
                    .child(view().rounded_full().overflow_hidden().child(face(3, 42.)))
                    .child(
                        view()
                            .absolute()
                            .bottom(px(0.))
                            .right(px(0.))
                            .w(px(13.))
                            .h(px(13.))
                            .border_2()
                            .border_color(rgba(GRAY).to_hsla())
                            .rounded_full()
                            .bg(rgba(0x33be82ff).to_hsla()),
                    )
            },
        ))
}
fn sessions(u: Ui) -> impl IntoElement {
    let mut filters = view().flex_row().gap_2();
    for f in ["全部", "未读", "群聊"] {
        filters = filters.child(
            button()
                .accessibility_label(f)
                .on_press(move || u.filter.set(f))
                .px_3()
                .py_1()
                .rounded(px(9.))
                .style_when(
                    move || u.filter.get() == f,
                    |s| s.bg(rgba(0xffefaaff).to_hsla()),
                )
                .child(text(f).text_size(px(13.))),
        )
    }
    view()
        .w(motion::sessions_width)
        .style_when(narrow, |s| s.flex_1())
        .border_r_1()
        .border_color(rgba(LINE).to_hsla())
        .px_3()
        .child(
            view()
                .px_2()
                .gap_4()
                .py_4()
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(label("消息", 24.))
                        .child(tool("新建会话", icon!("plus"), move || {
                            u.open("新建会话")
                        })),
                )
                .child(search_field(u.query, u.find, "搜索"))
                .child(filters),
        )
        .child(
            scroll()
                .flex_1()
                .child(when(
                    move || u.list().is_empty(),
                    || muted("没有匹配的会话"),
                ))
                .child(each(
                    move || u.list(),
                    |i| *i,
                    move |id, _| {
                        let i = id.get_untracked();
                        button()
                            .accessibility_label(NAMES[i])
                            .on_press(move || u.select(i))
                            .flex_row()
                            .items_center()
                            .gap_3()
                            .p_3()
                            .mb_1()
                            .rounded(px(13.))
                            .style_when(move || u.compact.get(), |s| s.py_1())
                            .hover(|s| s.bg(rgba(GRAY).to_hsla()))
                            .style_when(
                                move || u.current.get() == i,
                                |s| s.bg(rgba(0xfff6d3ff).to_hsla()),
                            )
                            .child(face(FACES[i], 46.))
                            .child(
                                view()
                                    .flex_1()
                                    .gap_1()
                                    .child(
                                        view()
                                            .flex_row()
                                            .items_center()
                                            .gap_1()
                                            .child(label(NAMES[i], 15.))
                                            .child(when(
                                                move || u.chats.get()[i].pinned,
                                                || svg(icon!("pin"), 13.),
                                            ))
                                            .child(view().flex_1())
                                            .child(
                                                text(move || {
                                                    u.chats.get()[i]
                                                        .messages
                                                        .last()
                                                        .map_or("", |m| m.at)
                                                        .to_string()
                                                })
                                                .text_size(px(12.))
                                                .text_color(rgba(MUTED).to_hsla()),
                                            ),
                                    )
                                    .child(
                                        view()
                                            .flex_row()
                                            .items_center()
                                            .child(
                                                text(move || {
                                                    let c = &u.chats.get()[i];
                                                    if !c.draft.is_empty() {
                                                        return format!("[草稿] {}", c.draft);
                                                    }
                                                    c.messages
                                                        .last()
                                                        .map(|m| {
                                                            let prefix = if FACES[i] >= 9 {
                                                                format!("{}：", PEOPLE[m.by])
                                                            } else {
                                                                String::new()
                                                            };
                                                            format!(
                                                                "{prefix}{}",
                                                                if m.file.is_empty() {
                                                                    m.body.clone()
                                                                } else {
                                                                    format!("[文件] {}", m.file)
                                                                }
                                                            )
                                                        })
                                                        .unwrap_or_default()
                                                })
                                                .truncate()
                                                .flex_1()
                                                .text_size(px(13.))
                                                .text_color(rgba(MUTED).to_hsla()),
                                            )
                                            .child(when(
                                                move || u.chats.get()[i].muted,
                                                || svg(icon!("bell-off"), 15.),
                                            ))
                                            .child(when(
                                                move || u.chats.get()[i].unread > 0,
                                                move || {
                                                    text(move || {
                                                        u.chats.get()[i].unread.to_string()
                                                    })
                                                    .px_1()
                                                    .rounded_full()
                                                    .bg(rgba(0xfa5c57ff).to_hsla())
                                                    .text_color(rgba(WHITE).to_hsla())
                                                    .text_size(px(12.))
                                                },
                                            )),
                                    ),
                            )
                    },
                )),
        )
}
fn file_card(u: Ui, file: &'static str) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .gap_3()
        .p_3()
        .border_1()
        .border_color(rgba(LINE).to_hsla())
        .rounded(px(13.))
        .w(px(345.))
        .max_w(relative(1.))
        .child(
            button()
                .on_press(move || u.open(file))
                .flex_1()
                .items_center()
                .flex_row()
                .gap_3()
                .child(
                    view()
                        .rounded(px(8.))
                        .w(px(37.))
                        .h(px(43.))
                        .items_center()
                        .justify_center()
                        .bg(rgba(if file == PDF { 0xff6260ff } else { 0x5295eeff }).to_hsla())
                        .child(
                            text(if file == PDF { "PDF" } else { "IMG" })
                                .text_size(px(11.))
                                .text_color(rgba(WHITE).to_hsla()),
                        ),
                )
                .child(
                    view()
                        .flex_1()
                        .child(text(file).truncate().text_size(px(14.)))
                        .child(muted(if file == PDF { "196 KB" } else { "940 × 529" })),
                ),
        )
        .child(tool("下载文件", icon!("download"), move || {
            u.open("下载文件")
        }))
}
fn bubble(u: Ui, i: usize, j: usize) -> impl IntoElement {
    let m = u.chats.get_untracked()[i].messages[j].clone();
    let by = m.by;
    let mine = by == 3;
    let file = m.file;
    let pop = signal(1f32);
    let reaction = signal(0u64);
    let like = move || {
        reaction.update(|id| *id += 1);
        let id = reaction.get_untracked();
        motion::tween(300., move |t| {
            if reaction.get_untracked() != id {
                return false;
            }
            pop.set(1. + 0.4 * (1. - (2. * t - 1.).abs()));
            true
        });
        u.chats.update(|a| {
            let v = &mut a[i].messages[j];
            v.liked = !v.liked;
        })
    };
    let mut content = view()
        .gap_2()
        .max_w(relative(0.81))
        .items_start()
        .style_when(move || mine, |s| s.items_end());
    if !mine {
        content = content.child(
            view()
                .flex_row()
                .gap_3()
                .child(muted(PEOPLE[by]))
                .child(muted(m.at)),
        );
    }
    if !m.body.is_empty() {
        content = content.child(
            button()
                .on_press(like)
                .rounded(px(14.))
                .style_when(move || mine, |s| s.rounded_tr(px(4.)))
                .style_when(move || !mine, |s| s.rounded_tl(px(4.)))
                .px_4()
                .py_2()
                .bg(rgba(if mine { 0xffee9cff } else { 0xf4f5f7ff }).to_hsla())
                .child(text(m.body).text_size(px(15.))),
        )
    }
    if file == PHOTO {
        content = content.child(
            button()
                .accessibility_label(PHOTO)
                .on_press(move || u.open(PHOTO))
                .rounded(px(13.))
                .overflow_hidden()
                .child(
                    image(uri!("banner"))
                        .hover(|s| s.scale(if reduce_motion() { 1. } else { 1.025 }))
                        .transition_transform()
                        .duration(|| motion::duration(300.))
                        .w(px(330.))
                        .h(px(186.))
                        .style_when(narrow, |s| s.w(px(240.)).h(px(135.))),
                ),
        )
    } else if file == PDF {
        content = content.child(file_card(u, PDF))
    }
    let avatar = move || {
        button()
            .accessibility_label(PEOPLE[by])
            .on_press(move || {
                u.person.set(by);
                u.open("成员资料")
            })
            .child(face(by, 40.))
    };
    let likes = move || {
        let all = u.chats.get();
        let msg = &all[i].messages[j];
        msg.likes + u8::from(msg.liked)
    };
    motion::appear(220.)
        .flex_row()
        .gap_3()
        .items_start()
        .on_layout(move |bounds: &nsh_core::Bounds<Points>| {
            u.offsets.update(|rows| {
                if rows.len() <= j {
                    rows.resize(j + 1, px(0.));
                }
                rows[j] = bounds.origin.y;
            })
        })
        .style_when(move || mine, |s| s.justify_end())
        .child(when(move || !mine, avatar))
        .child(content.child(when(
            move || likes() > 0,
            move || {
                button()
                    .accessibility_label("点赞")
                    .on_press(like)
                    .flex_row()
                    .gap_1()
                    .items_center()
                    .rounded_full()
                    .border_1()
                    .border_color(rgba(LINE).to_hsla())
                    .px_2()
                    .py_1()
                    .style_when(
                        move || u.chats.get()[i].messages[j].liked,
                        |s| s.bg(rgba(0xffefacff).to_hsla()),
                    )
                    .child(
                        view()
                            .scale(move || pop.get())
                            .child(svg(icon!("thumbs-up"), 14.)),
                    )
                    .child(text(move || likes().to_string()).text_size(px(12.)))
            },
        )))
        .child(when(move || mine, avatar))
}
fn composer(u: Ui, i: usize) -> impl IntoElement {
    let mut tools = view().flex_row().items_center().gap_1();
    for (title, asset) in [
        ("表情", icon!("smile")),
        ("提及成员", icon!("at-sign")),
        ("发送图片", icon!("image")),
        ("添加附件", icon!("paperclip")),
    ] {
        tools = tools.child(tool(title, asset, move || u.open(title)));
    }
    view()
        .p_3()
        .gap_2()
        .rounded(px(18.))
        .border_1()
        .border_color(rgba(0xdedfe4ff).to_hsla())
        .shadow_sm()
        .child(when(
            move || !u.chats.get()[i].file.is_empty(),
            move || {
                view()
                    .flex_row()
                    .items_center()
                    .child(text(move || u.chats.get()[i].file.to_string()))
                    .child(tool("移除附件", icon!("x"), move || {
                        u.edit(|c| c.file = "")
                    }))
            },
        ))
        .child(
            view()
                .flex_row()
                .h(move || {
                    let h = window().height.0;
                    let small = (h * 0.065).clamp(46., 78.);
                    px(small + (h * 0.35 - small) * u.expansion.get())
                })
                .child(
                    input()
                        .test_id("draft")
                        .multiline(true)
                        .submit_behavior(move || {
                            if u.enter.get() {
                                SubmitBehavior::Submit
                            } else {
                                SubmitBehavior::Newline
                            }
                        })
                        .flex_1()
                        .text_size(px(15.))
                        .placeholder("输入消息，Shift + Enter 换行")
                        .value(move || u.chats.get()[i].draft.clone())
                        .on_change(move |v: &str| u.edit(|c| c.draft = v.into()))
                        .on_submit(move |_: &str| {
                            if u.enter.get_untracked() {
                                u.send()
                            }
                        }),
                )
                .child(tool(
                    "切换输入框大小",
                    icon!("maximize-2"),
                    move || u.resize_draft(!u.expanded.get_untracked()),
                )),
        )
        .child(
            tools
                .child(
                    button()
                        .accessibility_label("问问吉吉")
                        .on_press(move || u.open("问问吉吉"))
                        .flex_row()
                        .items_center()
                        .gap_1()
                        .rounded_full()
                        .px_2()
                        .py_1()
                        .bg(rgba(0xfff8deff).to_hsla())
                        .child(cat(22.))
                        .child(when(|| !narrow(), || text("问问吉吉").text_size(px(13.)))),
                )
                .child(view().flex_1())
                .child(
                    view()
                        .flex_row()
                        .bg(rgba(GOLD).to_hsla())
                        .rounded(px(11.))
                        .items_center()
                        .child(
                            button()
                                .accessibility_label("发送")
                                .on_press(move || u.send())
                                .flex_row()
                                .items_center()
                                .px_3()
                                .gap_2()
                                .child(when(|| !narrow(), || svg(icon!("send"), 16.)))
                                .child(label("发送", 14.)),
                        )
                        .child(tool("发送快捷键", icon!("chevron-down"), move || {
                            u.open("发送快捷键")
                        })),
                ),
        )
}
fn thread(u: Ui, i: usize) -> impl IntoElement {
    let group = FACES[i] >= 9;
    view()
        .flex_1()
        .child(
            view()
                .flex_row()
                .items_center()
                .gap_2()
                .px_4()
                .h(px(78.))
                .style_when(|| window().height <= px(850.), |s| s.h(px(65.)))
                .style_when(|| !narrow(), |s| s.px_6().gap_3())
                .border_b_1()
                .border_color(rgba(LINE).to_hsla())
                .child(when(narrow, move || {
                    tool("返回", icon!("arrow-left"), move || u.mobile.set(false))
                }))
                .child(
                    button()
                        .on_press(move || u.open("会话详情"))
                        .flex_row()
                        .items_center()
                        .gap_2()
                        .child(label(NAMES[i], 19.))
                        .child(when(
                            move || group && !narrow(),
                            || {
                                view()
                                    .flex_row()
                                    .gap_1()
                                    .child(svg(icon!("users"), 16.))
                                    .child(muted("8"))
                            },
                        )),
                )
                .child(view().flex_1())
                .child(when(
                    move || group && window().width > px(1140.),
                    move || {
                        button()
                            .on_press(move || u.open("会话详情"))
                            .flex_row()
                            .items_center()
                            .child(face(0, 32.))
                            .child(face(1, 32.))
                            .child(face(2, 32.))
                            .child(muted("+5"))
                    },
                ))
                .child(tool("查找聊天记录", icon!("search"), move || {
                    u.open("查找聊天记录")
                }))
                .child(when(
                    || !narrow(),
                    move || {
                        tool("发起语音通话", icon!("phone"), move || {
                            u.meet(format!("{} · 语音通话", NAMES[i]), false)
                        })
                    },
                ))
                .child(tool("发起视频会议", icon!("video"), move || {
                    u.meet(format!("{} · 视频会议", NAMES[i]), true)
                }))
                .child(tool("会话详情", icon!("ellipsis"), move || {
                    u.open("会话详情")
                })),
        )
        .child(
            view()
                .flex_1()
                .px_6()
                .py_4()
                .gap_3()
                .style_when(narrow, |s| s.px_2())
                .child(when(
                    move || i == 0,
                    move || {
                        button()
                            .accessibility_label("群公告")
                            .on_press(move || u.open("群公告"))
                            .flex_row()
                            .items_center()
                            .gap_2()
                            .px_3()
                            .py_2()
                            .rounded(px(10.))
                            .bg(rgba(0xfff9e7ff).to_hsla())
                            .child(svg(icon!("megaphone"), 17.))
                            .child(label("群公告", 13.))
                            .child(text(NOTICE).truncate().flex_1().text_size(px(13.)))
                            .child(svg(icon!("chevron-right"), 16.))
                    },
                ))
                .child(
                    scroll().element_ref(&u.history).flex_1().child(
                        view()
                            .gap_4()
                            .py_1()
                            .child(view().self_center().child(muted(match TIMES[i] {
                                "昨天" | "周一" => TIMES[i],
                                _ => "今天",
                            })))
                            .child(each(
                                move || (0..u.chats.get()[i].messages.len()).collect::<Vec<_>>(),
                                |j| *j,
                                move |j, _| bubble(u, i, j.get_untracked()),
                            )),
                    ),
                )
                .child(composer(u, i)),
        )
}
fn members(u: Ui, mode: &'static str) -> impl IntoElement {
    each(
        move || {
            (0..9)
                .filter(|&j| {
                    let i = u.current.get();
                    PEOPLE[j].contains(&u.term.get())
                        && match mode {
                            "新建会话" => j != 3,
                            "会话详情" | "提及成员" => {
                                (if FACES[i] >= 9 {
                                    j < 8
                                } else {
                                    j == FACES[i] || j == 3
                                }) && (mode != "提及成员" || j != 3)
                            }
                            _ => true,
                        }
                })
                .collect::<Vec<_>>()
        },
        |j| *j,
        move |id, _| {
            let j = id.get_untracked();
            button()
                .accessibility_label(PEOPLE[j])
                .flex_row()
                .items_center()
                .gap_3()
                .p_2()
                .rounded(px(9.))
                .hover(|s| s.bg(rgba(GRAY).to_hsla()))
                .on_press(move || match mode {
                    "新建会话" => u.direct(j),
                    "提及成员" => u.insert(&format!("@{} ", PEOPLE[j])),
                    _ => {
                        u.person.set(j);
                        u.open("成员资料")
                    }
                })
                .child(face(j, 42.))
                .child(
                    view()
                        .flex_1()
                        .child(label(PEOPLE[j], 14.))
                        .child(muted(JOB[j])),
                )
                .child(svg(icon!("chevron-right"), 17.))
        },
    )
}
impl Ui {
    fn direct(self, j: usize) {
        self.go("消息");
        self.select(FACES.iter().position(|&f| f == j).unwrap());
    }
}
fn files(u: Ui, local: bool) -> impl IntoElement {
    each(
        move || {
            u.chats
                .get()
                .iter()
                .enumerate()
                .filter(|(i, _)| !local || *i == u.current.get())
                .flat_map(|(i, c)| {
                    c.messages.iter().enumerate().filter_map(move |(j, m)| {
                        (!m.file.is_empty() && m.file.contains(&u.term.get()))
                            .then_some((i, j, m.file))
                    })
                })
                .collect::<Vec<_>>()
        },
        |&(i, j, _)| format!("{i}-{j}"),
        move |item, _| {
            let (i, _, f) = item.get_untracked();
            view().gap_2().child(muted(NAMES[i])).child(file_card(u, f))
        },
    )
}
fn page(u: Ui, p: &'static str) -> impl IntoElement {
    let mut body = view()
        .w_full()
        .max_w(px(720.))
        .self_center()
        .p_6()
        .gap_4()
        .child(label(p, 24.));
    body = match p {
        "文件" => body
            .child(search(u.term, "搜索文件"))
            .child(files(u, false)),
        "通讯录" => body
            .child(search(u.term, "搜索团队成员"))
            .child(members(u, p)),
        _ => {
            let code = signal(String::new());
            body.child(
                view()
                    .gap_4()
                    .p_6()
                    .items_center()
                    .rounded(px(18.))
                    .bg(rgba(0xfff8dcff).to_hsla())
                    .child(svg(icon!("video"), 38.))
                    .child(label("快速会议", 19.))
                    .child(action("发起会议", move || {
                        u.meet("陆远的快速会议".into(), true)
                    })),
            )
            .child(label("加入会议", 17.))
            .child(search(code, "输入 9 位会议号"))
            .child(
                button()
                    .disabled(move || {
                        code.get().len() != 9 || !code.get().bytes().all(|c| c.is_ascii_digit())
                    })
                    .on_press(move || u.meet(format!("会议 {}", code.get_untracked()), false))
                    .p_3()
                    .bg(rgba(GOLD).to_hsla())
                    .rounded(px(10.))
                    .disabled_style(|s| s.opacity(0.5))
                    .child(label("加入", 14.)),
            )
        }
    };
    scroll().flex_1().child(body)
}
fn row(title: &'static str, press: impl Fn() + 'static) -> impl IntoElement {
    button()
        .accessibility_label(title)
        .on_press(press)
        .flex_row()
        .justify_between()
        .items_center()
        .p_2()
        .rounded(px(9.))
        .hover(|s| s.bg(rgba(GRAY).to_hsla()))
        .child(text(title))
        .child(svg(icon!("chevron-right"), 16.))
}
fn toggle(
    title: &'static str,
    value: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(title)
        .on_press(press)
        .flex_row()
        .justify_between()
        .items_center()
        .p_2()
        .child(text(title))
        .child(
            view()
                .w(px(38.))
                .rounded_full()
                .p_1()
                .bg(rgba(LINE).to_hsla())
                .style_when(value, |s| s.bg(rgba(GOLD).to_hsla()).items_end())
                .child(
                    view()
                        .w(px(16.))
                        .h(px(16.))
                        .rounded_full()
                        .bg(rgba(WHITE).to_hsla()),
                ),
        )
}
fn drawer(m: &str) -> bool {
    matches!(m, "会话详情" | "会话文件" | "查找聊天记录")
}
fn menu(m: &str) -> bool {
    matches!(m, "表情" | "提及成员" | "发送快捷键")
}
fn panel(u: Ui, m: &'static str) -> impl IntoElement {
    let i = u.current.get_untracked();
    let person = u.person.get_untracked();
    let mut body = motion::appear(180.).test_id("panel").gap_3().p_4().child(
        view()
            .flex_row()
            .items_center()
            .justify_between()
            .child(label(m, 17.))
            .child(tool("关闭", icon!("x"), move || u.open(""))),
    );
    body = match m {
        "群公告" => body
            .child(text(NOTICE))
            .child(action("发起设计评审会议", move || {
                u.meet("新版设计评审".into(), true)
            })),
        "新建会话" => body
            .child(search(u.term, "搜索团队成员"))
            .child(members(u, m)),
        "提及成员" => body.child(members(u, m)),
        "成员资料" => body
            .child(
                view()
                    .items_center()
                    .gap_2()
                    .child(face(person, 86.))
                    .child(label(PEOPLE[person], 19.))
                    .child(muted(JOB[person])),
            )
            .child(when(
                move || person != 3,
                move || {
                    view()
                        .gap_2()
                        .child(action("发消息", move || u.direct(person)))
                        .child(row("视频会议", move || {
                            u.meet(format!("与{}的会议", PEOPLE[person]), true)
                        }))
                },
            ))
            .child(when(
                move || person == 3,
                move || row("个人设置", move || u.open("设置")),
            )),
        "会话详情" => body
            .child(toggle(
                "置顶会话",
                move || u.chats.get()[i].pinned,
                move || u.edit(|c| c.pinned = !c.pinned),
            ))
            .child(toggle(
                "消息免打扰",
                move || u.chats.get()[i].muted,
                move || u.edit(|c| c.muted = !c.muted),
            ))
            .child(row("会话文件", move || u.open("会话文件")))
            .child(muted("成员"))
            .child(members(u, m)),
        "会话文件" => body.child(files(u, true)),
        "查找聊天记录" => body.child(search(u.term, "输入关键词")).child(each(
            move || {
                u.chats.get()[i]
                    .messages
                    .iter()
                    .enumerate()
                    .filter_map(|(j, msg)| {
                        format!("{}{}", msg.body, msg.file)
                            .contains(&u.term.get())
                            .then_some(j)
                    })
                    .collect::<Vec<_>>()
            },
            |j| *j,
            move |j, _| {
                let j = j.get_untracked();
                let msg = u.chats.get_untracked()[i].messages[j].clone();
                button()
                    .on_press(move || {
                        let y = u.offsets.get_untracked().get(j).copied().unwrap_or(px(0.));
                        u.open("");
                        u.history.scroll_to(Point::new(px(0.), y), !reduce_motion());
                    })
                    .p_2()
                    .rounded(px(9.))
                    .hover(|s| s.bg(rgba(GRAY).to_hsla()))
                    .child(muted(PEOPLE[msg.by]))
                    .child(text(format!("{} {}", msg.body, msg.file)).text_size(px(14.)))
            },
        )),
        "设置" => body
            .child(toggle(
                "紧凑会话列表",
                move || u.compact.get(),
                move || u.compact.update(|b| *b = !*b),
            ))
            .child(toggle(
                "按 Enter 发送消息",
                move || u.enter.get(),
                move || u.enter.update(|b| *b = !*b),
            ))
            .child(row("关于吉吉协作", move || u.open("关于吉吉协作"))),
        "关于吉吉协作" => body
            .child(cat(60.))
            .child(label("团队协作客户端 · 界面预览", 17.))
            .child(row("开发者诊断", move || u.open("开发者诊断"))),
        "开发者诊断" => body.child(muted("本地交互预览 · 未连接原生传输服务")),
        "发送快捷键" => body
            .child(row("Enter 发送", move || {
                u.enter.set(true);
                u.open("")
            }))
            .child(row("Ctrl / ⌘ + Enter 发送", move || {
                u.enter.set(false);
                u.open("")
            })),
        "表情" => {
            for t in [
                "(＾▽＾)",
                "( •̀ᴗ•́ )و",
                "( ˘͈ ᵕ ˘͈ )",
                "(=^･ω･^=)",
                "(￣▽￣)ノ",
                "(⊙_⊙)",
            ] {
                body = body.child(row(t, move || u.insert(t)))
            }
            body
        }
        // TODO: 复用 file_dialogs 和 file_ui 的位置选择、接收确认和进度；目前只选示例资源。
        "发送图片" | "添加附件" => body
            .child(muted("选择示例附件"))
            .child(row(PHOTO, move || {
                u.edit(|c| c.file = PHOTO);
                u.open("")
            }))
            .child(when(
                move || m == "添加附件",
                move || {
                    row(PDF, move || {
                        u.edit(|c| c.file = PDF);
                        u.open("")
                    })
                },
            )),
        PHOTO | PDF => body
            .child(
                image(uri!("banner"))
                    .hover(|s| s.scale(if reduce_motion() { 1. } else { 1.025 }))
                    .transition_transform()
                    .duration(|| motion::duration(300.))
                    .w(px(620.))
                    .h(px(349.))
                    .style_when(narrow, |s| s.w(px(275.)).h(px(155.))),
            )
            .child(action("下载", move || u.open("下载文件"))),
        "下载文件" => body
            .child(muted("本地预览，不会写入磁盘。"))
            .child(action("完成", move || u.open(""))),
        // TODO: 从会话上下文请求吉吉，只在用户确认后插入草稿。
        "问问吉吉" => body
            .child(
                view()
                    .items_center()
                    .gap_3()
                    .child(cat(60.))
                    .child(label("想了解这段会话的什么？", 19.))
                    .child(muted("本地演示 · 仅整理当前会话，不会上传消息")),
            )
            .child(row("回顾最近的消息", move || {
                u.answer.set(
                    u.chats.get_untracked()[i]
                        .messages
                        .iter()
                        .rev()
                        .take(4)
                        .rev()
                        .map(|msg| format!("{}：{}{}", PEOPLE[msg.by], msg.body, msg.file))
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            }))
            .child(row("提取评审待办", move || {
                u.answer.set(
                    if i == 0 {
                        NOTICE
                    } else {
                        "当前会话没有标记待办。"
                    }
                    .into(),
                )
            }))
            .child(row("帮我起草回复", move || {
                u.answer
                    .set("收到，我先看看文件，稍后把反馈整理给你。".into())
            }))
            .child(when(
                move || !u.answer.get().is_empty(),
                move || {
                    view()
                        .gap_2()
                        .child(text(move || u.answer.get()))
                        .child(action("插入输入框", move || {
                            u.insert(&u.answer.get_untracked())
                        }))
                },
            )),
        // TODO: 对接 meeting_actor，真实设备权限、采集和离会以原生回执为准。
        "会前检查" | "会议预览" => body
            .child(text(move || u.meeting.get()))
            .child(
                view()
                    .p_6()
                    .gap_3()
                    .rounded(px(18.))
                    .items_center()
                    .bg(rgba(INK).to_hsla())
                    .style_when(move || u.camera.get(), |s| s.bg(rgba(0x374358ff).to_hsla()))
                    .child(face(3, 88.))
                    .child(
                        text(move || {
                            if u.camera.get() {
                                "陆远 · 视频模式"
                            } else {
                                "陆远 · 摄像头已关"
                            }
                        })
                        .text_color(rgba(WHITE).to_hsla()),
                    ),
            )
            .child(muted("交互预览，不会采集音视频或拨出通话。"))
            .child(toggle(
                "麦克风",
                move || u.mic.get(),
                move || u.mic.update(|b| *b = !*b),
            ))
            .child(toggle(
                "摄像头",
                move || u.camera.get(),
                move || u.camera.update(|b| *b = !*b),
            ))
            .child(action(
                if m == "会前检查" {
                    "进入预览"
                } else {
                    "离开"
                },
                move || {
                    u.open(if m == "会前检查" {
                        "会议预览"
                    } else {
                        ""
                    })
                },
            )),
        _ => body,
    };
    scroll()
        .w(px(if matches!(m, PDF | PHOTO) { 660. } else { 440. }))
        .max_w(relative(0.96))
        .max_h(relative(0.9))
        .style_when(
            move || drawer(m),
            |s| s.w(px(320.)).h_full().max_h(relative(1.)),
        )
        .style_when(move || menu(m), |s| s.w(px(228.)).max_h(px(320.)))
        .rounded(px(18.))
        .bg(rgba(WHITE).to_hsla())
        .child(body)
}
#[component]
pub fn App() -> impl IntoElement {
    set_color_scheme(Appearance::Light);
    let u = Ui {
        history: element_ref(),
        offsets: signal(Vec::new()),
        find: element_ref(),
        chats: signal((0..12).map(fixture).collect()),
        current: signal(0),
        page: signal("消息"),
        filter: signal("全部"),
        query: signal(String::new()),
        term: signal(String::new()),
        modal: signal(""),
        person: signal(3),
        mobile: signal(false),
        compact: signal(false),
        expanded: signal(false),
        expansion: signal(0.),
        resize_generation: signal(0),
        enter: signal(true),
        mic: signal(false),
        camera: signal(false),
        meeting: signal(String::new()),
        answer: signal(String::new()),
    };
    on_key("escape", move |_| {
        u.open("");
        u.resize_draft(false)
    });
    on_key("mod+k", move |_| {
        u.go("消息");
        after_answer(move || u.find.focus())
    });
    on_key("mod+enter", move |_| {
        if u.modal.get_untracked().is_empty() && u.page.get_untracked() == "消息" {
            u.send()
        }
    });
    view()
        .flex_1()
        .p_safe_area()
        .bg(rgba(WHITE).to_hsla())
        .text_color(rgba(INK).to_hsla())
        .child(
            view()
                .flex_row()
                .flex_1()
                .child(when(|| !narrow(), move || rail(u)))
                .child(when(
                    move || u.page.get() == "消息" && (!narrow() || !u.mobile.get()),
                    move || sessions(u),
                ))
                .child(each(
                    move || {
                        if u.page.get() == "消息" && (!narrow() || u.mobile.get()) {
                            vec![u.current.get()]
                        } else {
                            vec![]
                        }
                    },
                    |i| *i,
                    move |i, _| {
                        view()
                            .flex_1()
                            .flex_row()
                            .child(thread(u, i.get_untracked()))
                            .child(each(
                                move || {
                                    vec![u.modal.get()]
                                        .into_iter()
                                        .filter(|m| drawer(m))
                                        .collect::<Vec<_>>()
                                },
                                |m| *m,
                                move |m, _| {
                                    view()
                                        .border_l_1()
                                        .border_color(rgba(LINE).to_hsla())
                                        .bg(rgba(WHITE).to_hsla())
                                        .style_when(
                                            || window().width <= px(1140.),
                                            |s| {
                                                s.absolute()
                                                    .right(px(0.))
                                                    .top(px(0.))
                                                    .bottom(px(0.))
                                                    .shadow_lg()
                                            },
                                        )
                                        .child(panel(u, m.get_untracked()))
                                },
                            ))
                    },
                ))
                .child(each(
                    move || {
                        vec![u.page.get()]
                            .into_iter()
                            .filter(|p| *p != "消息")
                            .collect::<Vec<_>>()
                    },
                    |p| *p,
                    move |p, _| page(u, p.get_untracked()),
                )),
        )
        .child(when(move || narrow() && !u.mobile.get(), move || rail(u)))
        .child(each(
            move || {
                vec![u.modal.get()]
                    .into_iter()
                    .filter(|m| menu(m))
                    .collect::<Vec<_>>()
            },
            |m| *m,
            move |m, _| {
                let name = m.get_untracked();
                view()
                    .absolute()
                    .top(px(0.))
                    .left(px(0.))
                    .right(px(0.))
                    .bottom(px(0.))
                    .child(
                        button()
                            .accessibility_label("关闭菜单")
                            .flex_1()
                            .on_press(move || u.open("")),
                    )
                    .child(
                        view()
                            .absolute()
                            .bottom(px(73.))
                            .shadow_lg()
                            .rounded(px(18.))
                            .style_when(move || name == "发送快捷键", |s| s.right(px(28.)))
                            .style_when(
                                move || name != "发送快捷键",
                                |s| s.left(px(if narrow() { 14. } else { 440. })),
                            )
                            .child(panel(u, name)),
                    )
            },
        ))
        .child(each(
            move || {
                vec![u.modal.get()]
                    .into_iter()
                    .filter(|m| !m.is_empty() && !drawer(m) && !menu(m))
                    .collect::<Vec<_>>()
            },
            |m| *m,
            move |m, _| {
                nsh_base::dialog()
                    .on_cancel(move || u.open(""))
                    .child(panel(u, m.get_untracked()))
            },
        ))
}
